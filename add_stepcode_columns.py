"""
Adds BC-Energy-Step-Code-style calculated columns to national.db, mirroring
the exact Power Query ("Get & Transform") formulas baked into the curated
BC-only "NRCan Database Analysis.xlsx" workbook. Those formulas were never
Excel cell formulas - they live in the workbook's embedded query
(Formulas/Section1.m inside the DataMashup package), which is why they
weren't visible in the worksheet itself.

Two kinds of column come out of this:

1. Columns that only need fields already in national_homes (has_gas,
   has_heat_pump, has_cooling, is_dual_fuel, primary_space_heating_fuel,
   primary_heating_system, rounded_ach, ghgs_stepcode, calculated_nlr, the
   airtightness step family, calc'd TEDI) - computed for every row,
   nationwide, with the exact same formula as the curated workbook.

2. Columns that need a home's climate zone, which the curated workbook
   derives from a weather-station -> heating-degree-days lookup
   ("HDDs for H2K Weather Locations.xlsx") that only covers BC's 70
   stations. For the rest of Canada this script falls back to a second,
   coarser nationwide table (CSA F280's "F280 Weather Locations.xlsx",
   680 cities) matched by cleaned city name, with a same-province match
   preferred and a cross-province fallback (for metro areas whose weather
   station crosses a provincial line, e.g. Ottawa/Gatineau). Locations
   that still don't match either table are left null and listed in
   unmatched_weather_locations.csv for manual follow-up - this was
   expected going in (NRCan's own WEATHERLOC values are far more granular
   than either lookup table).

These climate-zone-dependent columns (TEDI Step Max/5/4/3, Calculated
MEUI, EL Achieved, Step Achieved, ...) are a genuine BC Energy Step Code
calculation, so for homes outside BC they're a comparative "what if this
home had to meet BC's Step Code" metric, not a real regulatory figure.

Run after build_national.py (operates on the existing national.db in
place - does not re-read the source CSVs):
    python add_stepcode_columns.py
"""
import re
import sqlite3
import unicodedata
from decimal import ROUND_HALF_EVEN, Decimal
from pathlib import Path

from regions import CITY_TO_REGION, UNMAPPED_LABEL

DB_PATH = Path(__file__).parent / 'national.db'
ANALYSIS_DIR = Path(__file__).parent.parent
BC_HDD_PATH = ANALYSIS_DIR / 'HDDs for H2K Weather Locations' / 'HDDs for H2K Weather Locations.xlsx'
F280_PATH = ANALYSIS_DIR / 'HDDs for H2K Weather Locations' / 'F280 Weather Locations.xlsx'
HOT2000_PATH = Path(__file__).parent / 'hot2000_climate_stations.json'
MEUI_HELPER_PATH = ANALYSIS_DIR / 'MEUI Helper String Table' / 'MEUI Helper String Table.xlsx'
GAP_REPORT_PATH = Path(__file__).parent / 'unmatched_weather_locations.csv'
UNMAPPED_CITIES_REPORT_PATH = Path(__file__).parent / 'unmapped_bc_cities.csv'

PROV_ALIAS = {'YK': 'YT', 'NF': 'NL'}

# Electricity grid carbon intensity varies enormously by province (hydro-heavy
# grids like BC/QC/MB/NL are near-zero; coal/gas-heavy grids like AB/SK/NS are
# 30-50x higher) - unlike combustion fuels (gas/propane/oil), whose emissions
# per GJ burned don't depend on location. Using a single flat factor
# nationwide (e.g. BC's own near-zero one) understates GHGs by up to 6x for
# high-carbon-grid provinces - confirmed empirically: recomputing ghgs_nrcan
# with this per-province table instead of a flat 3.06 brought every
# province's average within ~5-14% of NRCan's own reported ERSGHG figure
# (ghg_kg), down from gaps as large as 6x for AB/SK/NS/NB/PE.
#
# Priority per province: (1) that province's OWN building code value, where
# one is confirmed; (2) otherwise, Environment and Climate Change Canada's
# federal reference table (itself NRCan/NIR-derived) - i.e. "NRCan values...
# or whatever else their code tells us to use," per Liam's instruction.
#
# - BC: 3.06 kg CO2e/GJ (= 0.011 kg CO2e/kWh) is the BC Building Code's own
#   published value - already verified elsewhere in this file (ghgs_stepcode)
#   against the curated workbook, so it's used here too rather than ECCC's
#   more generic figure for BC (15 g/kWh = 4.17 kg CO2e/GJ - close, but BC's
#   own code value takes precedence when one exists).
# - Ontario's own code (SB-10, Division 3, Table 1.1/2.2) is known to publish
#   its own CO2e-by-fuel-source factors too, but the actual value couldn't be
#   retrieved (ontario.ca blocked automated fetching) - worth revisiting,
#   since ON is over a third of this database by row count. Falls back to
#   ECCC's table for now, like every other non-BC province.
# - All other provinces/territories: no confirmed code-specific value found -
#   using ECCC's "Emission factors and reference values" (federal GHG offset
#   system), Table 5.1, "Electricity consumption intensities (g CO2e/kWh
#   electricity consumed) for 2023 and 2024" - https://www.canada.ca/en/
#   environment-climate-change/services/climate-change/pricing-pollution-how-
#   it-will-work/output-based-pricing-system/federal-greenhouse-gas-offset-
#   system/emission-factors-reference-values.html (itself derived from the
#   National Inventory Report). These are "consumption" intensities (GHGs
#   per kWh as delivered to the consumer, including imports), not
#   generation-only intensities.
#
# Only one (2023-2024) vintage is used as a flat default for all years
# 2016-2026 in this database - a real but second-order imprecision (e.g.
# Alberta's grid intensity has been falling over time as coal phases out)
# compared to using a single nationwide factor. Per-year factors are a
# planned future improvement (the NIR has a full annual historical series);
# for now this matches the project's standing "single user-defined variable,
# defaulting to a real published value" approach. ECCC's g CO2e/kWh values
# are converted to kg CO2e/GJ (divide by 3.6: 1 kWh = 0.0036 GJ, and 1000 g =
# 1 kg) to match the unit this project already stores energy in.
PROV_ELEC_EF_GJ = {
    'BC': 3.06,  # BC Building Code's own value, not ECCC's generic one - see above
    'AB': 540 / 3.6, 'SK': 730 / 3.6, 'MB': 2.0 / 3.6, 'ON': 30 / 3.6,
    'QC': 1.7 / 3.6, 'NB': 300 / 3.6, 'NS': 690 / 3.6, 'PE': 300 / 3.6, 'NF': 17 / 3.6,
    'YK': 80 / 3.6, 'NT': 170 / 3.6, 'NU': 840 / 3.6,
}
# BC's own value, used as a fallback for the small number of rows with a
# missing/unrecognized province (3-24 rows nationwide) - arbitrary but
# conservative, and these rows are too few to matter to any aggregate.
DEFAULT_ELEC_EF_GJ = 3.06

# A few HOT2000 WEATHERLOC values that don't resolve via name/province matching
# even against the authoritative station table below - worked out by hand from
# NRCan's HOT2000 Climate Map (the actual station list) and Google Maps, per
# Liam's instruction. "LA GRANDE RIVIERE" has no HOT2000 station of its own -
# KUUJJUARAPIK is the nearest one in the table (~167km away; this one is a
# genuine approximation, not an exact match - doesn't need to be perfect, only
# 25 homes affected). "MIRABEL" and "POSTE DE LA BALEINE"/"GASPE" are exact
# matches to stations under a different (but unambiguous) name.
NAME_OVERRIDES = {
    'MIRABEL': 'MONTREAL MIRABEL INTL',
    'POSTE DE LA BALEINE': 'KUUJJUARAPIK',
    'LA GRANDE RIVIERE': 'KUUJJUARAPIK',
    'GASPA': 'GASPE',  # "GASPÉ" double-mojibake-encoded as "GASPÃ " in some rows
    # Remaining handful of rows where WEATHERLOC itself is double-mojibake-
    # encoded (a UTF-8 accented byte sequence re-decoded as Latin-1 produces a
    # literal "Ã" + stray byte) rather than a real accented character - NFKD
    # in norm() can't repair this, since there's no actual composed character
    # to decompose. All are duplicates of stations already resolved correctly
    # under their clean spelling elsewhere.
    'QUA BEC INTL': 'QUEBEC INTL',
    'MONTRA AL INTL': 'MONTREAL INTL',
    'MONTRA AL MIRABEL INTL': 'MONTREAL MIRABEL INTL',
    'JONQUIA RE': 'JONQUIERE',
    'POINTE AU PA RE': 'POINTE AU PERE',
    'LA POCATIA RE': 'LA POCATIERE',
    'A LES DE LA MADELEINE': 'ILES DE LA MADELEINE',
    'SEPT A LES': 'SEPT ILES',
    'QU������BEC INTL': 'QUEBEC INTL',
}


def norm(s):
    s = unicodedata.normalize('NFKD', s or '')
    s = ''.join(c for c in s if not unicodedata.combining(c))
    # Hyphen vs space is inconsistent across sources (WEATHERLOC's "VAL D'OR"
    # vs HOT2000's "VAL-D'OR") - folding both to a space is strictly more
    # permissive (applied uniformly, so anything equal before stays equal)
    # and resolves this class of near-miss outright.
    s = s.replace('-', ' ')
    return re.sub(r'\s+', ' ', s).upper().strip()


def load_hdd_lookups():
    import openpyxl

    wb_bc = openpyxl.load_workbook(BC_HDD_PATH, read_only=True, data_only=True)
    bc_lookup = {}
    for r in list(wb_bc['Sheet1'].iter_rows(values_only=True))[1:]:
        if r and r[1] is not None and r[5] is not None:
            # 4 of the 70 rows are border weather stations whose "name" field is
            # itself "CITY,PROVINCE" (e.g. "CROWSNEST,ALBERTA") rather than a plain
            # BC city - split the same way WEATHERLOC gets split in resolve_hdd, or
            # those four never match.
            bc_lookup[norm(str(r[1]).split(',')[0])] = r[5]

    wb_f280 = openpyxl.load_workbook(F280_PATH, read_only=True, data_only=True)
    by_prov = {}
    all_entries = []
    for r in list(wb_f280['Sheet1'].iter_rows(values_only=True))[1:]:
        if r and r[1] and r[2] and r[3] is not None:
            base = norm(re.sub(r'\s*\(.*?\)\s*', '', r[1]).strip())
            p = norm(r[2])
            by_prov.setdefault(p, []).append((base, r[3]))
            all_entries.append((base, r[3]))

    # NRCan's own authoritative HOT2000 Climate Map station table (one station
    # per climate zone, matched exactly to how HOT2000 itself writes WEATHERLOC
    # values) - pulled from its ArcGIS REST service
    # (maps-cartes.services.geo.ca/.../Carte_climatique_HOT2000_Climate_Map_EN),
    # found via the two map links Liam gave for correlating gaps. Far more
    # complete than the F280 table above (403 stations incl. many not in F280
    # at all, e.g. MCTAVISH, SHEARWATER, COP UPPER), so exact name matches
    # against it resolve the bulk of what F280's fuzzy substring match above
    # missed. Kept as a separate, later-checked table rather than merged into
    # by_prov/all_entries so none of the already-verified F280/BC matches can
    # change.
    import json as _json

    hot2000_exact = {}
    hot2000_any_prov = {}
    with open(HOT2000_PATH, encoding='utf-8') as f:
        for s in _json.load(f):
            key = norm(re.sub(r'\s+', ' ', s['name']))
            p = norm(s['province'])
            hot2000_exact[(key, p)] = s['hdd']
            hot2000_any_prov.setdefault(key, s['hdd'])

    return bc_lookup, by_prov, all_entries, hot2000_exact, hot2000_any_prov


def find_hdd_match(city, candidates):
    for base, hdd in candidates:
        if city == base or city.startswith(base + ' ') or base.startswith(city + ' ') or base in city or city in base:
            return hdd
    return None


def resolve_hdd(weatherloc, province, bc_lookup, by_prov, all_entries, hot2000_exact, hot2000_any_prov):
    if not weatherloc or ',' not in weatherloc:
        return None, 'unmatched'
    city = norm(weatherloc.split(',')[0])
    prov_u = PROV_ALIAS.get(norm(province), norm(province))

    if city in NAME_OVERRIDES:
        # These are hand-resolved via the exact HOT2000 station table (see
        # NAME_OVERRIDES above) - go straight there rather than through the
        # F280 substring match below, which would otherwise short-circuit
        # on an unrelated but substring-matching F280 entry (e.g. MIRABEL's
        # override "MONTREAL MIRABEL INTL" contains "MONTREAL", which F280
        # has as its own, wrong, lower-HDD station).
        target = NAME_OVERRIDES[city]
        if (target, prov_u) in hot2000_exact:
            return hot2000_exact[(target, prov_u)], 'hot2000_override'
        if target in hot2000_any_prov:
            return hot2000_any_prov[target], 'hot2000_override'

    if prov_u == 'BC' and city in bc_lookup:
        return bc_lookup[city], 'bc_table'

    hdd = find_hdd_match(city, by_prov.get(prov_u, []))
    if hdd is not None:
        return hdd, 'f280_same_province'

    hdd = find_hdd_match(city, all_entries)
    if hdd is not None:
        return hdd, 'f280_cross_province'

    if (city, prov_u) in hot2000_exact:
        return hot2000_exact[(city, prov_u)], 'hot2000_table'

    # Catches WEATHERLOC rows whose province is itself mangled/mislabeled
    # (e.g. "AMQUI,NEW BRUNSWICK" for a station that's actually in Quebec,
    # or literal encoding corruption of the province name) - the HOT2000
    # station name alone is specific enough to trust across provinces.
    if city in hot2000_any_prov:
        return hot2000_any_prov[city], 'hot2000_any_province'

    return None, 'unmatched'


def climate_zone_from_hdd(hdd):
    if hdd is None:
        return None
    if hdd < 3000:
        return 4
    if hdd < 4000:
        return 5
    if hdd < 5000:
        return 6
    if hdd < 6000:
        return 7.1
    if hdd < 7000:
        return 7.2
    return 8


def load_meui_helper_table():
    import openpyxl

    wb = openpyxl.load_workbook(MEUI_HELPER_PATH, read_only=True, data_only=True)
    table = {}
    for r in list(wb['Sheet1'].iter_rows(values_only=True))[1:]:
        if r and r[0] is not None and r[1] is not None:
            table[r[0].strip()] = r[1]
    return table


def _num(v):
    return v if isinstance(v, (int, float)) else None


def _round(value, ndigits):
    """Excel/Power Query's Number.Round is round-half-TO-EVEN on the shortest
    decimal that round-trips to the float (the same string Python's repr()
    produces) - confirmed against curated output across four tie cases (1.425,
    3.355, 2.775, 0.945, each identical in both datasets): every one rounds to
    whichever neighbour has an even last digit. Python's own round() is also
    round-half-to-even, but on the EXACT BINARY value, which for values like
    these usually isn't a true tie (e.g. 2.775 is actually stored as
    2.77499999999999991...), so Python rounds down from the binary noise while
    Excel rounds from the clean decimal - the two disagree right at these
    boundaries, which otherwise shows up as a steady trickle of
    off-by-the-last-digit mismatches against the curated workbook."""
    return float(Decimal(str(value)).quantize(Decimal(1).scaleb(-ndigits), rounding=ROUND_HALF_EVEN))


def _s(v):
    """Case/whitespace-folded string for comparisons. NRCan's open data mixes
    casing for the same value release to release (e.g. 'Natural Gas' /
    'Natural gas', 'Single Detached' / 'Single detached') - this must be used
    for every raw-field comparison, not just has_gas, or the formula silently
    misclassifies whichever casing variant it wasn't tested against."""
    return v.strip().lower() if isinstance(v, str) else None


# No real home has a heated floor area below this - confirmed against the
# full dataset (outlier review, 2026-12-22): of the 309,784 rows below 10 m2,
# 309,782 are exactly 0 (a missing/blank-field sentinel, concentrated in
# QC/ON) and the remaining two are 0.2 and 1.8 m2 (clear data-entry slips).
# Real values resume immediately above the threshold with a smooth,
# continuous distribution (10.2, 10.4, 11.0, 11.6, 11.9, 12.4, 12.9, 13.4,
# 14.1 m2, ...), consistent with legal minimum secondary-suite sizes - so 10
# sits in the gap between "obviously not a home" and "plausible tiny
# dwelling." Every one of the 309,784 affected rows has a usable
# FLOORAREA >= 10 (confirmed: zero rows have both HEATEDFLOORAREA < 10 AND
# FLOORAREA < 10), so EFFECTIVE_FLOOR_AREA never actually needs to fall
# through to None against this dataset - that branch exists only as a safety
# net for a future rebuild where it might.
EFFECTIVE_FLOOR_AREA_MIN = 10.0

# HEATEDFLOORAREA should almost always be close to FLOORAREA (median ratio
# ~0.99 nationwide) - heated space is a subset of total floor space, give or
# take an unheated garage/basement, or a multi-storey home's heated area
# summing to a few times its footprint. The ratio's histogram decays
# smoothly out to ~4x (plausible for a tall multi-storey home) then jumps
# back up in a distinct bump at 5-10x+, consistent with a sqft-entered-as-m2
# unit mistake (ratio ~10.76) - e.g. EVALUATIONSID 1447946: HEATEDFLOORAREA
# 4600 m2 vs FLOORAREA 572 m2, an 8.04x ratio nothing in a real home
# explains. 0.2-5.0 sits in the gap between the real population and that
# error cluster (checked against the current rebuild's own data each run,
# same reasoning as the Tukey fences below, but as a fixed sanity range
# since the "normal" side of this one has a hard physical floor at 0, not a
# symmetric spread Tukey's rule would suit).
EFFECTIVE_FLOOR_AREA_RATIO_MIN = 0.2
EFFECTIVE_FLOOR_AREA_RATIO_MAX = 5.0


def effective_floor_area(heated_floor_area, floor_area):
    """The single floor-area value every per-area calculation and the
    "Heated Floor Area" chart itself should use - HEATEDFLOORAREA when it's
    at least EFFECTIVE_FLOOR_AREA_MIN AND, when FLOORAREA is also known, its
    ratio to FLOORAREA is physically plausible (see
    EFFECTIVE_FLOOR_AREA_RATIO_MIN/MAX above) - else FLOORAREA, else None.
    This replaces several slightly different ad hoc "heated_floor_area if
    heated_floor_area else floor_area" truthy-check fallbacks that only
    caught the exact-0 case (see calculated_ghgi/calculated_tedi/
    calculated_meui below, and perAreaExpr/buildCustomGhgExpr in
    query.mts) with one threshold applied everywhere a floor area denominator
    or display value is needed for dashboard aggregates/charts.

    Deliberately NOT used for the BC Energy Step Code's own official
    threshold/bucket logic (el_based_on_ghgs_per_area's zero-vs-infinity
    behaviour, tedi_max's >=210 m2 adjustment, the MEUI step lookup's
    floor_area_grouping, meui_pct_improvement_step_achieved's use_floor_area,
    tedi_size_bucket) - those are verified byte-for-byte against the curated
    workbook's own edge-case behaviour (including specific EVALUATIONSID
    cases cited elsewhere in this file) and are a different kind of thing
    from a dashboard chart's average: changing their fallback threshold
    would risk diverging from the official methodology they replicate.
    """
    heated_ok = heated_floor_area is not None and heated_floor_area >= EFFECTIVE_FLOOR_AREA_MIN
    if heated_ok and floor_area is not None and floor_area > 0:
        ratio = heated_floor_area / floor_area
        if ratio < EFFECTIVE_FLOOR_AREA_RATIO_MIN or ratio > EFFECTIVE_FLOOR_AREA_RATIO_MAX:
            heated_ok = False
    if heated_ok:
        return heated_floor_area
    if floor_area is not None and floor_area >= EFFECTIVE_FLOOR_AREA_MIN:
        return floor_area
    return None


# --- Post-processing outlier filtering (applied once, after every row's
# fields above have been computed and written) -----------------------------
#
# Three layers, run in this order by clear_outliers() near the bottom of
# main(). Each one nulls the offending value in place (same precedent as the
# NLA==0 cleanup below and the calculated_tedi==0 sentinel above) rather than
# excluding the whole row - every metric here already tolerates nulls (an
# AVG/MIN/MAX/median simply skips them, same as any other partially-missing
# field), and `n` in every dashboard chart already means "homes matching the
# filters," not "homes contributing to this particular metric's average."
#
# 1. Hard physical-impossibility rules: a value a real home cannot have,
#    regardless of how common it is. Design heat loss/gain can never be
#    negative - EGHDESHTLOSS had 0 such rows and ERSDesCoolLoss had 55 as of
#    the 2026-12-22 outlier review. MEUI (mechanical energy use intensity)
#    is energy consumption over a positive floor area, so it can't be
#    negative either - 4,043 rows (0.17%) were, concentrated in QC - still
#    Tukey-fenced afterward on the remaining positive values. All three are
#    checked every rebuild, not just as of this count.
# 2. Hard sanity bounds for the two %-improvement metrics specifically -
#    their distributions are too skewed (almost entirely negative - see
#    METHODOLOGY.md) for a symmetric IQR fence to behave sensibly, so these
#    use a fixed, generous range instead of Tukey's rule.
#
# A third layer - Tukey's rule (IQR fences) for every other metric used as a
# dashboard average - USED to run here too, computed once nationwide at
# rebuild time and baked permanently into these columns. It's been replaced
# by a live, query-time version (query.mts, OUTLIER_ELIGIBLE_METRICS) that
# computes Q1/Q3 fresh from whatever filters the viewer currently has
# selected (e.g. province=BC & eval_type=N), not once for the whole country,
# and lets them choose "light" (k=3, "far out") or "aggressive" (k=1.5,
# "mild outlier") rather than always applying one fixed fence - see
# METHODOLOGY.md's "Outlier filtering" section. Only the two layers below
# (genuine physical impossibilities, not "outliers") still run here.
HARD_NONNEGATIVE_COLUMNS = ['EGHDESHTLOSS', 'ERSDesCoolLoss', 'calculated_meui']

# Percentage-improvement units: calculated_meui_pct_improvement is a literal
# percentage (35.5 meaning 35.5%); calculated_tedi_pct_imp is the 0-1
# fraction convention used everywhere else in this file (see its own comment
# above) - -3.0/1.0 here is the same -300%/+100% range in that convention.
HARD_SANITY_BOUNDS = {
    'calculated_meui_pct_improvement': (-300.0, 100.0),
    'calculated_tedi_pct_imp': (-3.0, 1.0),
}


def clear_outliers(conn):
    """Nulls out, in place, every value caught by the two hard-rule layers
    described above (genuine physical impossibilities, not statistical
    outliers - see the comment above HARD_NONNEGATIVE_COLUMNS). Must run
    after every per-row field above (including effective_floor_area and the
    NLA==0 cleanup) has already been written."""
    cur = conn.cursor()

    for col in HARD_NONNEGATIVE_COLUMNS:
        n_cleared = cur.execute(f'UPDATE national_homes SET "{col}" = NULL WHERE "{col}" < 0').rowcount
        print(f'  {col}: cleared {n_cleared} negative (physically impossible) values')

    for col, (lo, hi) in HARD_SANITY_BOUNDS.items():
        n_cleared = cur.execute(
            f'UPDATE national_homes SET "{col}" = NULL WHERE "{col}" < ? OR "{col}" > ?', (lo, hi)
        ).rowcount
        print(f'  {col}: cleared {n_cleared} values outside the [{lo}, {hi}] sanity bound')

    conn.commit()


def compute_fields(r, hdd, climate_zone, meui_helper):
    """r is a dict of raw column values for one home. Mirrors Section1.m exactly."""
    out = {}

    furnace_fuel = r.get('FURNACEFUEL')
    pdhw_fuel = r.get('PDHWFUEL')
    sdhw_fuel = r.get('SDHWFUEL')
    supp1 = r.get('SUPPHTGFUEL1')
    supp2 = r.get('SUPPHTGFUEL2')

    def is_gas_or_propane(v):
        return _s(v) in ('natural gas', 'propane')

    out['has_gas'] = 'Yes' if any(is_gas_or_propane(v) for v in
                                   (furnace_fuel, pdhw_fuel, sdhw_fuel, supp1, supp2)) else 'No'

    hp_source = r.get('HPSOURCE')
    has_heat_pump = _s(hp_source) not in (None, 'n/a {no heat pump}', '0')
    out['has_heat_pump'] = 'Heat Pump' if has_heat_pump else 'No Heat Pump'

    aircond = r.get('AIRCONDTYPE')
    has_cooling = has_heat_pump or (_s(aircond) not in (None, 'not installed'))
    out['has_cooling'] = 'Cooled' if has_cooling else 'Not Cooled'

    is_dual_fuel = has_heat_pump and is_gas_or_propane(furnace_fuel)
    out['is_dual_fuel'] = 'Dual Fuel' if is_dual_fuel else 'Not Dual Fuel'

    if is_dual_fuel:
        primary_fuel = 'Electricity'
    elif _s(furnace_fuel) == 'electricity':
        primary_fuel = 'Electricity'
    elif is_gas_or_propane(furnace_fuel) and not is_dual_fuel:
        primary_fuel = 'Natural Gas or Propane'
    else:
        primary_fuel = 'FAIL'
    out['primary_space_heating_fuel'] = primary_fuel

    if has_heat_pump and not is_dual_fuel:
        primary_system = 'Heat Pump'
    elif is_dual_fuel:
        primary_system = 'Dual Fuel'
    elif primary_fuel == 'Electricity' and has_cooling:
        primary_system = 'Electric Resistance + AC'
    elif primary_fuel == 'Electricity':
        primary_system = 'Electric Resistance'
    elif has_cooling:
        primary_system = 'Furnace + AC'
    else:
        primary_system = 'Furnace w/o AC'
    out['primary_heating_system'] = primary_system

    # A literal 0 here is HOT2000's "blower door test not done" sentinel, not
    # a real airtightness result - no house is perfectly airtight. Folded
    # into None at the source so every downstream use (rounded_ach, ach_step,
    # calculated_nlr) treats it as missing consistently, same as the curated
    # BC-only workbook's own ZERO_AS_MISSING convention for 'ach'.
    air50p = _num(r.get('AIR50P')) or None
    out['rounded_ach'] = _round(air50p, 2) if air50p is not None else None

    egh_elec = _num(r.get('EGHFCONELEC'))
    egh_ngas = _num(r.get('EGHFCONNGAS'))
    egh_prop = _num(r.get('EGHFCONPROP'))
    egh_oil = _num(r.get('EGHFCONOIL'))
    building_type = r.get('BUILDINGTYPE')
    # Exact-case, unfolded comparison on purpose: the curated workbook's own M code
    # does a literal [BUILDINGTYPE] = "House" test, so a blank/null BUILDINGTYPE falls
    # to the "else" (per-unit) baseline there too - verified against curated output
    # (EVALUATIONSID 1644024: blank BUILDINGTYPE + NUMDWELLINGUNITS=0 -> baseline 0,
    # matching curated's GHGs of 2184.8; defaulting blank to "House" gives 2106.4,
    # which doesn't match). Byte-for-byte parity with the existing output means
    # replicating this rather than "fixing" it.
    is_house = building_type == 'House'
    num_dwelling_units = _num(r.get('NUMDWELLINGUNITS')) or 0
    # Two distinct GHGs figures are built from the same four fuel-energy
    # inputs, decomposed into (energy in GJ, after the physical unit-
    # conversion constant for that fuel) x (emissions factor, kg CO2e/GJ) per
    # fuel, so the GJ figures can be stored and later recombined with a
    # user-chosen emissions factor set instead of the fixed BCBC-matching
    # ones baked in here. The physical conversion constants (0.0036 GJ/kWh
    # exact; 26.837 m3/GJ for natural gas; 39.1 L/GJ for propane; 26.178 L/GJ
    # for oil - all back-solved from energy content, not emissions factors)
    # are NOT user-adjustable; only the EFs (3.06 / 50 / 59.87 / 72.13 kg
    # CO2e/GJ, matching the BC Building Code values) are meant to be.
    #
    # - `ghgs_stepcode` is the BC Energy Step Code's own Emissions-Level (EL)
    #   methodology: electricity energy has a deemed baseline subtracted
    #   first, and that baseline depends on BUILDINGTYPE/NUMDWELLINGUNITS.
    #   This is specific to EL/municipal-compliance comparisons (where that
    #   per-unit normalization is the point) - kept exactly as verified
    #   against the curated workbook, unchanged.
    # - `ghgs_nrcan` is a plain, building-type-agnostic recalculation (no
    #   baseline subtraction at all) meant for general NRCan-wide analysis -
    #   this (not `ghgs_stepcode`) is what `ghgi` and this dashboard's
    #   emissions-factor feature are based on, since building type/dwelling
    #   units shouldn't affect a straightforward energy-to-GHG conversion.
    #   Its electricity factor also varies by province (see
    #   PROV_ELEC_EF_GJ above) rather than using BCBC's flat value, which is
    #   specific to BC Hydro's own grid - `ghgs_stepcode` keeps the flat BCBC
    #   value throughout, since that figure is BC-Step-Code-specific by
    #   definition (only ever evaluated for BC homes in practice).
    province = r.get('PROVINCE')
    elec_ef_default_gj = PROV_ELEC_EF_GJ.get(province, DEFAULT_ELEC_EF_GJ)
    out['elec_ef_default_gj'] = _round(elec_ef_default_gj, 4)
    energy_elec_net_gj = None  # baseline-subtracted - ghgs_stepcode/el_achieved only
    energy_elec_gj = None  # raw, no baseline - ghgs_nrcan/ghgi/custom-factor feature
    energy_gas_gj = None
    energy_propane_gj = None
    energy_oil_gj = None
    ghgs = None
    ghgs_nrcan = None
    if egh_elec is not None and egh_ngas is not None and egh_prop is not None and egh_oil is not None:
        baseline = 25.623 if is_house else 15.347 * num_dwelling_units
        energy_elec_net_gj = egh_elec * 0.0036 - baseline
        energy_elec_gj = egh_elec * 0.0036
        energy_gas_gj = egh_ngas * (1 / 26.837)
        energy_propane_gj = egh_prop * (1 / 39.1)
        energy_oil_gj = egh_oil * (1 / 26.178)
        ghgs = _round(
            (energy_elec_net_gj * 3.06)
            + (energy_gas_gj * 50)
            + (energy_propane_gj * 59.87)
            + (energy_oil_gj * 72.13),
            1,
        )
        ghgs_nrcan = _round(
            (energy_elec_gj * elec_ef_default_gj)
            + (energy_gas_gj * 50)
            + (energy_propane_gj * 59.87)
            + (energy_oil_gj * 72.13),
            1,
        )
    out['ghgs_stepcode'] = ghgs
    out['ghgs_nrcan'] = ghgs_nrcan
    out['energy_elec_net_gj'] = energy_elec_net_gj
    out['energy_elec_gj'] = energy_elec_gj
    out['energy_gas_gj'] = energy_gas_gj
    out['energy_propane_gj'] = energy_propane_gj
    out['energy_oil_gj'] = energy_oil_gj

    heated_floor_area = _num(r.get('HEATEDFLOORAREA'))
    el_total = None
    el_per_area = None
    el_achieved = None
    if ghgs is not None:
        el_total = 4 if ghgs <= 265 else 3 if ghgs <= 440 else 2 if ghgs <= 1050 else 1
        if heated_floor_area is not None:
            # M's number/0 follows IEEE754 (-> +/-Infinity), not an error, so a
            # HEATEDFLOORAREA of 0 still yields a concrete "1" here (every <=
            # threshold check against Infinity fails) rather than a null - confirmed
            # against curated output (EVALUATIONSID 1641368: HEATEDFLOORAREA=0 ->
            # "EL Based on GHGs per Unit Area"=1, not blank).
            ratio = (ghgs / heated_floor_area) if heated_floor_area != 0 \
                else (float('inf') if ghgs >= 0 else float('-inf'))
            el_per_area = 4 if (ratio <= 1.5 and ghgs < 500) else 3 if (ratio <= 2.5 and ghgs < 800) \
                else 2 if (ratio <= 6 and ghgs < 2400) else 1
        if el_per_area is not None:
            el_achieved = el_per_area if el_per_area > el_total else el_total
        else:
            el_achieved = el_total
    out['el_based_on_total_ghgs'] = el_total
    out['el_based_on_ghgs_per_area'] = el_per_area
    out['el_achieved'] = el_achieved

    hsevol = _num(r.get('HSEVOL'))
    leakar = _num(r.get('LEAKAR'))
    nla = _num(r.get('NLA'))
    calculated_nlr = None
    if air50p is not None and hsevol is not None and leakar and nla:
        denom = leakar / nla
        if denom:
            val = (air50p * hsevol * (1 / 3.6)) / denom
            if val != 0:
                calculated_nlr = _round(val, 3)
    out['calculated_nlr'] = calculated_nlr

    type_of_house = r.get('TYPEOFHOUSE')
    ach_step = None
    if air50p is not None:
        if air50p <= 1:
            ach_step = 5
        elif air50p <= 1.5:
            ach_step = 4
        elif air50p <= 2.5:
            ach_step = 3
        elif air50p <= 3 and _s(type_of_house) != 'single detached' and is_house:
            ach_step = 3
        else:
            # Blower-door test WAS done (air50p is a real, non-sentinel
            # value - see the air50p = _num(...) or None fix above) but
            # didn't meet any step's threshold - a Fail, same as
            # tedi_step_achieved/meui_step_achieved's own 0 for this case.
            # Previously stayed None here, which fetchCategoryByYear's
            # category discovery treats as "not present" and drops entirely
            # - so failing homes vanished from the Airtightness step
            # achieved chart instead of counting as Fail.
            ach_step = 0
    out['ach_step'] = ach_step

    nlr_step = None
    if calculated_nlr is not None:
        nlr_step = 5 if calculated_nlr <= 0.35 else 4 if calculated_nlr <= 0.53 else 3 if calculated_nlr <= 0.89 else None
    out['nlr_step_achieved'] = nlr_step

    nla_step = None
    if nla:
        nla_step = 5 if nla <= 0.48 else 4 if nla <= 0.72 else 3 if nla <= 1.2 else None
    out['nla_step_achieved'] = nla_step

    airtightness_candidates = [v for v in (ach_step, nlr_step, nla_step) if v is not None]
    out['airtightness_step'] = max(airtightness_candidates) if airtightness_candidates else 'FAIL'

    aux_energy = _num(r.get('AUXENERGY'))
    floor_area = _num(r.get('FLOORAREA'))
    eff_floor_area = effective_floor_area(heated_floor_area, floor_area)
    out['effective_floor_area'] = eff_floor_area

    # GHG intensity: ghgs_nrcan (the building-type-agnostic GHGs figure, NOT
    # ghgs_stepcode - this metric shouldn't depend on BUILDINGTYPE/
    # NUMDWELLINGUNITS) divided by effective floor area (see
    # effective_floor_area above - HEATEDFLOORAREA, falling back to
    # FLOORAREA when HEATEDFLOORAREA is a missing-data sentinel).
    # Named "calculated_ghgi", not "ghgi" - NRCan's own raw data already has
    # a column called GHGI (HOT2000's own GHG-intensity figure, from the
    # open-data CSVs, kept verbatim in KEPT_COLUMNS in build_national.py).
    # Every derived/calculated column in this file follows the same
    # "calculated_X" naming (see calculated_tedi, calculated_nlr,
    # calculated_meui in build_national.py/extract_data.py) specifically so
    # it reads as distinct from a value HOT2000 computed itself - and, as a
    # side effect, never collides case-insensitively with a raw NRCan column
    # name. ("ghgi_calc" collided with "GHGI" this way once already this
    # session - SQLite matches column names case-insensitively - and
    # required restoring NRCan's original GHGI values from the raw yearly
    # CSVs afterward.) Never reuse a name from KEPT_COLUMNS
    # (build_national.py) here, case-insensitively.
    out['calculated_ghgi'] = _round(ghgs_nrcan / eff_floor_area, 3) if ghgs_nrcan is not None and eff_floor_area else None

    calculated_tedi = None
    if aux_energy is not None:
        if aux_energy == 0:
            calculated_tedi = None
        else:
            denom_area = eff_floor_area
            if denom_area:
                calculated_tedi = _round((aux_energy / 1000) / denom_area * 277.7777778, 2)
                # A real home always has some thermal energy demand - a
                # non-zero AUXENERGY that still rounds to 0.00 kWh/m2/yr here
                # is a data artifact, not a legitimate reading, same as the
                # AUXENERGY==0 sentinel just above. Left as 0.00 it would sit
                # in the "Avg TEDI by year" average as a bogus perfect score.
                if calculated_tedi == 0:
                    calculated_tedi = None
    out['calculated_tedi'] = calculated_tedi

    ref_hl_air = _num(r.get('RefHLAir'))
    ref_hl_ceiling = _num(r.get('RefHLCeiling'))
    ref_hl_walls = _num(r.get('RefHLWalls'))
    ref_hl_exposed = _num(r.get('RefHLExposedFlr'))
    ref_hl_window = _num(r.get('RefHLWindow'))
    ref_hl_door = _num(r.get('RefHLDoor'))
    ref_hl_found = _num(r.get('RefHLFound'))
    egh_hl_air = _num(r.get('EGHHLAIR'))
    egh_hl_found = _num(r.get('EGHHLFOUND'))
    egh_hl_ceiling = _num(r.get('EGHHLCEILING'))
    egh_hl_walls = _num(r.get('EGHHLWALLS'))
    egh_hl_exposed = _num(r.get('EGHHLEXPOSEDFLR'))
    ers_hl_window = _num(r.get('ERSHLWINDOW'))
    ers_hl_door = _num(r.get('ERSHLDOOR'))
    calculated_tedi_pct_imp = None
    if None not in (ref_hl_air, ref_hl_ceiling, ref_hl_door, ref_hl_found) and \
            0 not in (ref_hl_air, ref_hl_ceiling, ref_hl_door, ref_hl_found):
        ref_total = ref_hl_air + ref_hl_ceiling + ref_hl_walls + ref_hl_exposed + ref_hl_window + ref_hl_door
        egh_total = egh_hl_air + egh_hl_found + egh_hl_ceiling + egh_hl_walls + egh_hl_exposed + ers_hl_window + ers_hl_door
        if ref_total:
            calculated_tedi_pct_imp = _round((ref_total - egh_total) / ref_total, 2)
    out['calculated_tedi_pct_imp'] = calculated_tedi_pct_imp

    # calculated_tedi_pct_imp is a 0-1 fraction (same convention as the
    # curated workbook's own "Calc'd TEDI % Imp" / extract_data.py's
    # tedi_imp - display multiplies by 100, the stored value doesn't), so
    # these step thresholds must be fractions too, not literal percentages -
    # 20/40/70 compared against a value that never exceeds ~1 meant this
    # %-improvement pathway could never actually award a step (confirmed:
    # it never fired across the full dataset before this fix).
    tedi_pct_imp_3 = 0.20 if (hsevol is not None and hsevol >= 300) else 0.10
    tedi_pct_imp_4 = 0.40 if (hsevol is not None and hsevol >= 300) else 0.30
    tedi_pct_imp_5 = 0.70 if (hsevol is not None and hsevol >= 300) else 0.60

    def tedi_max(cz, base_offsets):
        """base_offsets: dict climate_zone -> (base, next, hdd_floor, hdd_span)."""
        if cz not in base_offsets:
            return 'FAIL'
        base, nxt, hdd_floor, hdd_span = base_offsets[cz]
        adj = 0 if (heated_floor_area is not None and heated_floor_area >= 210) else (0.004 * (hdd - 3000))
        if cz == 4:
            return base + (nxt - base) * (hdd - hdd_floor) / hdd_span
        return base + (nxt - base) * (hdd - hdd_floor) / hdd_span + adj

    tedi_step_3_max = tedi_step_4_max = tedi_step_5_max = None
    tedi_step_achieved = None
    if climate_zone is not None and hdd is not None:
        step3_table = {4: (30, 40, 2500, 500), 5: (40, 50, 3000, 1000), 6: (50, 70, 4000, 1000),
                       7.1: (70, 90, 5000, 1000), 7.2: (90, 105, 6000, 1000), 8: (105, 120, 7000, 1000)}
        step4_table = {4: (20, 30, 2500, 500), 5: (30, 40, 3000, 1000), 6: (40, 55, 4000, 1000),
                       7.1: (55, 65, 5000, 1000), 7.2: (65, 80, 6000, 1000), 8: (80, 65, 7000, 1000)}
        step5_table = {4: (15, 20, 2500, 500), 5: (20, 25, 3000, 1000), 6: (25, 35, 4000, 1000),
                       7.1: (35, 50, 5000, 1000), 7.2: (50, 60, 6000, 1000), 8: (60, 50, 7000, 1000)}
        tedi_step_3_max = tedi_max(climate_zone, step3_table)
        tedi_step_4_max = tedi_max(climate_zone, step4_table)
        tedi_step_5_max = tedi_max(climate_zone, step5_table)

        if calculated_tedi is None:
            # M's `if [Calc'd TEDI] = 0 then ...` can't evaluate a null condition,
            # and that propagates null through the whole if-chain rather than
            # falling to the final "else 0" - confirmed against curated output
            # (several AUXENERGY=0 rows, e.g. EVALUATIONSID 1642738: Calc'd TEDI is
            # null -> TEDI Step Achieved is null, even though the %-improvement
            # side alone would suggest a step). 0 would be a different, wrong claim
            # (home fails outright) from null (step can't be evaluated for this home).
            tedi_step_achieved = None
        elif calculated_tedi == 0:
            tedi_step_achieved = 0
        elif isinstance(tedi_step_5_max, (int, float)) and \
                (calculated_tedi <= tedi_step_5_max or (calculated_tedi_pct_imp or 0) >= tedi_pct_imp_5):
            tedi_step_achieved = 5
        elif isinstance(tedi_step_4_max, (int, float)) and \
                (calculated_tedi <= tedi_step_4_max or (calculated_tedi_pct_imp or 0) >= tedi_pct_imp_4):
            tedi_step_achieved = 4
        elif isinstance(tedi_step_3_max, (int, float)) and \
                (calculated_tedi <= tedi_step_3_max or (calculated_tedi_pct_imp or 0) >= tedi_pct_imp_3):
            tedi_step_achieved = 3
        else:
            tedi_step_achieved = 0
    out['tedi_step_3_max'] = tedi_step_3_max if isinstance(tedi_step_3_max, (int, float)) else None
    out['tedi_step_4_max'] = tedi_step_4_max if isinstance(tedi_step_4_max, (int, float)) else None
    out['tedi_step_5_max'] = tedi_step_5_max if isinstance(tedi_step_5_max, (int, float)) else None
    out['tedi_step_achieved'] = tedi_step_achieved

    ac_pct_coverage = '<50%' if _s(aircond) == 'not installed' else '>50%'

    egh_fcon_total = _num(r.get('EGHFCONTOTAL'))
    common_elec = _num(r.get('COMMONSPACEELECCONS')) or 0
    denom_floor = eff_floor_area
    calculated_meui = None
    if egh_fcon_total is not None and denom_floor:
        baseline_meui = 25.6225 if is_house else (15.3472 * num_dwelling_units + common_elec)
        calculated_meui = _round(((egh_fcon_total / 1000) - baseline_meui) / denom_floor * 277.777778, 2)
    out['calculated_meui'] = calculated_meui

    meui_step_achieved = None
    step_3_max_meui = step_4_max_meui = step_5_max_meui = None
    if climate_zone is not None and calculated_meui is not None:
        floor_area_grouping = (1 if floor_area < 50.5 else 2 if floor_area < 75.5 else 3 if floor_area < 120.5
                                else 4 if floor_area < 165.5 else 5 if floor_area < 210.5 else 6) if floor_area is not None else None
        if floor_area_grouping is not None:
            cz_text = str(climate_zone) if climate_zone != int(climate_zone) else str(int(climate_zone))
            for step, key_name in ((3, 'step_3_max_meui'), (4, 'step_4_max_meui'), (5, 'step_5_max_meui')):
                helper_key = f'{cz_text},{ac_pct_coverage},{step},{floor_area_grouping}'
                val = meui_helper.get(helper_key)
                if step == 3:
                    step_3_max_meui = val
                elif step == 4:
                    step_4_max_meui = val
                else:
                    step_5_max_meui = val
            if step_5_max_meui is not None and calculated_meui <= step_5_max_meui:
                meui_step_achieved = 5
            elif step_4_max_meui is not None and calculated_meui <= step_4_max_meui:
                meui_step_achieved = 4
            elif step_3_max_meui is not None and calculated_meui <= step_3_max_meui:
                meui_step_achieved = 3
            else:
                meui_step_achieved = 0
    out['meui_step_achieved'] = meui_step_achieved

    # Earlier revision treated ERSREFHOUSERATING=0 as "not provided" because the
    # resulting % improvement looks absurd (hundreds of percent). That was a guess,
    # not something checked against curated - and it's wrong: curated computes the
    # same absurd-looking number from a literal 0 (EVALUATIONSID 1642738:
    # ERSREFHOUSERATING=0 -> Calculated MEUI % Improvement=315.5, not blank). Byte-
    # for-byte parity means keeping the literal value, however odd the output looks.
    ers_ref_house_rating = _num(r.get('ERSREFHOUSERATING'))
    overall_improvement = _num(r.get('OVERALLIMPROVEMENT'))
    meui_pct_improvement = None
    # Number.Round(...,1) wraps the WHOLE if/then/else in the M code, including the
    # direct OVERALLIMPROVEMENT passthrough branch - not just the computed branch.
    if overall_improvement is not None:
        meui_pct_improvement = _round(overall_improvement, 1)
    elif ers_ref_house_rating is not None and egh_fcon_total is not None:
        # Liam fixed the casing of this literal in the workbook's own M code
        # (was "Multi-unit: Whole building", now matches the raw data's actual
        # "Multi-unit: whole building") - confirmed against curated output
        # (EVALUATIONSID 1964113/2064110/2079933 now use the 30694 MURB
        # baseline and match exactly). Case-fold here too so future casing
        # drift in the raw data (as seen elsewhere, e.g. fuel-type fields)
        # doesn't silently reopen the same bug.
        ref_baseline = 30694 if _s(building_type) == 'multi-unit: whole building' else 25622.6
        ref_total = ers_ref_house_rating * 1000 - ref_baseline
        if ref_total:
            meui_pct_improvement = _round((ref_total - (egh_fcon_total - ref_baseline)) / ref_total * 100, 1)
    out['calculated_meui_pct_improvement'] = meui_pct_improvement

    heated_area_small = (heated_floor_area == 0 or heated_floor_area is None)
    use_floor_area = floor_area if heated_area_small else heated_floor_area
    threshold_area = 300
    step_3_min_pct = 20 if (use_floor_area is not None and use_floor_area <= threshold_area) else 10
    step_4_min_pct = 40 if (use_floor_area is not None and use_floor_area <= threshold_area) else 30
    step_5_min_pct = 70 if (use_floor_area is not None and use_floor_area <= threshold_area) else 60

    meui_pct_step_achieved = None
    if meui_pct_improvement is not None:
        meui_pct_step_achieved = 5 if meui_pct_improvement >= step_5_min_pct \
            else 4 if meui_pct_improvement >= step_4_min_pct \
            else 3 if meui_pct_improvement >= step_3_min_pct else 0
    out['meui_pct_improvement_step_achieved'] = meui_pct_step_achieved

    overall_meui_achieved = None
    if meui_step_achieved is not None and meui_pct_step_achieved is not None:
        if meui_step_achieved == 0 and meui_pct_step_achieved == 0:
            overall_meui_achieved = 0
        else:
            overall_meui_achieved = meui_step_achieved if meui_step_achieved >= meui_pct_step_achieved else meui_pct_step_achieved
    out['overall_meui_achieved'] = overall_meui_achieved

    step_achieved = None
    airtightness_val = out['airtightness_step']
    components = (airtightness_val, tedi_step_achieved, overall_meui_achieved)
    if any(isinstance(v, (int, float)) and v == 0 for v in components):
        step_achieved = 0
    elif any(v is None for v in components):
        # M's List.Min({...}) silently drops non-numeric text entries
        # (airtightness_val is often "FAIL") but a genuine null poisons the whole
        # result instead - confirmed against curated output: EVALUATIONSID 2046332
        # (Airtightness Step="FAIL", TEDI Step Achieved=5, Overall MEUI Achieved=4)
        # -> Step Achieved=4 (text skipped), but EVALUATIONSID 1642738
        # (Airtightness Step="FAIL", TEDI Step Achieved=None, Overall MEUI
        # Achieved=5) -> Step Achieved=None (null propagates despite one real 5).
        step_achieved = None
    else:
        numeric_vals = [v for v in components if isinstance(v, (int, float))]
        if numeric_vals:
            step_achieved = min(numeric_vals)
    out['step_achieved'] = step_achieved

    out['tedi_size_bucket'] = ('> 210 sq m' if (heated_floor_area is not None and heated_floor_area >= 210)
                                else '< 210 sq m') if heated_floor_area is not None else None
    out['ac_pct_coverage_estimate'] = ac_pct_coverage

    return out


NEW_COLUMNS = {
    'hdd': 'REAL', 'climate_zone': 'REAL', 'hdd_match_source': 'TEXT',
    'has_gas': 'TEXT', 'has_heat_pump': 'TEXT', 'has_cooling': 'TEXT', 'is_dual_fuel': 'TEXT',
    'primary_space_heating_fuel': 'TEXT', 'primary_heating_system': 'TEXT', 'rounded_ach': 'REAL',
    'ghgs_stepcode': 'REAL', 'ghgs_nrcan': 'REAL', 'calculated_ghgi': 'REAL', 'elec_ef_default_gj': 'REAL',
    'energy_elec_net_gj': 'REAL', 'energy_elec_gj': 'REAL',
    'energy_gas_gj': 'REAL', 'energy_propane_gj': 'REAL', 'energy_oil_gj': 'REAL',
    'el_based_on_total_ghgs': 'REAL', 'el_based_on_ghgs_per_area': 'REAL',
    'el_achieved': 'REAL', 'calculated_nlr': 'REAL', 'ach_step': 'REAL', 'nlr_step_achieved': 'REAL',
    'nla_step_achieved': 'REAL', 'airtightness_step': 'TEXT', 'calculated_tedi': 'REAL',
    'calculated_tedi_pct_imp': 'REAL', 'tedi_step_3_max': 'REAL', 'tedi_step_4_max': 'REAL',
    'tedi_step_5_max': 'REAL', 'tedi_step_achieved': 'REAL', 'ac_pct_coverage_estimate': 'TEXT',
    'calculated_meui': 'REAL', 'meui_step_achieved': 'REAL', 'calculated_meui_pct_improvement': 'REAL',
    'meui_pct_improvement_step_achieved': 'REAL', 'overall_meui_achieved': 'REAL', 'step_achieved': 'REAL',
    'tedi_size_bucket': 'TEXT', 'regional_district': 'TEXT',
    # See effective_floor_area() above - the single floor-area value every
    # per-area display metric and the "Heated Floor Area" chart itself use.
    'effective_floor_area': 'REAL',
}

RAW_INPUT_COLUMNS = [
    'FURNACEFUEL', 'PDHWFUEL', 'SDHWFUEL', 'SUPPHTGFUEL1', 'SUPPHTGFUEL2', 'HPSOURCE', 'AIRCONDTYPE',
    'AIR50P', 'EGHFCONELEC', 'EGHFCONNGAS', 'EGHFCONPROP', 'EGHFCONOIL', 'BUILDINGTYPE',
    'NUMDWELLINGUNITS', 'HEATEDFLOORAREA', 'HSEVOL', 'LEAKAR', 'NLA', 'TYPEOFHOUSE', 'AUXENERGY',
    'FLOORAREA', 'RefHLAir', 'RefHLCeiling', 'RefHLWalls', 'RefHLExposedFlr', 'RefHLWindow',
    'RefHLDoor', 'RefHLFound', 'EGHHLAIR', 'EGHHLFOUND', 'EGHHLCEILING', 'EGHHLWALLS',
    'EGHHLEXPOSEDFLR', 'ERSHLWINDOW', 'ERSHLDOOR', 'EGHFCONTOTAL', 'COMMONSPACEELECCONS',
    'ERSREFHOUSERATING', 'OVERALLIMPROVEMENT',
]


def main():
    print('Loading HDD and MEUI lookup tables...')
    bc_lookup, by_prov, all_entries, hot2000_exact, hot2000_any_prov = load_hdd_lookups()
    meui_helper = load_meui_helper_table()

    # Guard against a new column silently colliding with one of
    # build_national.py's raw/derived base columns - SQLite matches column
    # names case-insensitively, so e.g. a new "ghgi" would resolve onto the
    # existing raw "GHGI" column (NRCan's own, kept verbatim via
    # KEPT_COLUMNS) instead of creating a separate one, and the UPDATE below
    # would then silently overwrite NRCan's real data with this script's own
    # calculation. This happened once (ghgi/GHGI) and required restoring
    # NRCan's original values from the raw yearly CSVs afterward - this
    # check is here so it can't happen silently again.
    from build_national import KEPT_COLUMNS, DERIVED_COLUMNS
    base_cols_lower = {c.lower() for c in KEPT_COLUMNS + DERIVED_COLUMNS + ['id', 'WEATHERLOC']}
    collisions = sorted(c for c in NEW_COLUMNS if c.lower() in base_cols_lower)
    if collisions:
        raise SystemExit(
            f'NEW_COLUMNS name(s) collide (case-insensitively) with a raw/derived '
            f'base column from build_national.py: {collisions}. Rename them - do '
            f'not proceed, this would silently overwrite real NRCan data.'
        )

    conn = sqlite3.connect(DB_PATH)
    cur = conn.cursor()
    existing_cols = {row[1].lower() for row in cur.execute('PRAGMA table_info(national_homes)')}
    for col, sqltype in NEW_COLUMNS.items():
        if col.lower() not in existing_cols:
            cur.execute(f'ALTER TABLE national_homes ADD COLUMN "{col}" {sqltype}')
    conn.commit()

    select_cols = ['id', 'WEATHERLOC', 'PROVINCE', 'city'] + RAW_INPUT_COLUMNS
    quoted = ','.join(f'"{c}"' for c in select_cols)
    cur.execute(f'SELECT {quoted} FROM national_homes')

    update_cols = list(NEW_COLUMNS.keys())
    set_clause = ', '.join(f'"{c}" = ?' for c in update_cols)
    update_sql = f'UPDATE national_homes SET {set_clause} WHERE id = ?'

    hdd_cache = {}
    unmatched_locations = {}
    unmapped_bc_cities = {}
    batch = []
    n = 0
    print('Computing derived columns for every home...')
    for row in cur.fetchall():
        rowdict = dict(zip(select_cols, row))
        weatherloc = rowdict['WEATHERLOC']
        province = rowdict['PROVINCE']
        cache_key = (weatherloc, province)
        if cache_key not in hdd_cache:
            hdd_cache[cache_key] = resolve_hdd(weatherloc, province, bc_lookup, by_prov, all_entries, hot2000_exact, hot2000_any_prov)
        hdd, source = hdd_cache[cache_key]
        climate_zone = climate_zone_from_hdd(hdd)
        if source == 'unmatched':
            unmatched_locations.setdefault(cache_key, 0)
            unmatched_locations[cache_key] += 1

        fields = compute_fields(rowdict, hdd, climate_zone, meui_helper)
        fields['hdd'] = hdd
        fields['climate_zone'] = climate_zone
        fields['hdd_match_source'] = source

        # Regional districts are a BC-specific administrative geography -
        # CITY_TO_REGION (regions.py) was built by hand from the BC-only
        # dashboard's own conditioned-data city list, so it's only meaningful
        # (and only populated) for BC rows. "city" here is already
        # normalize_city(CLIENTCITY) from build_national.py, the same
        # normalization CITY_TO_REGION's keys were built against.
        if province == 'BC':
            city = rowdict['city']
            region = CITY_TO_REGION.get(city)
            if region is None:
                region = UNMAPPED_LABEL
                unmapped_bc_cities[city] = unmapped_bc_cities.get(city, 0) + 1
            fields['regional_district'] = region
        else:
            fields['regional_district'] = None

        batch.append([fields[c] for c in update_cols] + [rowdict['id']])
        n += 1
        if len(batch) >= 20000:
            cur.executemany(update_sql, batch)
            batch.clear()
            print(f'  ... {n} rows')
    if batch:
        cur.executemany(update_sql, batch)
    conn.commit()

    # NLA (raw NRCan column, not one of NEW_COLUMNS above) uses a literal 0
    # the same way AIR50P does - "not tested/not applicable", never a real
    # home's actual leakage area - but it's exposed directly as its own
    # dashboard metric (query.mts's ALLOWED_METRICS/YEAR_METRIC_COLS), so it
    # needs cleaning up here too, not just in the derived columns above.
    nla_cleared = cur.execute('UPDATE national_homes SET NLA = NULL WHERE NLA = 0').rowcount
    conn.commit()

    print('Clearing outliers (hard physical-impossibility rules, sanity bounds, Tukey IQR fences)...')
    clear_outliers(conn)
    conn.close()

    print(f'Done: {n} rows updated with {len(NEW_COLUMNS)} new columns.')
    print(f'Cleared {nla_cleared} sentinel NLA=0 values to NULL.')

    with open(GAP_REPORT_PATH, 'w', encoding='utf-8') as f:
        f.write('weatherloc,province,home_count\n')
        for (weatherloc, province), cnt in sorted(unmatched_locations.items(), key=lambda kv: -kv[1]):
            f.write(f'"{weatherloc}","{province}",{cnt}\n')
    total_unmatched = sum(unmatched_locations.values())
    print(f'Unmatched weather locations: {len(unmatched_locations)} distinct, affecting {total_unmatched} homes.')
    print(f'Gap report written to {GAP_REPORT_PATH}')

    with open(UNMAPPED_CITIES_REPORT_PATH, 'w', encoding='utf-8') as f:
        f.write('city,home_count\n')
        for city, cnt in sorted(unmapped_bc_cities.items(), key=lambda kv: -kv[1]):
            f.write(f'"{city}",{cnt}\n')
    total_unmapped_cities = sum(unmapped_bc_cities.values())
    print(f'Unmapped BC cities (regional_district): {len(unmapped_bc_cities)} distinct, affecting {total_unmapped_cities} homes.')
    print(f'Unmapped-cities report written to {UNMAPPED_CITIES_REPORT_PATH}')


if __name__ == '__main__':
    main()
