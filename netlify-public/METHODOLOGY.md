# Methodology — National Energy Dashboard

This document explains every calculated (non-raw) value shown anywhere in the
national dashboard. "Raw" fields — the ones reported directly by NRCan in the
EnerGuide Rating System open dataset — are not covered here; this is only the
derived columns this project computes on top of them.

The authoritative source for all of this is
[`add_stepcode_columns.py`](dashboard/add_stepcode_columns.py), which computes
these values once for every home in `national.db`. This document is meant to
stay in sync with that script — if the formula changes, update this file in the
same commit.

Climate zone, HDD (heating degree days) and the BC Energy Step Code "step"
calculations below were originally built for BC homes only and have since been
extended nationwide (see "Climate zone & HDD matching"). They are shown for
homes in any province for comparison purposes, but the Step Code itself is a BC
building-code requirement — a step number for a home outside BC describes how
it *would* compare under BC's thresholds, not a code it was actually built to.

## Heated floor area (`effective_floor_area`)

Every per-area calculation below (GHG intensity, TEDI, MEUI, design heat
loss/gain per area) and the "Heated Floor Area" chart itself use a single
derived column, `effective_floor_area`, instead of reading `HEATEDFLOORAREA`
directly:

- `HEATEDFLOORAREA` when it is **≥ 10 m²** AND — when `FLOORAREA` is also
  known — its ratio to `FLOORAREA` is between **0.2 and 5.0**
- otherwise `FLOORAREA`
- `null` if neither is usable

**Why 10 m²:** no real home is smaller than that, so a `HEATEDFLOORAREA`
below it is a missing/blank-field sentinel, not real data. As of the
2026-12-22 outlier review, 309,784 rows (12.6% of the dataset, concentrated
in QC and ON) had `HEATEDFLOORAREA` below 10 m² — 309,782 of them exactly 0,
the other two at 0.2 and 1.8 m². Real values resume immediately above the
threshold with a smooth, continuous distribution (10.2, 10.4, 11.0, 11.6,
11.9, 12.4, 12.9, 13.4, 14.1 m², ...) consistent with legal minimum
secondary-suite sizes — 10 m² sits in the gap between "obviously not a home"
and "plausible tiny dwelling." Every one of the 309,784 affected rows has a
usable `FLOORAREA` ≥ 10 m², so the fallback always succeeds against this
dataset.

**Why a 0.2–5.0 ratio:** `HEATEDFLOORAREA` should almost always be close to
`FLOORAREA` (median ratio ~0.99 nationwide) — heated space is a subset of
total floor space, give or take an unheated garage/basement, or a
multi-storey home's heated area summing to a few times its footprint. The
ratio's histogram decays smoothly out to ~4× (plausible for a tall
multi-storey home), then jumps back up in a distinct bump at 5–10×+ —
consistent with a sqft-entered-as-m² unit mistake (ratio ≈ 10.76), e.g.
EVALUATIONSID 1447946: `HEATEDFLOORAREA` 4600 m² vs `FLOORAREA` 572 m², an
8.04× ratio nothing in a real home explains. 0.2–5.0 sits in the gap between
the real population and that error cluster. As of the 2026-12-22 review,
2,641 rows (0.12% of rows with both fields present) fell outside it.

Before this fix, several charts read `HEATEDFLOORAREA` (or a per-query
`COALESCE(NULLIF(HEATEDFLOORAREA,0), NULLIF(FLOORAREA,0))` expression that
only caught the exact-0 case) directly — most visibly, the "Heated Floor
Area" chart's own average was dragged down by the ~310k sentinel rows.
`effective_floor_area` is computed once per row in `add_stepcode_columns.py`
and reused everywhere a floor-area denominator or display value is needed,
so there's one definition instead of several slightly different ad hoc
fallbacks.

**Not used for the Step Code's own official threshold/bucket logic** — the
Emissions Level per-area test, the TEDI ≥ 210 m² adjustment, the MEUI step
lookup's floor-area band, the MEUI-%-improvement step thresholds, and
`tedi_size_bucket` all keep their original fallback (exact 0, or no fallback
at all, matching specific verified-against-curated-workbook edge cases).
Those are regulatory calculations replicated byte-for-byte against the
curated BC Step Code workbook, not dashboard chart averages, so changing
their threshold risks diverging from the official methodology they're meant
to reproduce.

## Fuel & equipment classification

**Has gas? (`has_gas`)** — "Yes" if any of the home's primary furnace fuel,
primary or secondary domestic hot water fuel, or either supplementary heating
fuel is natural gas or propane; "No" otherwise.

**Has heat pump? (`has_heat_pump`)** — "Yes" unless the heat-pump-source field
is blank, "N/A {No Heat Pump}", or "0".

**Has cooling? (`has_cooling`)** — "Yes" if the home has a dedicated air
conditioner (anything other than "Not Installed" in that field) **or** has a
heat pump (a heat pump can cool even with no separate AC unit).

**Is dual fuel? (`is_dual_fuel`)** — "Yes" only when the home has a heat pump
*and* its furnace fuel is gas or propane (a hybrid system that can switch
between the two).

**Primary space heating fuel (`primary_space_heating_fuel`)** — "Electricity"
if dual-fuel or the furnace fuel is electric; "Natural Gas or Propane" if the
furnace runs on gas/propane and it isn't dual-fuel; otherwise unclassified.

**Primary heating system (`primary_heating_system`)** — one of: Heat Pump,
Dual Fuel, Electric Resistance (+ AC), or Furnace (w/ or w/o AC) — derived from
the four fields above.

## Airtightness

**Rounded ACH50 (`rounded_ach`)** — the home's blower-door result
(`AIR50P`), rounded to 2 decimal places.

**Airtightness step (`ach_step`)** — Step 5 at ACH50 ≤ 1.0, Step 4 at ≤ 1.5,
Step 3 at ≤ 2.5, with one extra allowance: a non-single-detached house also
reaches Step 3 at ≤ 3.0 ACH50.

**Calculated NLR (`calc_nlr`)** — Normalized Leakage Rate, computed from
ACH50, house volume and the leakage-area-to-NLA ratio.

**Airtightness step achieved (`airtightness_step`)** — the *best* of the
ACH50-based step, the NLR-based step (Step 5 ≤ 0.35, 4 ≤ 0.53, 3 ≤ 0.89) and
the NLA-based step (Step 5 ≤ 0.48, 4 ≤ 0.72, 3 ≤ 1.2) — whichever of the three
measurements gives the home credit for the highest step.

## TEDI (Thermal Energy Demand Intensity)

**Calculated TEDI (`calc_tedi`)** — auxiliary (space-conditioning) energy
converted to kWh/m²/yr, divided by `effective_floor_area` (see "Heated floor
area" above).

**TEDI % improvement (`calc_tedi_pct_imp`)** — the home's total design heat
loss compared to a CSA F280 reference house's, as a fraction improved.

**TEDI step achieved (`tedi_step_achieved`)** — Step 3–5 thresholds that vary
by climate zone and HDD, met either by an absolute max TEDI *or* by the % TEDI
improvement meeting a separate threshold (20/40/70% for homes under 300 m³
interior volume, 10/30/60% above) — whichever qualifies the home for the
higher step.

## MEUI (Mechanical Energy Use Intensity)

**Calculated MEUI (`calculated_meui`)** — total energy consumption (minus a
per-unit baseline for multi-unit buildings) converted to kWh/m²/yr and divided
by `effective_floor_area` (see "Heated floor area" above).

**MEUI % improvement (`calculated_meui_pct_improvement`)** — the home's total
energy consumption compared to its CSA F280 reference house, as a percentage
improvement. Uses NRCan's own pre-computed field when available, otherwise
recomputed from the reference-house rating directly.

**MEUI step achieved (`meui_step_achieved`)** — looked up from a climate-zone
× floor-area-band × AC-coverage table of maximum allowable MEUI values (the
same lookup table BC's Energy Step Code uses).

**MEUI % improvement step achieved (`meui_pct_improvement_step_achieved`)** —
Step 5 at ≥ 70%/60% improvement, Step 4 at ≥ 40%/30%, Step 3 at ≥ 20%/10%
(lower thresholds for homes ≤ 300 m²).

**Overall MEUI achieved (`overall_meui_achieved`)** — the *better* of the
MEUI-step and MEUI-%-improvement-step results above.

## Overall Step Code achieved (`step_achieved`)

The **lowest** of: airtightness step achieved, TEDI step achieved, and
overall MEUI achieved — whichever of the three is the limiting factor. If any
one of the three is an outright fail (0), the overall result is 0. If any one
is simply not computable (missing data) while the others are, the overall
result is also left blank rather than guessed from the other two — the Step
Code's own logic treats "unknown" and "0" as different things and this
preserves that distinction.

## Emissions

**GHG emissions, kg (`ghg_kg`)** — NRCan's own official EnerGuide GHG rating
(`ERSGHG`, reported in tonnes), converted to kilograms. This is NRCan's own
number, not recomputed by this project.

**BC Step Code GHGs (`ghgs_stepcode`)** — a separate, BC-specific
recalculation of annual GHG emissions directly from the home's fuel
consumption (electricity, gas, propane, oil), used only to determine Emissions
Level (EL) below. It always uses the BC Building Code's flat emission factors
and subtracts a per-unit baseline for multi-unit buildings — this is
Step-Code-specific by definition (only ever evaluated for BC homes in
practice), so neither of those is adjustable.

**NRCan-wide GHGs (`ghgs_nrcan`)** and **GHG intensity (`calculated_ghgi`)**
— a second, building-type-agnostic recalculation used for the Emissions tab's
charts, the province comparison and the map (not `ghgs_stepcode`, and not
`ghg_kg`). It applies a province-specific electricity emissions factor
(`elec_ef_default_gj`; BC uses the same 3.06 kg CO2e/GJ as the BC Building
Code, every other province/territory uses Canada's National Inventory
Report/ECCC grid-intensity figures) to the home's raw electricity energy, with
no baseline subtraction and no dependence on building type or number of
dwelling units — a plain energy-to-GHG conversion. `calculated_ghgi` is this
same GHGs figure divided by `effective_floor_area` (see "Heated floor area"
above). Named `calculated_ghgi` rather than `ghgi` so it never collides with
NRCan's own raw `GHGI` column from the open data (SQLite matches column
names case-insensitively).

**Custom emissions factors** — each home's per-fuel energy use (electricity,
natural gas, propane, oil, each already converted to GJ) is stored as its own
column specifically so a different emissions factor can be substituted at
query time without re-deriving anything from raw fuel-consumption fields. The
dashboard's "Emissions factors" control (Emissions tab) lets a user override
any of the four default factors; GHGs and GHG intensity are then recomputed
server-side, in SQL, from the stored per-fuel energy columns — never
client-side — so the figures stay correct however the data is sliced or
exported.

**Emissions Level achieved (`el_achieved`)** — EL-1 through EL-4, taken as the
*better* of two separate tests: total `ghgs_stepcode` against a flat threshold
table, and GHGs-per-floor-area against a second threshold table. This is a
BC Step Code compliance metric, so it always uses `ghgs_stepcode` (BC's fixed
emission factors), never `ghgs_nrcan` or a custom emissions factor override.

## Outlier filtering

Beyond `effective_floor_area` (above), a small set of per-home dashboard
averages goes through two layers of **permanent** outlier filtering in
`add_stepcode_columns.py`'s `clear_outliers()`, run once per rebuild after
every other column has its final value, plus an optional **live** third
layer the viewer controls from the dashboard itself. Every layer **nulls or
excludes the offending value** rather than dropping the whole row — exactly
like the `calculated_tedi == 0` and `NLA == 0` sentinel cleanups elsewhere in
this file — so it disappears from that metric's own average/min/max without
affecting the home's other, unrelated metrics, and without changing what `n`
("homes matching the filters") means on any chart.

1. **Hard physical-impossibility rules** — a value no real home can have,
   checked every rebuild regardless of how common it is, and nulled in
   place: design heat loss (`EGHDESHTLOSS`) and design cooling load
   (`ERSDesCoolLoss`) can never be negative, and neither can
   `calculated_meui` (energy consumption over a positive floor area).
2. **Hard sanity bounds** for the two %-improvement metrics specifically —
   `calculated_meui_pct_improvement` outside **-300% to +100%**,
   `calculated_tedi_pct_imp` (stored as a 0–1 fraction) outside **-3.0 to
   1.0** — also nulled in place every rebuild. These two use a fixed range
   instead of Tukey's rule (next) because their distributions are heavily
   skewed — the large majority of `calculated_tedi_pct_imp` values are
   negative — which a symmetric IQR fence isn't designed for and would flag
   high-performing homes as "outliers" simply for being positive.
3. **Live Tukey's-rule (IQR) filter** — the "Outlier filter" dropdown in the
   dashboard's own filter bar (Off / Light / Aggressive). Unlike the two
   layers above, this one runs **per request, in `query.mts`**, not once at
   rebuild time, and is computed over **whatever the viewer's current
   filters already narrow the data to** (province, eval type, building type,
   year range, etc.) — not the whole country — so a narrowly filtered view's
   own spread sets its own fence, not a nationwide one. It applies only to
   `calculated_meui`, `calculated_tedi`, `calculated_ghgi`, `ghg_kg`,
   `rounded_ach`, `calculated_nlr`, `NLA`, `EGHDESHTLOSS`, `ERSDesCoolLoss`,
   the per-floor-area design heat loss/cooling load metrics, and the custom-
   emissions-factor GHG metrics — the same kind of plain per-home average the
   old permanent nationwide Tukey fence (removed in favour of this) used to
   cover, minus the two %-improvement metrics (still only hard-bounded,
   above) and `HEATEDFLOORAREA`/`FLOORAREA` (already handled by
   `effective_floor_area`'s own ratio rule). "Light" fences at **Q1 −
   3×IQR to Q3 + 3×IQR** (the conventional "far out"/probable-data-error
   threshold); "Aggressive" tightens to the textbook "mild outlier" **Q1 −
   1.5×IQR to Q3 + 1.5×IQR**, which trims more of the real-world tail (very
   efficient or very old/leaky homes), not just likely errors — a
   deliberate, viewer-chosen trade-off between seeing the data's full
   complexity and a cleaner view, not a correctness fix. "Off" (the default)
   shows every home the two permanent layers above didn't already remove.

## Climate zone & HDD matching

Every home needs a climate zone (used by the MEUI/TEDI step lookups above),
derived from Heating Degree Days (HDD) at its weather station:

| HDD | Climate zone |
|---|---|
| < 3000 | 4 |
| < 4000 | 5 |
| < 5000 | 6 |
| < 6000 | 7A |
| < 7000 | 7B |
| ≥ 7000 | 8 |

HDD is looked up by matching the home's `WEATHERLOC` field against, in order:
a BC-specific weather-station table, the national CSA F280 weather-location
table, and — for the roughly 15% of homes nationwide that didn't match
either — NRCan's own authoritative HOT2000 Climate Map station list (403
stations, pulled from NRCan's public ArcGIS service). A handful of remaining
mismatches are hand-resolved station-name aliases (e.g. encoding-corrupted
station names, or a station listed under a different name than its CSA F280
entry) — see `NAME_OVERRIDES` in `add_stepcode_columns.py`. As of the most
recent rebuild, only 1 weather location (3 homes nationwide) remains
unmatched.

## Known limitations not yet built

A few metrics the BC-only dashboard showed are **not yet available** in the
national dashboard, because the underlying column either doesn't exist in
`national.db` yet or isn't exposed through the query API yet:

- "Limiting parameter" (which of airtightness/MEUI/TEDI is holding a home
  back) — this needs per-home computation across three columns at once, which
  the current aggregate query API can't do in a single call; it would need a
  dedicated backend column or endpoint.

## Data quality notes (from NRCan, not this project)

- FSAs with fewer than 10 homes are excluded from the open dataset entirely,
  to prevent re-identification. This dashboard never attempts to work around
  that suppression.
- The underlying evaluations are voluntary program participation, collected
  under standardized test conditions — not necessarily representative of the
  full Canadian housing stock, and subject to the usual manual-data-entry
  error rate NRCan itself notes on the dataset's own page.
