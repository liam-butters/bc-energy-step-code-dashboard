"""
One-time (per refresh) tool: pulls the full national_homes table down from
Turso via the read-only admin-export-rows Netlify function, paginated by id,
into a local SQLite database (national_full.db). Reads are cheap on Turso
(500M+/month even on the free tier) - this replaces running the expensive
rebuild SQL (joins, unions, category flattening, rollups) on Turso itself,
which is what maxed out the write quota repeatedly. All of that work now
happens locally instead, via build_summary_tables.py against the output of
this script (after apply_year_fix.py corrects year_built/year_entry).

Usage:
    python pull_national_homes.py
"""
import json
import sqlite3
import time
import urllib.error
import urllib.request
from pathlib import Path

GATE = "check-2026-12-nrcan-9f3a1c"
BASE_URL = f"https://nrcan-step-code-dashboard.netlify.app/.netlify/functions/admin-export-rows?gate={GATE}"
OUT_PATH = Path(__file__).parent / "national_full.db"
PAGE_SIZE = 20000

COLUMN_TYPES = {
    "id": "INTEGER", "PROVINCE": "TEXT", "eval_type": "TEXT",
    "YEARBUILT": "REAL", "ENTRYDATE": "TEXT",
    "HEATEDFLOORAREA": "REAL", "rounded_ach": "REAL", "NLA": "REAL",
    "calculated_nlr": "REAL", "calculated_meui": "REAL",
    "calculated_meui_pct_improvement": "REAL", "calculated_tedi": "REAL",
    "calculated_tedi_pct_imp": "REAL", "ghg_kg": "REAL", "calculated_ghgi": "REAL",
    "step_achieved": "TEXT", "ach_step": "TEXT", "meui_step_achieved": "TEXT",
    "tedi_step_achieved": "TEXT", "el_achieved": "TEXT",
    "has_gas": "INTEGER", "has_heat_pump": "INTEGER", "has_cooling": "INTEGER",
    "primary_heating_system": "TEXT", "primary_space_heating_fuel": "TEXT",
    "energy_elec_gj": "REAL", "energy_gas_gj": "REAL",
    "energy_propane_gj": "REAL", "energy_oil_gj": "REAL",
    "elec_ef_default_gj": "REAL",
}


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def fetch_page(after):
    url = f"{BASE_URL}&after={after}&limit={PAGE_SIZE}"
    last_err = None
    for attempt in range(5):
        try:
            with urllib.request.urlopen(url, timeout=30) as resp:
                return json.loads(resp.read())
        except (urllib.error.URLError, TimeoutError) as e:
            last_err = e
            log(f"  retry {attempt + 1}/5 after error: {e}")
            time.sleep(2 * (attempt + 1))
    raise RuntimeError(f"failed to fetch page after={after}") from last_err


def main():
    if OUT_PATH.exists():
        OUT_PATH.unlink()
    conn = sqlite3.connect(OUT_PATH)
    conn.execute("PRAGMA journal_mode = OFF")
    conn.execute("PRAGMA synchronous = OFF")

    columns = list(COLUMN_TYPES.keys())
    col_defs = ", ".join(f'"{c}" {COLUMN_TYPES[c]}' for c in columns)
    conn.execute(f"CREATE TABLE national_homes ({col_defs})")
    placeholders = ", ".join("?" for _ in columns)
    insert_sql = f"INSERT INTO national_homes VALUES ({placeholders})"

    after = 0
    total = 0
    while True:
        data = fetch_page(after)
        if "error" in data:
            raise RuntimeError(f"export function error: {data['error']}")
        rows = data["rows"]
        if not rows:
            break
        tuples = [tuple(row.get(c) for c in columns) for row in rows]
        conn.executemany(insert_sql, tuples)
        conn.commit()
        total += len(rows)
        after = rows[-1]["id"]
        log(f"  pulled {total} rows (last id={after})")
        if len(rows) < PAGE_SIZE:
            break

    log("Creating indexes...")
    conn.execute("CREATE UNIQUE INDEX idx_nf_id ON national_homes(id)")
    conn.execute("CREATE INDEX idx_nf_province ON national_homes(PROVINCE)")
    conn.commit()

    n = conn.execute("SELECT COUNT(*) FROM national_homes").fetchone()[0]
    log(f"Done. Total rows: {n}")
    conn.close()


if __name__ == "__main__":
    main()
