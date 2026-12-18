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
converted to kWh/m²/yr, divided by heated floor area (or floor area if heated
floor area isn't available).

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
by floor area.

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
same GHGs figure divided by heated floor area (falling back to floor area
where heated floor area isn't recorded). Named `calculated_ghgi` rather than
`ghgi` so it never collides with NRCan's own raw `GHGI` column from the open
data (SQLite matches column names case-insensitively).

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

- Design heat loss / heat gain (and per-floor-area versions) — the raw
  HOT2000 fields these need were never pulled into `national.db`.
- Water heating fuel/type, by year — `PDHWFUEL`/`PDHWTYPE`/`SDHWFUEL`/
  `SDHWTYPE` are retained as raw columns in `national.db` (see
  `build_national.py`), but there's no derived water-heater category/chart
  built on them yet, unlike the furnace-fuel-based fields above. The BC-only
  dashboard's Water heating tab (see its own `extract_data.py`) has a worked
  example of the fuel/tank-vs-tankless grouping this would use.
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
