"""
Exports BC-only, year-built aggregates from the local national.db so they can
be compared against the original BC dashboard's data.json (same aggregates,
same filters) in verify_bc.html.

Only eval_type='N' (final as-built) is included - the curated workbook's own
source query keeps one evaluation per house, and comparing against both 'N'
and 'P' (design-stage) evaluations roughly doubles the count for no reason.

ghg_intensity here is ghgs_stepcode (BC-specific emissions factors) divided
by heated floor area (falls back to gross floor area) - this matches the
original workbook's own ghg_intensity formula. It is NOT the same as the
calculated_ghgi column stored in national.db, which deliberately uses
ghgs_nrcan (NRCan-standard EFs) instead, for AHJ/municipal comparisons that
need to stay independent of BUILDINGTYPE/NUMDWELLINGUNITS - that column isn't
comparable to the original dashboard's GHG intensity chart.

Usage: python export_verify_bc.py [path/to/national.db]
"""
import datetime
import json
import sqlite3
import sys

DB_PATH = sys.argv[1] if len(sys.argv) > 1 else 'national.db'
OUT_PATH = 'verify_bc_national.json'

conn = sqlite3.connect(DB_PATH)
conn.row_factory = sqlite3.Row
cur = conn.cursor()
cur.execute('''
  SELECT year_built AS year,
    COUNT(*) AS count,
    AVG(calculated_meui) AS meui,
    AVG(calculated_tedi) AS tedi,
    AVG(ghgs_stepcode) AS ghg,
    AVG(ghgs_stepcode / COALESCE(NULLIF(HEATEDFLOORAREA, 0), FLOORAREA)) AS ghg_intensity,
    SUM(CASE WHEN step_achieved = 5 THEN 1 ELSE 0 END) AS step5,
    SUM(CASE WHEN step_achieved = 4 THEN 1 ELSE 0 END) AS step4,
    SUM(CASE WHEN step_achieved = 3 THEN 1 ELSE 0 END) AS step3,
    SUM(CASE WHEN step_achieved = 0 THEN 1 ELSE 0 END) AS stepfail
  FROM national_homes
  WHERE PROVINCE = 'BC' AND eval_type = 'N' AND year_built BETWEEN 2014 AND 2026
  GROUP BY year_built ORDER BY year_built
''')
rows = [dict(r) for r in cur.fetchall()]

out = {
    'generated_at': datetime.datetime.now(datetime.timezone.utc).isoformat(),
    'source': 'national.db (local rebuild of NRCan open data, 2016-2025 CSVs), '
              'filtered to PROVINCE=BC and eval_type=N (final as-built evaluation '
              'only, matching the curated workbook pipeline)',
    'note': 'ghg_intensity is ghgs_stepcode (BC-specific emissions factors) divided '
            'by heated floor area (falls back to gross floor area) - matching the '
            'original workbook formula, not the calculated_ghgi column (which uses '
            'ghgs_nrcan on purpose for AHJ/municipal comparisons).',
    'rows': rows,
}
with open(OUT_PATH, 'w', encoding='utf-8') as f:
    json.dump(out, f, indent=2)
print('Wrote', len(rows), 'rows to', OUT_PATH)
