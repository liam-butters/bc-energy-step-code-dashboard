"""
Pushes the 4 locally-rebuilt summary tables (agg_by_year, agg_by_province,
agg_by_category, agg_by_year_category - rebuilt by build_summary_tables.py
against national_full.db, the full national pull) up to Turso via the
admin-import-table Netlify function, in small batches. This is the only
Turso write cost in the new pipeline: a few hundred thousand rows total,
not the tens of millions the old remote-rebuild approach wrote.

Usage:
    python push_summary_tables.py
"""
import json
import sqlite3
import time
import urllib.error
import urllib.request
from pathlib import Path

GATE = "check-2026-12-nrcan-9f3a1c"
URL = f"https://nrcan-step-code-dashboard.netlify.app/.netlify/functions/admin-import-table?gate={GATE}"
DB_PATH = Path(__file__).parent / "national_full.db"
BATCH_SIZE = 1000

TABLES = ["agg_by_year", "agg_by_province", "agg_by_category", "agg_by_year_category"]


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def post(payload):
    data = json.dumps(payload).encode()
    req = urllib.request.Request(URL, data=data, headers={"Content-Type": "application/json"})
    last_err = None
    for attempt in range(5):
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                result = json.loads(resp.read())
                if "error" in result:
                    raise RuntimeError(result["error"])
                return result
        except (urllib.error.URLError, TimeoutError, RuntimeError) as e:
            last_err = e
            log(f"  retry {attempt + 1}/5 after error: {e}")
            time.sleep(2 * (attempt + 1))
    raise RuntimeError(f"failed to post to {payload.get('table')}") from last_err


def push_table(conn, table):
    cur = conn.execute(f"SELECT * FROM {table}")
    columns = [d[0] for d in cur.description]
    rows = cur.fetchall()
    total = len(rows)
    log(f"{table}: {total} rows to push")

    for i in range(0, total, BATCH_SIZE):
        batch = rows[i:i + BATCH_SIZE]
        post({
            "table": table,
            "columns": columns,
            "rows": [list(r) for r in batch],
            "first": i == 0,
            "last": i + BATCH_SIZE >= total,
        })
        log(f"  {table}: pushed {min(i + BATCH_SIZE, total)}/{total}")

    if total == 0:
        # still need create+index even with zero rows
        post({"table": table, "columns": columns, "rows": [], "first": True, "last": True})


def main():
    conn = sqlite3.connect(DB_PATH)
    for table in TABLES:
        push_table(conn, table)
    conn.close()
    log("Done.")


if __name__ == "__main__":
    main()
