# BC Energy Step Code Dashboard

A filterable dashboard of BC Energy Step Code home evaluation data, built from
the "Conditioned Data" tab of `NRCan Database Analysis.xlsx`.

**Live site:** published via GitHub Pages from this repo (see repo settings for the URL).

## What's here

- `extract_data.py` — streams the Conditioned Data sheet directly from the
  workbook (no Excel/pandas needed) and aggregates it into `data.json`,
  grouped by municipality and year built, with counts/sums for MEUI, TEDI,
  airtightness, GHGs, envelope insulation, and category breakdowns (heating,
  cooling, DHW, step code achieved, etc.).
- `regions.py` — a hand-built lookup from each municipality string found in
  the data (including typos and rural localities) to its BC regional
  district, used to group municipalities in the dashboard.
- `data.json` — the aggregated dataset the page reads. Pre-aggregated by
  (municipality, year) so the page stays small and fast even though the
  source sheet has tens of thousands of rows.
- `index.html` — the dashboard itself: a static page (D3.js + vanilla JS)
  that fetches `data.json` and renders filterable charts. No build step,
  no backend.

## Refreshing the data

Whenever the source workbook has new data (NRCan supplies it ~2x/year):

```bash
python extract_data.py "path to NRCan Database Analysis.xlsx"
```

This regenerates `data.json` in place. Commit and push it to update the
published site. If a municipality is missing from `regions.py`, the script
reports it at the end of the run as "Unmapped / other" so it can be added.

## nrcan.db - a queryable per-home SQLite database

`build_sqlite.py` rebuilds `nrcan.db` from the same workbook, the same way:

```bash
python build_sqlite.py ["path to workbook.xlsx"]
```

Unlike `data.json` (pre-aggregated into fixed city/year/house-type/MURB/
climate-zone/step cells, because a static page has to ship whatever
grouping it'll ever need ahead of time), `nrcan.db`'s `homes` table has one
row per home, with every metric and category this dashboard currently
derives already computed as real columns - so a future backend can filter
and aggregate by any combination on the fly with a plain SQL query, not
just the combinations data.json happened to pre-bake.

Both scripts share the exact same normalization (FSA/city lookup and its
spelling fixes, fuel-type matching, step/limiting-parameter logic, ...) via
`load_workbook_rows()` in `extract_data.py` - there's one copy of each rule,
not two that can quietly drift apart.

Always a full rebuild (drop + recreate), never an incremental upsert: the
workbook itself is the source of truth and rows can be corrected or removed
between refreshes, not just added, so re-running this after every new NRCan
drop is both the simplest and the safest way to stay in sync. The `meta`
table records which workbook (`source_file`) and when (`generated_at`)
produced the data currently loaded, and how many homes (`total_rows`).

Not yet wired into any backend or published site - `nrcan.db` is the first
phase of moving the dashboard off static pre-aggregation (see repo history/
conversation notes for the plan), and is currently a local build artifact
only (not committed).

## Privacy

`data.json` contains only counts and sums aggregated by municipality and
year built — no addresses, names, or other record-level identifiers.
