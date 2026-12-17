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

**Calculated NLR (`calculated_nlr`)** — Normalized Leakage Rate, computed from
ACH50, house volume and the leakage-area-to-NLA ratio.

**Airtightness step achieved (`airtightness_step`)** — the *best* of the
ACH50-based step, the NLR-based step (Step 5 ≤ 0.35, 4 ≤ 0.53, 3 ≤ 0.89) and
the NLA-based step (Step 5 ≤ 0.48, 4 ≤ 0.72, 3 ≤ 1.2) — whichever of the three
measurements gives the home credit for the highest step.

## TEDI (Thermal Energy Demand Intensity)

**Calculated TEDI (`calculated_tedi`)** — auxiliary (space-conditioning) energy
converted to kWh/m²/yr, divided by heated floor area (or floor area if heated
floor area isn't available).

**TEDI % improvement (`calculated_tedi_pct_imp`)** — the home's total design heat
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
(`ERSGHG`, reported in tonnes), converted to kilograms. This is the figure
shown on the Emissions tab and used for province comparisons/the map.

Two separate from-fuel recalculations of annual GHG emissions exist, built
from the same four energy inputs
(`EGHFCONELEC`/`EGHFCONNGAS`/`EGHFCONPROP`/`EGHFCONOIL`) but for different
purposes — **don't confuse them**:

**BC Step Code GHGs (`ghgs_stepcode`)** — the BC Energy Step Code's own
Emissions-Level (EL) methodology, used *only* to determine `el_achieved`
below. Building type and number of dwelling units matter here on purpose: a
deemed electricity *baseline* (25.623 GJ for a single house, 15.347 GJ ×
dwelling units for a multi-unit building) is subtracted before converting to
GHGs, since EL is a per-unit compliance test. This figure is BC-Step-Code-
specific by definition (only ever meaningful for BC homes, or for comparing
an outside-BC home against BC's own compliance thresholds) — kept exactly as
verified against the curated BC workbook, byte-for-byte, and untouched by
anything below. All four emissions factors here are fixed at the BC Building
Code's own values (next section) always, with no override option.

**NRCan GHGs (`ghgs_nrcan`)** and **GHG intensity (`calculated_ghgi`)** — a plain
recalculation with **no baseline subtraction and no building-type/dwelling-
unit dependency at all** — just each fuel's energy content converted straight
to GHGs. This (not `ghgs_stepcode`) is what the national dashboard's own
Emissions-tab charts and its emissions-factors override panel are built on:
a general building-type-agnostic GHG figure shouldn't change because a home
happens to be a duplex instead of a single house. `calculated_ghgi` is `ghgs_nrcan`
divided by heated floor area (`HEATEDFLOORAREA`), falling back to total floor
area (`FLOORAREA`) for older evaluations that don't record one; null if
either `ghgs_nrcan` or the area is unavailable.

**Emissions Level achieved (`el_achieved`)** — EL-1 through EL-4, taken as the
*better* of two separate tests: total `ghgs_stepcode` against a flat threshold
table, and `ghgs_stepcode`-per-floor-area against a second threshold table.

### How the emissions factors work, and the custom emissions factors option

Both GHGs figures convert each fuel's annual consumption in two steps:

1. **Convert to energy, in GJ** — a fixed physical conversion specific to
   that fuel's energy content (e.g. 1 kWh = 0.0036 GJ; natural gas ≈
   26.837 m³/GJ; propane ≈ 39.1 L/GJ; heating oil ≈ 26.178 L/GJ). Never
   user-adjustable — these are energy-content constants, not a policy choice.
2. **Multiply by an emissions factor**, in kg CO2e per GJ:
   - **Combustion fuels (gas/propane/oil)**: a single flat value nationwide
     — **50 / 59.87 / 72.13 kg CO2e/GJ**, matching the BC Building Code —
     since combustion chemistry doesn't depend on location.
   - **Electricity**: varies by province for `ghgs_nrcan`/`calculated_ghgi` — grid
     carbon intensity differs enormously by province (hydro-heavy grids
     like BC/QC/MB/NL are near-zero; coal/gas-heavy grids like AB/SK/NS are
     30-50× higher). Confirmed empirically against NRCan's own `ghg_kg`
     figure: a single flat factor nationwide understated GHGs by as much as
     6× for high-carbon-grid provinces; switching to a per-province factor
     brought every province within ~5-14% of NRCan's own reported figure.
     Priority per province: that province's **own building code value**
     where confirmed (currently just BC, **3.06 kg CO2e/GJ**), else
     **Environment and Climate Change Canada's published federal reference
     table** (Table 5.1, "Electricity consumption intensities... for 2023
     and 2024", [canada.ca](https://www.canada.ca/en/environment-climate-change/services/climate-change/pricing-pollution-how-it-will-work/output-based-pricing-system/federal-greenhouse-gas-offset-system/emission-factors-reference-values.html),
     itself NIR-derived) — see `PROV_ELEC_EF_GJ` in
     `add_stepcode_columns.py` for the full table and sourcing notes.
     `ghgs_stepcode` (BC-Step-Code-specific, see above) always uses BC's flat
     3.06 regardless of province, since it's a BC-only compliance figure.
   - Only one (2023-2024) vintage of the federal table is used, flat, for
     all years 2016-2026 — a known, second-order imprecision versus a true
     per-year series (planned future improvement).

`ghgs_nrcan = Σ (energy in GJ for that fuel) × (that fuel's emissions
factor)`, rounded to 1 decimal; `calculated_ghgi` divides that by area as above, rounded
to 3 decimals.

The dashboard's "Emissions factors" panel lets a user override any of the
four factors for a what-if scenario — entering a value applies that single
flat number to every home nationwide, overriding even electricity's
per-province default. Leaving a field blank uses that fuel's default (the
per-province one, for electricity). **All of this recomputation happens in
SQL, in the database query itself — not in the dashboard's own JavaScript —
for both the by-year/province/map charts (`mode=aggregate`) and individual
rows (`mode=rows`, via always-present `ghgs_effective`/`ghgi_effective`
columns)**, so a future "export matching the dashboard's current filters"
feature will automatically reflect whatever emissions factors are active,
with no separate client-side math to keep in sync. See `buildCustomGhgExpr`
in `netlify/functions/query.mts`.

**Not yet built:** per-year, per-location emissions factors (BC's government
publishes these) — for now, the per-province default is a single flat value
per fuel (not year-specific), and a user override is nationwide (not
per-province). The architecture (storing each fuel's energy in GJ, separate
from the emissions factor, plus a per-row `elec_ef_default_gj` default)
is what would let year/location granularity be added later without
recomputing anything else.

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
- Water heating fuel, by year — no water-heater-fuel-specific derived column
  exists in `national.db` yet (distinct from the furnace-fuel-based fields
  above).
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
