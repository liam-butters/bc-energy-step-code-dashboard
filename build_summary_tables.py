"""
Builds (drops + recreates) the dashboard's pre-aggregated fast-path summary
tables - agg_by_year, agg_by_province, agg_by_category, agg_by_year_category -
from national_homes. These exist purely for query.mts's mode=aggregate fast
path: national_homes is 2.39M rows x 222 columns, and an AVG/MIN/MAX over any
column not covered by a covering index forces SQLite/libSQL to fetch the full
wide row for every matching record (measured ~3,350x slower than an
index-only COUNT). Building a covering index for every metric x group_by
combination the dashboard uses would itself cost ~1 table-scan's worth of
"rows written" per index (expensive on Turso's metered write quota), so
these tiny pre-aggregated tables are rebuilt from scratch instead - a
few thousand rows written, not millions - alongside the rest of the pipeline
at each twice-yearly data refresh.

Run this locally against national.db (sqlite3) to produce the local copy
used for development/verification. The exact same four CREATE TABLE /
INSERT INTO ... SELECT statements (see TABLE_SQL below) are meant to be run
against Turso afterwards (same SQL dialect - libSQL is SQLite-compatible) to
keep the two in sync; this script doesn't touch Turso itself.

Schema (this build adds two dimensions beyond the original tables, both
previously missing and confirmed causing real problems):
  - eval_type: previously, filtering the dashboard by "Evaluation type"
    (New construction vs. Existing home) always fell through to the slow
    unindexed national_homes scan - sentinel '__ALL__' holds the
    eval_type-unfiltered rollup, same pattern already used for PROVINCE.
  - year_basis ('year_built' | 'year_entry'): previously the "by year"
    charts only ever grouped by source_year (which raw yearly CSV a row
    came from - i.e. roughly when NRCan published it, not a property of the
    home itself). Liam asked for a toggle between the home's actual
    YEARBUILT and its ENTRYDATE instead; source_year remains in
    national_homes for data-provenance purposes but is no longer one of the
    "by year" dashboard options.

Usage:
    python build_summary_tables.py
"""
import sqlite3
import time
from pathlib import Path

DB_PATH = Path(__file__).parent / 'national.db'

ALL = '__ALL__'

# raw national_homes column -> suffix used in agg_by_year's avg_/min_/max_
# column names. Must match YEAR_METRIC_COLS in netlify/functions/query.mts.
# Floor area sources 'effective_floor_area' (add_stepcode_columns.py), not
# the raw HEATEDFLOORAREA column, so the "Heated Floor Area" chart's own
# average isn't dragged down by the ~310k rows (12.6% of the dataset) where
# HEATEDFLOORAREA is a missing-data sentinel (0, or a handful of data-entry
# slips below 10 m2) - see EFFECTIVE_FLOOR_AREA_MIN in that file. The suffix
# name ('heatedfloorarea') stays unchanged since query.mts's YEAR_METRIC_COLS
# only cares about the summary column name, not what fed it.
YEAR_METRICS = [
    ('effective_floor_area', 'heatedfloorarea'),
    ('rounded_ach', 'rounded_ach'),
    ('NLA', 'nla'),
    ('calculated_nlr', 'calculated_nlr'),
    ('calculated_meui', 'calculated_meui'),
    ('calculated_meui_pct_improvement', 'calculated_meui_pct_improvement'),
    ('calculated_tedi', 'calculated_tedi'),
    ('calculated_tedi_pct_imp', 'calculated_tedi_pct_imp'),
    ('ghg_kg', 'ghg_kg'),
    ('calculated_ghgi', 'calculated_ghgi'),
    ('EGHDESHTLOSS', 'design_heat_loss'),
    ('ERSDesCoolLoss', 'design_cool_load'),
]

# Must match PROVINCE_METRIC_COLS in query.mts.
PROVINCE_METRICS = [
    ('ghg_kg', 'ghg_kg'),
    ('calculated_ghgi', 'calculated_ghgi'),
    ('calculated_meui', 'calculated_meui'),
    ('calculated_tedi', 'calculated_tedi'),
    ('rounded_ach', 'rounded_ach'),
    # See the comment on YEAR_METRICS above - same effective-floor-area fix.
    ('effective_floor_area', 'heatedfloorarea'),
    ('step_achieved', 'step_achieved'),
]

# Must match CATEGORY_DIMS in query.mts.
CATEGORY_DIMS = [
    'step_achieved', 'ach_step', 'meui_step_achieved', 'tedi_step_achieved', 'el_achieved',
    'has_gas', 'has_heat_pump', 'has_cooling', 'primary_heating_system', 'primary_space_heating_fuel',
]

YEAR_BASES = ['year_built', 'year_entry']


def log(msg):
    print(f'[{time.strftime("%H:%M:%S")}] {msg}', flush=True)


def main():
    conn = sqlite3.connect(DB_PATH)
    conn.execute('PRAGMA temp_store = MEMORY')

    log('Dropping old summary tables...')
    for t in ('agg_by_year', 'agg_by_province', 'agg_by_category', 'agg_by_year_category',
              'tmp_year_metrics', 'tmp_province_metrics', 'tmp_cat_flat'):
        conn.execute(f'DROP TABLE IF EXISTS {t}')

    # --- Step 1: one wide scan -> narrow temp table for the by-year metrics ---
    log('Scanning national_homes for by-year metrics (1 wide pass)...')
    year_metric_cols = ', '.join(c for c, _ in YEAR_METRICS)
    # PROVINCE is NULL/blank for a tiny number of rows (24 of 2,386,987) -
    # excluded here (and from tmp_cat_flat below), same as the existing
    # agg_by_province exclusion, since agg_by_year/agg_by_category/
    # agg_by_year_category's province column is NOT NULL.
    conn.execute(f'''
        CREATE TEMP TABLE tmp_year_metrics AS
        SELECT year_built, year_entry, PROVINCE AS province, eval_type,
               {year_metric_cols}, energy_elec_gj, energy_gas_gj, energy_propane_gj,
               energy_oil_gj, elec_ef_default_gj
        FROM national_homes
        WHERE PROVINCE IS NOT NULL AND PROVINCE != ''
    ''')

    # --- Step 2: agg_by_year, from the narrow temp table, 2 year_bases x 4-way rollup ---
    log('Building agg_by_year...')
    metric_select = ', '.join(c for c, _ in YEAR_METRICS)
    metric_create_cols = ', '.join(
        f'"avg_{s}" REAL, "min_{s}" REAL, "max_{s}" REAL' for _, s in YEAR_METRICS
    )
    metric_agg_cols = ', '.join(
        f'AVG({c}) AS "avg_{s}", MIN({c}) AS "min_{s}", MAX({c}) AS "max_{s}"' for c, s in YEAR_METRICS
    )
    conn.execute(f'''
        CREATE TABLE agg_by_year (
            year_basis TEXT NOT NULL, group_value INTEGER, province TEXT NOT NULL,
            eval_type TEXT NOT NULL, n INTEGER NOT NULL,
            {metric_create_cols},
            sum_energy_elec_gj REAL, sum_energy_gas_gj REAL, sum_energy_propane_gj REAL,
            sum_energy_oil_gj REAL, sum_default_elec_ghgs REAL
        )
    ''')
    for basis in YEAR_BASES:
        rollup_branches = []
        for prov_expr in ('province', f"'{ALL}'"):
            for et_expr in ('eval_type', f"'{ALL}'"):
                rollup_branches.append(
                    f'SELECT {basis} AS group_value, {prov_expr} AS province, {et_expr} AS eval_type, '
                    f'{metric_select}, energy_elec_gj, energy_gas_gj, energy_propane_gj, energy_oil_gj, '
                    f'elec_ef_default_gj FROM tmp_year_metrics'
                )
        conn.execute(f'''
            INSERT INTO agg_by_year
            SELECT '{basis}' AS year_basis, group_value, province, eval_type, COUNT(*) AS n,
                   {metric_agg_cols},
                   SUM(energy_elec_gj), SUM(energy_gas_gj), SUM(energy_propane_gj), SUM(energy_oil_gj),
                   SUM(energy_elec_gj * elec_ef_default_gj)
            FROM ({' UNION ALL '.join(rollup_branches)})
            GROUP BY group_value, province, eval_type
        ''')
    conn.execute('CREATE INDEX idx_agg_year_lookup ON agg_by_year(year_basis, province, eval_type, group_value)')
    conn.commit()
    n = conn.execute('SELECT COUNT(*) FROM agg_by_year').fetchone()[0]
    log(f'agg_by_year: {n} rows')

    # --- Step 3+4: agg_by_province ---
    log('Building agg_by_province...')
    prov_metric_cols = ', '.join(c for c, _ in PROVINCE_METRICS)
    prov_create_cols = ', '.join(
        f'"avg_{s}" REAL, "min_{s}" REAL, "max_{s}" REAL' for _, s in PROVINCE_METRICS
    )
    prov_agg_cols = ', '.join(
        f'AVG({c}) AS "avg_{s}", MIN({c}) AS "min_{s}", MAX({c}) AS "max_{s}"' for c, s in PROVINCE_METRICS
    )
    conn.execute(f'''
        CREATE TEMP TABLE tmp_province_metrics AS
        SELECT PROVINCE AS province, eval_type, {prov_metric_cols}
        FROM national_homes
        WHERE PROVINCE IS NOT NULL AND PROVINCE != ''
    ''')
    conn.execute(f'CREATE TABLE agg_by_province (province TEXT NOT NULL, eval_type TEXT NOT NULL, n INTEGER NOT NULL, {prov_create_cols})')
    rollup_branches = []
    for et_expr in ('eval_type', f"'{ALL}'"):
        rollup_branches.append(f'SELECT province, {et_expr} AS eval_type, {prov_metric_cols} FROM tmp_province_metrics')
    conn.execute(f'''
        INSERT INTO agg_by_province
        SELECT province, eval_type, COUNT(*) AS n, {prov_agg_cols}
        FROM ({' UNION ALL '.join(rollup_branches)})
        GROUP BY province, eval_type
    ''')
    conn.execute('CREATE INDEX idx_agg_province_lookup ON agg_by_province(province, eval_type)')
    conn.commit()
    n = conn.execute('SELECT COUNT(*) FROM agg_by_province').fetchone()[0]
    log(f'agg_by_province: {n} rows')

    # --- Step 5: one wide scan per category dimension -> narrow flat temp table ---
    log('Scanning national_homes for category dimensions (10 wide passes)...')
    conn.execute('''
        CREATE TEMP TABLE tmp_cat_flat (
            dimension_name TEXT, dimension_value, year_built INTEGER, year_entry INTEGER,
            province TEXT, eval_type TEXT, heatedfloorarea REAL
        )
    ''')
    for dim in CATEGORY_DIMS:
        conn.execute(f'''
            INSERT INTO tmp_cat_flat
            SELECT '{dim}', {dim}, year_built, year_entry, PROVINCE, eval_type, effective_floor_area
            FROM national_homes
            WHERE {dim} IS NOT NULL AND PROVINCE IS NOT NULL AND PROVINCE != ''
        ''')
        log(f'  ...{dim} done')
    conn.commit()

    # --- Step 6: agg_by_category, from the flat temp table, 4-way province/eval_type rollup ---
    log('Building agg_by_category...')
    conn.execute('''
        CREATE TABLE agg_by_category (
            dimension_name TEXT NOT NULL, dimension_value, province TEXT NOT NULL,
            eval_type TEXT NOT NULL, n INTEGER NOT NULL,
            avg_heatedfloorarea REAL, min_heatedfloorarea REAL, max_heatedfloorarea REAL
        )
    ''')
    rollup_branches = []
    for prov_expr in ('province', f"'{ALL}'"):
        for et_expr in ('eval_type', f"'{ALL}'"):
            rollup_branches.append(
                f'SELECT dimension_name, dimension_value, {prov_expr} AS province, {et_expr} AS eval_type, '
                f'heatedfloorarea FROM tmp_cat_flat'
            )
    conn.execute(f'''
        INSERT INTO agg_by_category
        SELECT dimension_name, dimension_value, province, eval_type, COUNT(*) AS n,
               AVG(heatedfloorarea), MIN(heatedfloorarea), MAX(heatedfloorarea)
        FROM ({' UNION ALL '.join(rollup_branches)})
        GROUP BY dimension_name, dimension_value, province, eval_type
    ''')
    conn.execute('CREATE INDEX idx_agg_category_lookup ON agg_by_category(dimension_name, province, eval_type)')
    conn.commit()
    n = conn.execute('SELECT COUNT(*) FROM agg_by_category').fetchone()[0]
    log(f'agg_by_category: {n} rows')

    # --- Step 7: agg_by_year_category, from the flat temp table, year_basis x 4-way rollup, counts only ---
    log('Building agg_by_year_category...')
    conn.execute('''
        CREATE TABLE agg_by_year_category (
            dimension_name TEXT NOT NULL, dimension_value, province TEXT NOT NULL,
            eval_type TEXT NOT NULL, year_basis TEXT NOT NULL, group_value INTEGER, n INTEGER NOT NULL
        )
    ''')
    for basis in YEAR_BASES:
        rollup_branches = []
        for prov_expr in ('province', f"'{ALL}'"):
            for et_expr in ('eval_type', f"'{ALL}'"):
                rollup_branches.append(
                    f'SELECT dimension_name, dimension_value, {prov_expr} AS province, {et_expr} AS eval_type, '
                    f'{basis} AS group_value FROM tmp_cat_flat'
                )
        conn.execute(f'''
            INSERT INTO agg_by_year_category
            SELECT dimension_name, dimension_value, province, eval_type, '{basis}' AS year_basis,
                   group_value, COUNT(*) AS n
            FROM ({' UNION ALL '.join(rollup_branches)})
            GROUP BY dimension_name, dimension_value, province, eval_type, group_value
        ''')
    conn.execute('''
        CREATE INDEX idx_agg_year_category_lookup
        ON agg_by_year_category(dimension_name, dimension_value, province, eval_type, year_basis)
    ''')
    conn.commit()
    n = conn.execute('SELECT COUNT(*) FROM agg_by_year_category').fetchone()[0]
    log(f'agg_by_year_category: {n} rows')

    for t in ('tmp_year_metrics', 'tmp_province_metrics', 'tmp_cat_flat'):
        conn.execute(f'DROP TABLE IF EXISTS {t}')
    conn.commit()
    conn.close()
    log('Done.')


if __name__ == '__main__':
    main()
