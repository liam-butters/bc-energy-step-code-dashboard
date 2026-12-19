"""
Applies the verified year_built/year_entry fix to national_full.db (the full
national pull from pull_national_homes.py). Same SQL verified earlier this
session against the local BC-only national.db with zero mismatches against
known-correct reference tables - see build_national.py's
entry_date_csv_to_year()/normalize_year() for why this is the correct
derivation.

Usage:
    python apply_year_fix.py
"""
import sqlite3
import time
from pathlib import Path

DB_PATH = Path(__file__).parent / "national_full.db"


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def main():
    conn = sqlite3.connect(DB_PATH)
    conn.execute('ALTER TABLE national_homes ADD COLUMN year_built INTEGER')
    conn.execute('ALTER TABLE national_homes ADD COLUMN year_entry INTEGER')

    before_yb_null = conn.execute('SELECT COUNT(*) FROM national_homes WHERE YEARBUILT IS NULL').fetchone()[0]
    before_ed_null = conn.execute('SELECT COUNT(*) FROM national_homes WHERE ENTRYDATE IS NULL').fetchone()[0]
    total = conn.execute('SELECT COUNT(*) FROM national_homes').fetchone()[0]
    log(f'total rows: {total}, raw YEARBUILT null: {before_yb_null}, raw ENTRYDATE null: {before_ed_null}')

    log('Deriving year_built/year_entry...')
    conn.execute('''
      UPDATE national_homes SET
        year_built = CASE
          WHEN YEARBUILT IS NOT NULL AND CAST(YEARBUILT AS INTEGER) BETWEEN 1600 AND CAST(strftime('%Y','now') AS INTEGER) + 1
          THEN CAST(YEARBUILT AS INTEGER) ELSE NULL END,
        year_entry = CASE
          WHEN ENTRYDATE IS NOT NULL AND length(ENTRYDATE) >= 4 AND substr(ENTRYDATE,1,4) GLOB '[0-9][0-9][0-9][0-9]'
               AND CAST(substr(ENTRYDATE,1,4) AS INTEGER) BETWEEN 1990 AND CAST(strftime('%Y','now') AS INTEGER) + 1
          THEN CAST(substr(ENTRYDATE,1,4) AS INTEGER) ELSE NULL END
    ''')
    conn.commit()

    after_yb_null = conn.execute('SELECT COUNT(*) FROM national_homes WHERE year_built IS NULL').fetchone()[0]
    after_ed_null = conn.execute('SELECT COUNT(*) FROM national_homes WHERE year_entry IS NULL').fetchone()[0]
    log(f'post-fix year_built null: {after_yb_null}, year_entry null: {after_ed_null}')
    conn.close()


if __name__ == '__main__':
    main()
