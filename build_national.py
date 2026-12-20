"""
Builds national.db from NRCan's public EnerGuide Rating System open data
(https://open.canada.ca/data/en/dataset/0a7619fd-2ffe-44b5-9027-3dfcec0866fd)
- one row per home evaluation, covering all of Canada and both
new-construction (EVALTYPE P/N) and existing-home retrofit (EVALTYPE D/E)
evaluations. Combines every year's CSV passed on the command line into one
`national_homes` table.

This is NOT the same dataset nrcan.db was built from (that's a curated,
BC-only workbook with extra step-code-specific calculated columns this open
data doesn't have - no "Step Achieved", no "Has heat pump?", etc.). The raw
field names mostly match (FURNACEFUEL, PDHWFUEL, ...), so the fuel/
house-type normalization helpers are reused from extract_data.py, but the
metrics here come straight from HOT2000's own raw columns (MEUI, TEDI,
AIR50P, ...) with no step-code recalculation layer - and GHGs here
(ERSGHG) are in tonnes/year, not the kg/year the curated workbook uses, so
this script converts to kg for consistency.

KEPT_COLUMNS is the column list Liam picked by hand from
NRCan_open_data_columns.xlsx - every one of these 165 raw fields is stored
verbatim (as its own column, typed per the NRCan data dictionary), on top
of the normalized/derived convenience fields (city, year_built,
eval_type_label, fossil_fuel_system, heat_pump, cooling, source_year).

Validated on one year (2024) as build_national_pilot.py first - see that
file's history/conversation notes for the pilot results (404,541 rows,
577MB for that year alone with this column set).

Usage:
    python build_national.py 2016.csv 2017.csv ... 2025.csv [--dict path] [--limit N] [--province XX]

Always a full rebuild: drops and recreates national.db from scratch across
every CSV passed in, same reasoning as nrcan.db's own build script - the
source files are the truth, not an accumulating diff.

--province XX (e.g. --province BC) filters to just that province's rows
while building - for fast local dev/test iteration (BC is ~188K of the full
2.39M rows, so the whole pipeline runs ~12x faster) without touching the
full nationwide data on every change. Omit it for the real, full nationwide
build that actually gets synced to Turso.
"""
import csv
import sqlite3
import sys
from pathlib import Path

from extract_data import (
    normalize_city, normalize_house_type, normalize_year,
    is_murb, to_float, fossil_fuel_system_label,
    MIN_PLAUSIBLE_YEAR, MAX_PLAUSIBLE_YEAR, YEARBUILT_MIN_PLAUSIBLE_YEAR,
)


def entry_date_csv_to_year(raw):
    # Unlike extract_data.py's entry_date_to_year() - which parses the
    # curated BC workbook's ENTRYDATE as an Excel date serial number -
    # NRCan's open-data CSVs store ENTRYDATE as a plain "YYYY-MM-DD" string
    # (confirmed: 100% of all 2,386,987 rows across all 10 years match this
    # exact format, no other format present). Passing that string straight
    # into entry_date_to_year() silently returned None for every row (it
    # does float(raw), which raises on a date string) - this was discovered
    # as a real bug: year_entry was 100% null in the built database.
    if not raw or len(raw) < 4 or not raw[:4].isdigit():
        return None
    y = int(raw[:4])
    if y < MIN_PLAUSIBLE_YEAR or y > MAX_PLAUSIBLE_YEAR:
        return None
    return y

OUT_PATH = Path(__file__).parent / 'national.db'

EVAL_TYPE_LABELS = {
    'D': 'Existing home (pre-retrofit)',
    'E': 'Existing home (post-retrofit)',
    'P': 'New home (plan)',
    'N': 'New home (as-built)',
}

# Hand-picked by Liam from NRCan_open_data_columns.xlsx ("Open data
# columns" tab, Keep? = "keep") - every raw field to carry through,
# verbatim, on top of the derived convenience columns below. Column type
# (REAL vs TEXT) is decided per column from the NRCan data dictionary.
KEPT_COLUMNS = """
ACMODELNUMBER AHRI AIR50P AIRCONDTYPE ATTICCEILINGDEF AUXENERGY BASEMENTFLOORAR BUILDINGTYPE
CAFLACEILINGDEF CCASHP CCASHPCAP CEILINGTYPE CEILINS CENVENTSYSTYPE CLIENTCITY CLIENTPCODE
COMMONHEATEDFLOORAREA COMMONSPACEELECCONS COP CRAWLSPFLOORAR CSHDR DATASET DEPRESSEXHAUST
DHWHPTYPE DWHRL1M DWHRM1M EGHCRITNATACH EGHCRITTOTACH EGHDESHTLOSS EGHFCONELEC EGHFCONNGAS
EGHFCONOIL EGHFCONPROP EGHFCONTOTAL EGHFCONWOOD EGHFCONWOODGJ EGHFURNACEAEC EGHHEATFCONSE
EGHHEATFCONSG EGHHEATFCONSO EGHHEATFCONSP EGHHEATFCONSW EGHHLAIR EGHHLCEILING EGHHLEXPOSEDFLR
EGHHLFOUND EGHHLWALLS EGHHLWINDOOR EGHINEXPOSEDFLR EGHSPACEENERGY EIDEF ELGNBCCMP
ENERGYPERFORMANCETIER ENTRYDATE ENVELOPEIMPROVEMENT ERSELECGHG ERSENERGYINTENSITY ERSGHG
ERSHLDOOR ERSHLWINDOW ERSLIGHTAPPLIANCEENERGY ERSNGASGHG ERSOILGHG ERSOTHERELECENERGY ERSPROPGHG
ERSRATING ERSREFHOUSEGHG ERSREFHOUSERATING ERSRENEWABLEELEC ERSRENEWABLEELECGHG ERSRENEWABLEPROD
ERSSPACECOOLENERGY ERSVENTILATIONENERGY ERSWATERHEATINGENERGY ERSWOODGHG EVALTYPE EVALUATIONSID
EXPOSEDFLOOR EXPOSEDFLOORDEF FLOORAREA FNDDEF FNDHDR FNDTYPE FNDWALLINS FOOTPRINT FURNACEFUEL
FURNACEMODEL FURNACETYPE GHGI HEATAFUE HEATEDFLOORAREA HOUSEID HPCAP HPEquipType HPSOURCE HSEVOL
INSCOPEOFNBC KWPV LEAKAR MAINWALLINS MEUI NBCANNUALENEGYCONSUMPTION NBCHOUSEENERGYTARGET NLA NLR
NUMBEROFHEADS NUMBUILDINGSTOREYS NUMDOORS NUMDWELLINGUNITS NUMER34TO39 NUMER40PLUS NUMWINDOWS
NUMWINU105 NUMWINU122 OVERALLIMPROVEMENT PDHWFUEL PDHWTYPE PEAKCOOLINGVALIDATION
PRIMARYDHWTANKVOLUME PROGRAMNAME PROVINCE QTOT QWARN RULESETTYPE SDHWFUEL SDHWTYPE
SECONDARYDHWTANKVOLUME SLABFLOORAREA STOREYS SUPPHTGFUEL1 SUPPHTGFUEL2 SUPPHTGTYPE1 SUPPHTGTYPE2
TEDI TOTALVENTEXH TOTALVENTSUPPLY TYPE1CAPACITY TYPEOFHOUSE UNITSMURBS WALLDEF WEATHERLOC
YEARBUILT ERSDesCoolLoss ERSPVAvailableEnergy ERSTotalConsGHG ERSTotalRenewableGHG SOCApplianceLoad
SOCHotWaterLoad SOCLightingLoad SOCOtherElectricalLoad UtilizedSolarGains RefHLAir RefHLFound
RefHLCeiling RefHLWalls RefHLWinDoor RefHLExposedFlr RefHLWindow RefHLDoor RefDesHtLoss
RefDesCoolLoss RefSpaceEnergy RefSpaceCoolEnergy RefWaterHeatEnergy RefVentilationEnergy
""".split()

NUMERIC_TYPE_PREFIXES = ('decimal', 'integer', 'int', 'float', 'bit')

# 'province' is deliberately not duplicated among the derived columns - the
# raw PROVINCE column already has the clean 2-letter code, and SQLite
# treats column names case-insensitively, so a separate "province" column
# would collide with it anyway.
DERIVED_COLUMNS = ['house_id', 'evaluations_id', 'eval_type', 'eval_type_label', 'city', 'fsa',
                    'source_year', 'year_built', 'year_entry', 'house_type', 'is_murb',
                    'ghg_kg', 'fossil_fuel_system', 'heat_pump', 'cooling']

HAS_HEAT_PUMP = 'Heat Pump'
NO_HEAT_PUMP = 'No Heat Pump'
COOLED = 'Cooled'
NOT_COOLED = 'Not Cooled'


def sql_type_for(dict_type):
    if not dict_type:
        return 'REAL'
    return 'REAL' if str(dict_type).lower().startswith(NUMERIC_TYPE_PREFIXES) else 'TEXT'


def load_dictionary_types(dict_path):
    import openpyxl
    wb = openpyxl.load_workbook(dict_path, read_only=True, data_only=True)
    ws = wb[wb.sheetnames[0]]
    rows = list(ws.iter_rows(values_only=True))[4:]
    # Column layout (header row, index 1): Column Name, Description, Data
    # Type, Used in BC dashboard today?, Keep? - r[2] is the Data Type
    # ("decimal(19,10)", "Integer", ...), not r[1] (the free-text
    # Description), which previously made every numeric-looking column
    # resolve to TEXT (sql_type_for never saw a recognizable type prefix),
    # breaking every downstream _num()-based derived column in
    # add_stepcode_columns.py.
    return {str(r[0]).strip(): r[2] for r in rows if r and r[0]}


def heat_pump_label(rowvals):
    for field in ('HPSOURCE', 'CCASHP'):
        v = rowvals.get(field)
        if isinstance(v, str):
            v = v.strip().lower()
            if v and v not in ('n/a {no heat pump}', 'f', 'false', 'none', ''):
                return HAS_HEAT_PUMP
    return NO_HEAT_PUMP


def cooling_label(rowvals):
    v = rowvals.get('AIRCONDTYPE')
    if isinstance(v, str) and v.strip().lower() not in ('not installed', 'none', ''):
        return COOLED
    if heat_pump_label(rowvals) == HAS_HEAT_PUMP:
        # A heat pump can cool even with no dedicated AC unit.
        return COOLED
    return NOT_COOLED


def row_from_csv(rowvals, col_types, source_year):
    eval_type = (rowvals.get('EVALTYPE') or '').strip() or None
    ghg_tonnes = to_float(rowvals.get('ERSGHG'))
    ghg_kg = ghg_tonnes * 1000 if ghg_tonnes else None

    row = [
        rowvals.get('HOUSEID'),
        rowvals.get('EVALUATIONSID'),
        eval_type,
        EVAL_TYPE_LABELS.get(eval_type, eval_type),
        normalize_city(rowvals.get('CLIENTCITY')),
        (rowvals.get('CLIENTPCODE') or '').strip() or None,
        source_year,
        normalize_year(rowvals.get('YEARBUILT'), min_year=YEARBUILT_MIN_PLAUSIBLE_YEAR),
        entry_date_csv_to_year(rowvals.get('ENTRYDATE')),
        normalize_house_type(rowvals.get('TYPEOFHOUSE')),
        1 if is_murb(rowvals.get('UNITSMURBS')) else 0,
        ghg_kg,
        fossil_fuel_system_label(rowvals),
        heat_pump_label(rowvals),
        cooling_label(rowvals),
    ]
    for c in KEPT_COLUMNS:
        v = rowvals.get(c)
        if col_types[c] == 'REAL':
            row.append(to_float(v))
        else:
            row.append(v.strip() if isinstance(v, str) and v.strip() else None)
    return row, eval_type


def main():
    args = sys.argv[1:]
    dict_path = None
    limit = None
    province = None
    csv_paths = []
    i = 0
    while i < len(args):
        if args[i] == '--dict':
            dict_path = Path(args[i + 1])
            i += 2
        elif args[i] == '--limit':
            limit = int(args[i + 1])
            i += 2
        elif args[i] == '--province':
            province = args[i + 1]
            i += 2
        else:
            csv_paths.append(Path(args[i]))
            i += 1
    if not csv_paths:
        raise SystemExit('Usage: python build_national.py year1.csv year2.csv ... [--dict path] [--limit N] [--province XX]')
    if dict_path is None:
        dict_path = csv_paths[0].parent / 'data_dictionary.xlsx'

    dict_types = load_dictionary_types(dict_path)
    col_types = {c: sql_type_for(dict_types.get(c)) for c in KEPT_COLUMNS}
    all_columns = DERIVED_COLUMNS + KEPT_COLUMNS

    if OUT_PATH.exists():
        OUT_PATH.unlink()
    conn = sqlite3.connect(OUT_PATH)

    col_defs = []
    for c in DERIVED_COLUMNS:
        if c in ('year_built', 'year_entry', 'source_year'):
            col_defs.append(f'"{c}" INTEGER')
        elif c == 'is_murb':
            col_defs.append(f'"{c}" INTEGER NOT NULL')
        elif c == 'ghg_kg':
            col_defs.append(f'"{c}" REAL')
        else:
            col_defs.append(f'"{c}" TEXT')
    for c in KEPT_COLUMNS:
        col_defs.append(f'"{c}" {col_types[c]}')
    conn.execute(f'CREATE TABLE national_homes (id INTEGER PRIMARY KEY, {", ".join(col_defs)})')
    for c in ('PROVINCE', 'eval_type', 'year_built', 'city', 'source_year'):
        conn.execute(f'CREATE INDEX idx_nh_{c.lower()} ON national_homes("{c}")')
    conn.execute('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)')

    placeholders = ','.join('?' * len(all_columns))
    quoted_columns = ','.join(f'"{c}"' for c in all_columns)
    insert_sql = f'INSERT INTO national_homes ({quoted_columns}) VALUES ({placeholders})'

    grand_total = 0
    eval_type_totals = {}
    per_file_counts = []
    for csv_path in csv_paths:
        try:
            source_year = int(csv_path.stem)
        except ValueError:
            source_year = None  # e.g. "2004-2006.csv"

        buf = []
        file_scanned = 0
        file_kept = 0
        print(f'Reading {csv_path.name} ...')
        with open(csv_path, encoding='utf-8-sig', newline='') as f:
            reader = csv.DictReader(f)
            for rowvals in reader:
                file_scanned += 1
                if limit and file_scanned > limit:
                    break
                if province and (rowvals.get('PROVINCE') or '').strip() != province:
                    continue
                row, eval_type = row_from_csv(rowvals, col_types, source_year)
                eval_type_totals[eval_type] = eval_type_totals.get(eval_type, 0) + 1
                buf.append(row)
                file_kept += 1
                if len(buf) >= 20000:
                    conn.executemany(insert_sql, buf)
                    buf.clear()
            if buf:
                conn.executemany(insert_sql, buf)
        conn.commit()
        grand_total += file_kept
        per_file_counts.append((csv_path.name, file_kept))
        print(f'  {csv_path.name}: {file_kept} rows kept of {file_scanned} scanned (running total {grand_total})')

    conn.executemany(
        'INSERT INTO meta (key, value) VALUES (?, ?)',
        [
            ('source_files', ', '.join(p.name for p in csv_paths)),
            ('total_rows', str(grand_total)),
            ('columns', str(len(all_columns))),
        ],
    )
    conn.commit()
    conn.close()

    size_mb = OUT_PATH.stat().st_size / 1_000_000
    print(f'\nDone: {grand_total} rows across {len(csv_paths)} files, wrote {OUT_PATH} ({size_mb:.2f} MB), '
          f'{len(all_columns)} columns')
    print('Per-file counts:', per_file_counts)
    print('EVALTYPE breakdown:', eval_type_totals)

    # NRCan's open-data downloads are known to sometimes overlap (the same
    # evaluation can appear in more than one yearly download) - (EVALUATIONSID,
    # eval_type) is the real business key for "the same evaluation event", so a
    # count > 1 for the same pair is a genuine duplicate, not a legitimate
    # separate D/E re-evaluation of the same house (those share evaluations_id
    # but differ in eval_type). Checked once by hand against a full-row,
    # all-221-column hash on the full 2016-2025 build and got the same answer
    # (zero), so this cheaper, indexed check is trusted as the standing
    # regression guard on every future twice-yearly rebuild instead of
    # repeating the expensive full hash.
    conn = sqlite3.connect(OUT_PATH)
    cur = conn.execute('''
        SELECT COUNT(*), COALESCE(SUM(c), 0) FROM (
            SELECT COUNT(*) c FROM national_homes
            GROUP BY evaluations_id, eval_type
            HAVING c > 1
        )
    ''')
    dup_groups, dup_rows_total = cur.fetchone()
    conn.close()
    if dup_groups:
        excess = dup_rows_total - dup_groups
        print(f'\n*** WARNING: {dup_groups} (evaluations_id, eval_type) pairs appear more than once '
              f'({excess} excess rows) - this looks like NRCan\'s known overlapping-download issue. '
              f'Investigate before using this build; duplicates should be removed. ***')
    else:
        print('Duplicate check: no (evaluations_id, eval_type) pair appears more than once - clean.')


if __name__ == '__main__':
    main()
