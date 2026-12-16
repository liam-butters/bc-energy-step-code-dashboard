"""
Rebuilds dashboard/nrcan.db (SQLite) from the "Conditioned Data" tab of
"NRCan Database Analysis.xlsx" - one row per home, instead of data.json's
pre-aggregated (city, year, house type, MURB, climate zone, step achieved)
cells. A real table lets a future backend answer an arbitrary filter
combination with a SQL WHERE clause instead of being limited to whatever
grouping was baked into the JSON cube ahead of time.

Shares every normalization rule (FSA/city lookup and its spelling fixes,
fuel-type matching, step/limiting-parameter logic, year parsing, ...) with
extract_data.py via load_workbook_rows() and the same helper functions -
there is exactly one copy of each rule, not two that can drift apart.

Refreshing for new NRCan data (expected ~2x/year): just re-run this. It
always does a full rebuild (drop + recreate `homes`, repopulate from
whatever is currently in the workbook) rather than an incremental
upsert - simplest and safest, since the workbook itself is the source of
truth and can have rows corrected/removed between refreshes, not just
added. The table's own `source_file`/`generated_at`/`total_rows` metadata
(in the `meta` table) records which run produced the data currently loaded.

Usage:
    python build_sqlite.py ["path to workbook.xlsx"]
"""
import datetime
import sqlite3
import sys
from pathlib import Path

from extract_data import (
    DEFAULT_WORKBOOK, NUMERIC_FIELDS, CATEGORY_FIELDS, CATEGORY_FIELD_NORMALIZERS,
    ZERO_AS_MISSING, FLOOR_AREA_FALLBACK_FIELD,
    load_workbook_rows, to_float, limiting_param_label, fossil_fuel_system_label,
)
from regions import UNMAPPED_LABEL

OUT_PATH = Path(__file__).parent / 'nrcan.db'

# Every numeric column the `homes` table stores, in insertion order - the
# generic NUMERIC_FIELDS-derived ones, plus the handful computed specially
# (ghg/ghg_intensity/design_*_per_area), same reasoning as apply_row() in
# extract_data.py.
NUMERIC_COLUMNS = list(NUMERIC_FIELDS.values()) + [
    'ghg', 'ghg_intensity', 'design_heat_loss_per_area', 'design_cool_load_per_area',
]
# Every category column, in insertion order - the ones read as-is from the
# workbook's own CATEGORY_FIELDS columns, plus the ones this script derives
# itself from raw fuel/system fields (same functions extract_data.py uses
# for its own 'fossil_fuel_system'/'limiting_param' category histograms).
CATEGORY_COLUMNS = list(CATEGORY_FIELDS.values()) + ['fossil_fuel_system', 'limiting_param']

SCHEMA = f"""
CREATE TABLE homes (
    id INTEGER PRIMARY KEY,
    city TEXT NOT NULL,
    region TEXT NOT NULL,
    year_built INTEGER,
    year_entry INTEGER,
    is_murb INTEGER NOT NULL,
    house_type TEXT,
    climate_zone TEXT,
    {','.join(f'{c} REAL' for c in NUMERIC_COLUMNS)},
    {','.join(f'{c} TEXT' for c in CATEGORY_COLUMNS)}
);
CREATE INDEX idx_homes_city ON homes(city);
CREATE INDEX idx_homes_year_built ON homes(year_built);
CREATE INDEX idx_homes_year_entry ON homes(year_entry);
CREATE INDEX idx_homes_climate_zone ON homes(climate_zone);
CREATE INDEX idx_homes_step_achieved ON homes(step_achieved);

CREATE TABLE meta (
    key TEXT PRIMARY KEY,
    value TEXT
);
"""


def row_metrics(rowvals):
    """
    Mirrors apply_row()/collect_median_values() in extract_data.py: same
    fields, same zero-as-missing handling, same derived ratios - but
    returns one flat dict of metric -> value|None for a single home,
    instead of accumulating into a cube cell.
    """
    out = {}
    for field, key in NUMERIC_FIELDS.items():
        fv = to_float(rowvals.get(field))
        if fv is not None and fv == 0 and key in ZERO_AS_MISSING:
            fv = None
        out[key] = fv
    ghg = to_float(rowvals.get('GHGs'))
    floor_area = to_float(rowvals.get('HEATEDFLOORAREA'))
    out['ghg'] = ghg
    out['ghg_intensity'] = (ghg / floor_area) if (ghg and floor_area) else None
    area = floor_area or to_float(rowvals.get(FLOOR_AREA_FALLBACK_FIELD))
    heat_loss = to_float(rowvals.get('EGHDESHTLOSS'))
    cool_load = to_float(rowvals.get('ERSDesCoolLoss'))
    out['design_heat_loss_per_area'] = (heat_loss / area) if (area and heat_loss) else None
    out['design_cool_load_per_area'] = (cool_load / area) if (area and cool_load) else None
    return out


def row_categories(rowvals):
    """
    Mirrors apply_row()'s category handling, for one home. Skips 'Step
    Achieved' - that field is already supplied as derived['step_achieved']
    (normalize_step_achieved(), which maps a blank value to 'Unknown' since
    it's a filter dimension here, not a histogram entry that can just skip
    blanks like the rest of CATEGORY_FIELDS does).
    """
    out = {}
    for field, key in CATEGORY_FIELDS.items():
        if field == 'Step Achieved':
            continue
        cv = rowvals.get(field)
        cv = cv.strip() if isinstance(cv, str) else cv
        if field in CATEGORY_FIELD_NORMALIZERS:
            cv = CATEGORY_FIELD_NORMALIZERS[field](cv)
        out[key] = cv or None
    out['fossil_fuel_system'] = fossil_fuel_system_label(rowvals)
    out['limiting_param'] = limiting_param_label(rowvals)
    return out


def main():
    wb_path = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_WORKBOOK

    homes = []
    # field -> lowercased value -> {original casing: count}, same
    # case-variant merge extract_data.py does, applied per-home here instead
    # of to an already-aggregated histogram.
    case_variants = {key: {} for key in CATEGORY_COLUMNS}
    excluded_unmapped = {}
    total_rows = 0

    for rowvals, derived in load_workbook_rows(wb_path):
        region = derived['region']
        city = derived['city']
        if region == UNMAPPED_LABEL:
            excluded_unmapped[city] = excluded_unmapped.get(city, 0) + 1
            continue
        total_rows += 1

        metrics = row_metrics(rowvals)
        categories = row_categories(rowvals)
        for key, cv in categories.items():
            if isinstance(cv, str):
                by_lower = case_variants[key].setdefault(cv.lower(), {})
                by_lower[cv] = by_lower.get(cv, 0) + 1

        homes.append({
            'city': city,
            'region': region,
            'year_built': derived['year_built'],
            'year_entry': derived['year_entry'],
            'is_murb': 1 if derived['is_murb'] else 0,
            'house_type': derived['house_type'],
            'climate_zone': derived['climate_zone'],
            'step_achieved': derived['step_achieved'],
            **metrics,
            **categories,
        })

        if total_rows % 20000 == 0:
            print(f'  ... {total_rows} rows')

    print(f'Done: {total_rows} rows kept')

    # Canonicalize case variants (e.g. "Natural gas" / "Natural Gas") to
    # whichever casing is most common for that field, same as
    # extract_data.py's data.json output.
    canonical = {
        key: {lower: max(variants.items(), key=lambda kv: kv[1])[0] for lower, variants in by_lower.items()}
        for key, by_lower in case_variants.items()
    }
    merged = 0
    for home in homes:
        for key in CATEGORY_COLUMNS:
            cv = home.get(key)
            if isinstance(cv, str):
                canon = canonical[key].get(cv.lower(), cv)
                if canon != cv:
                    merged += 1
                    home[key] = canon
    if merged:
        print(f'Merged {merged} case-variant category values into their most common casing')

    if OUT_PATH.exists():
        OUT_PATH.unlink()
    conn = sqlite3.connect(OUT_PATH)
    conn.executescript(SCHEMA)

    all_columns = ['city', 'region', 'year_built', 'year_entry', 'is_murb',
                    'house_type', 'climate_zone'] + NUMERIC_COLUMNS + CATEGORY_COLUMNS
    placeholders = ','.join('?' * len(all_columns))
    conn.executemany(
        f"INSERT INTO homes ({','.join(all_columns)}) VALUES ({placeholders})",
        [[home.get(c) for c in all_columns] for home in homes],
    )
    conn.executemany(
        "INSERT INTO meta (key, value) VALUES (?, ?)",
        [
            ('source_file', wb_path.name),
            ('generated_at', datetime.datetime.now().isoformat(timespec='seconds')),
            ('total_rows', str(total_rows)),
        ],
    )
    conn.commit()
    conn.close()

    size_mb = OUT_PATH.stat().st_size / 1_000_000
    print(f'Wrote {OUT_PATH} ({size_mb:.2f} MB)')

    if excluded_unmapped:
        total_excluded = sum(excluded_unmapped.values())
        print(f'\nExcluded {total_excluded} homes ({len(excluded_unmapped)} distinct city values) with no '
              f'regional district mapping in regions.py - add them there to include them:')
        for c, n in sorted(excluded_unmapped.items(), key=lambda kv: -kv[1]):
            print(f'  {n:5d}  {c}')


if __name__ == '__main__':
    main()
