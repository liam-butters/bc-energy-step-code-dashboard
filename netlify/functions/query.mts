// Generic, safe read-only query endpoint over the `national_homes` table in
// Turso (libSQL). Every identifier (column name) that ends up in SQL comes
// only from the allowlists below, never from the request; every value comes
// in as a bound parameter, never string-interpolated.
//
// Deployed, this must import '@libsql/client/web' (not the bare
// '@libsql/client' package) because that's the pure-JS/fetch transport with
// no native binary - the bare package's CJS `require()` path always resolves
// to the native Node build regardless of platform, which fails to load on
// Netlify's Linux functions runtime when installed from Windows (Cannot find
// module '@libsql/linux-x64-gnu'). Local development (`netlify dev` against
// TURSO_DATABASE_URL=file:./national.db - see README/.env.example) needs the
// opposite: the fetch-only /web client can't open a local file at all, only
// the native package can. Both live in the same npm package, so resolve
// whichever one the URL actually needs at request time instead of importing
// either statically.
async function getCreateClient(url: string) {
  return url.startsWith("file:")
    ? (await import("@libsql/client")).createClient
    : (await import("@libsql/client/web")).createClient;
}

// The native local-file binding (win32-x64-msvc) segfaults under real
// concurrency - several chart requests landing on the same local
// national.db file at once, as app.js's own tab renderers always do - and
// opening/closing a fresh native connection per request made it worse, not
// better. Turso's remote HTTP client has neither problem (the server
// handles concurrency, and a client there is just a fetch wrapper with
// nothing to crash), so only the local-dev path needs either of these:
// one native connection, reused for the lifetime of the dev process
// instead of one per request, with every query against it serialized so
// the binding only ever sees one in flight at a time.
let localClient: ReturnType<Awaited<ReturnType<typeof getCreateClient>>> | null = null;
let localQueue: Promise<unknown> = Promise.resolve();
function runLocalSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const result = localQueue.then(fn, fn);
  localQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}


// The static frontend (netlify-public/) is also published, unchanged, to
// GitHub Pages (liam-butters.github.io) so routine HTML/CSS/JS edits don't
// need a Netlify deploy - only this function does. That means this function
// is called cross-origin from GitHub Pages, so every response needs CORS
// headers, and a preflight OPTIONS request needs its own response.
const ALLOWED_ORIGIN = "https://liam-butters.github.io";
const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  Vary: "Origin",
};

function json(data: unknown, init?: { status?: number }) {
  return Response.json(data, { status: init?.status, headers: CORS_HEADERS });
}

// Two group_by keys aren't real columns - they're derived from PDHWFUEL/
// PDHWTYPE/SDHWFUEL via the exact same fuel/type categorization the BC-only
// dashboard computes in Python (see dhw_type_group_label/
// dhw_secondary_combo_label in extract_data.py) - kept identical here so the
// two dashboards' water-heating charts agree. Any (groupBy in ALLOWED_GROUP_BY)
// not listed here is a real column, quoted as-is. Declared above
// ALLOWED_FILTERS so PDHWFUEL/dhw_type_group's filter entries below can embed
// the same expression a per-category filter (e.g. fetchCategoryByYear's
// per-value calls) needs to match against - a plain `"PDHWFUEL" = ?` would
// miss rows under the other casing, or (for dhw_type_group) not exist as a
// column at all.
const DHW_TANK_TYPES_SQL =
  "'conserver tank','conventional tank','conventional tank (pilot)','integrated heat pump'," +
  "'induced draft fan','induced draft fan (pilot)','heater w/ induced draft fan'," +
  "'condensing heater','condensing','direct vent (sealed)','direct vent (sealed, pilot)'";
const DHW_TANKLESS_TYPES_SQL = "'instantaneous (condensing)','instantaneous','instantaneous (pilot)'";
const DHW_GAS_FUELS_SQL = "'natural gas','propane'";
const GROUP_BY_EXPR: Record<string, string> = {
  // NRCan's raw PDHWFUEL casing is inconsistent across years - both
  // "Natural Gas"/"Natural gas" and "Mixed Wood"/"Mixed wood" appear as
  // distinct literal strings (confirmed: 134,150 vs 1,009,209 rows, and 99
  // vs 17, respectively), so grouping on the raw column split each of those
  // into two separate chart segments/legend entries instead of one -
  // visibly wrong, and (combined with the year-range bug fixed above)
  // exactly what made the water heating fuel chart look like noise rather
  // than a handful of clean categories. Every other PDHWFUEL value already
  // has one consistent casing. dhw_type_group/dhw_secondary_combo below are
  // unaffected - they already compare via LOWER().
  //
  // Natural Gas and Propane are combined into one "Gas/Propane" segment
  // (per Liam's request - the two burn-the-same-way fuels were splitting
  // the chart into more segments than useful), and "Not applicable" and
  // "Solar" (both small, and "not applicable" isn't a fuel at all) fold
  // into "Other" - everything else (Electricity, Oil, Mixed Wood,
  // Hardwood, Softwood, Wood Pellets) is left as its own segment.
  PDHWFUEL: `(CASE
    WHEN LOWER("PDHWFUEL") IN (${DHW_GAS_FUELS_SQL}) THEN 'Gas/Propane'
    WHEN LOWER("PDHWFUEL") = 'mixed wood' THEN 'Mixed Wood'
    WHEN LOWER("PDHWFUEL") IN ('not applicable', 'solar') THEN 'Other'
    ELSE "PDHWFUEL" END)`,
  dhw_type_group: `(CASE
    WHEN LOWER("PDHWFUEL") = 'electricity' AND LOWER("PDHWTYPE") IN (${DHW_TANK_TYPES_SQL}) THEN 'Electric - Tank'
    WHEN LOWER("PDHWFUEL") = 'electricity' AND LOWER("PDHWTYPE") IN (${DHW_TANKLESS_TYPES_SQL}) THEN 'Electric - Tankless'
    WHEN LOWER("PDHWFUEL") IN (${DHW_GAS_FUELS_SQL}) AND LOWER("PDHWTYPE") IN (${DHW_TANK_TYPES_SQL}) THEN 'Gas/propane - Tank'
    WHEN LOWER("PDHWFUEL") IN (${DHW_GAS_FUELS_SQL}) AND LOWER("PDHWTYPE") IN (${DHW_TANKLESS_TYPES_SQL}) THEN 'Gas/propane - Tankless'
    ELSE NULL END)`,
  dhw_secondary_combo: `(CASE
    WHEN "SDHWFUEL" IS NULL OR LOWER("SDHWFUEL") IN ('not applicable', 'none', '') THEN NULL
    WHEN LOWER("PDHWFUEL") = 'electricity' AND LOWER("SDHWFUEL") = 'electricity' THEN 'Both electric'
    WHEN LOWER("PDHWFUEL") IN (${DHW_GAS_FUELS_SQL}) AND LOWER("SDHWFUEL") IN (${DHW_GAS_FUELS_SQL}) THEN 'Both gas/propane'
    WHEN LOWER("PDHWFUEL") IN (${DHW_GAS_FUELS_SQL}) AND LOWER("SDHWFUEL") = 'electricity' THEN 'Gas/propane primary, electric secondary'
    WHEN LOWER("PDHWFUEL") = 'electricity' AND LOWER("SDHWFUEL") IN (${DHW_GAS_FUELS_SQL}) THEN 'Electric primary, gas/propane secondary'
    ELSE NULL END)`,
};
function groupBySql(groupBy: string): string {
  return GROUP_BY_EXPR[groupBy] || `"${groupBy}"`;
}

// query-string param -> { column, type }. Only these can be filtered on.
// year/year_min/year_max are NOT here - they're handled specially in
// buildWhere()/yearBasisColumn() below, since which raw column they filter
// (year_built or year_entry) depends on the request's own year_basis param.
// PDHWFUEL/dhw_type_group use `raw: true` - their "column" is already a full
// SQL expression (see GROUP_BY_EXPR above), not a bare identifier, so
// buildWhere must not wrap it in quotes the way every other entry's column
// name needs. Without this, fetchCategoryByYear's per-category filter calls
// (app.js) silently matched nothing recognized here and fell through as if
// unfiltered - every category came back with the same unfiltered total for
// that year, which is exactly what produced an even 1/N split across every
// fuel/type segment instead of their real, uneven market shares.
const ALLOWED_FILTERS: Record<string, { column: string; type: "string" | "number"; op?: string; raw?: boolean }> = {
  province: { column: "PROVINCE", type: "string" },
  eval_type: { column: "eval_type", type: "string" },
  building_type: { column: "BUILDINGTYPE", type: "string" },
  house_type: { column: "house_type", type: "string" },
  city: { column: "city", type: "string" },
  // BC-only administrative geography (see regions.py / add_stepcode_columns.py) -
  // NULL for every home outside BC.
  regional_district: { column: "regional_district", type: "string" },
  climate_zone: { column: "climate_zone", type: "number" },
  has_gas: { column: "has_gas", type: "string" },
  has_heat_pump: { column: "has_heat_pump", type: "string" },
  has_cooling: { column: "has_cooling", type: "string" },
  primary_heating_system: { column: "primary_heating_system", type: "string" },
  primary_space_heating_fuel: { column: "primary_space_heating_fuel", type: "string" },
  step_achieved: { column: "step_achieved", type: "number" },
  is_murb: { column: "is_murb", type: "number" },
  ach_step: { column: "ach_step", type: "number" },
  meui_step_achieved: { column: "meui_step_achieved", type: "number" },
  tedi_step_achieved: { column: "tedi_step_achieved", type: "number" },
  el_achieved: { column: "el_achieved", type: "number" },
  PDHWFUEL: { column: GROUP_BY_EXPR.PDHWFUEL, type: "string", raw: true },
  dhw_type_group: { column: GROUP_BY_EXPR.dhw_type_group, type: "string", raw: true },
  // Lets the MEUI/TEDI % improvement charts' "exclude values below 0%"
  // toggle (app.js) drop negative-improvement rows before averaging - those
  // rows were dragging the average down and burying how often homes
  // actually use the %-improvement compliance pathway at all. Both
  // columns' zero-crossing is the same regardless of calculated_tedi_pct_imp
  // being stored as a 0-1 fraction rather than a percentage, so a plain
  // >= 0 filter needs no unit conversion here.
  calculated_meui_pct_improvement: { column: "calculated_meui_pct_improvement", type: "number", op: ">=" },
  calculated_tedi_pct_imp: { column: "calculated_tedi_pct_imp", type: "number", op: ">=" },
};

// Columns that may be used as a GROUP BY dimension. source_year (which raw
// yearly CSV a row came from - roughly when NRCan published it, not a
// property of the home) is deliberately NOT here: the "by year" charts group
// by year_built or year_entry instead (see year_basis), per Liam's request -
// source_year remains in national_homes only for data-provenance purposes.
const ALLOWED_GROUP_BY = new Set([
  "PROVINCE", "eval_type", "year_built", "year_entry", "BUILDINGTYPE", "house_type",
  "city", "regional_district", "climate_zone", "has_gas", "has_heat_pump", "has_cooling", "is_dual_fuel",
  "primary_heating_system", "primary_space_heating_fuel", "step_achieved",
  "tedi_size_bucket", "ach_step", "meui_step_achieved", "tedi_step_achieved",
  "el_achieved", "PDHWFUEL", "dhw_type_group", "dhw_secondary_combo",
]);

// Numeric columns that may be averaged/aggregated.
const ALLOWED_METRICS = new Set([
  "ghg_kg", "ghgs_stepcode", "ghgs_nrcan", "calculated_ghgi", "calculated_meui", "MEUI", "calculated_tedi", "TEDI",
  "rounded_ach", "calculated_nlr", "NLA", "calculated_meui_pct_improvement",
  "calculated_tedi_pct_imp", "step_achieved", "HEATEDFLOORAREA", "FLOORAREA",
  "EGHDESHTLOSS", "ERSDesCoolLoss",
  // GJ, converted from EGHFCONELEC (kWh) - see add_stepcode_columns.py.
  // Overview tab's "Avg. electricity use by year" chart converts back to
  // kWh/yr client-side (app.js), same convention as every other raw-unit
  // metric here (floor area, design heat loss/gain).
  "energy_elec_gj",
  // One fixed value per province (see PROV_ELEC_EF_GJ, add_stepcode_columns.py) -
  // queried grouped by PROVINCE so the Comparisons tab's GHG chart can show
  // each province's own electricity emissions factor next to its bar.
  "elec_ef_default_gj",
]);

// Fixed BC Building Code emissions factors (kg CO2e per GJ) for the three
// combustion fuels, used as the default when a caller doesn't supply its own
// via ef_gas/ef_propane/ef_oil - combustion chemistry doesn't vary by
// location, so one flat value nationwide is correct for these. Electricity
// has NO single default here: its default varies by province (grid carbon
// intensity - see elec_ef_default_gj / PROV_ELEC_EF_GJ in
// add_stepcode_columns.py), so the per-row stored column is used unless
// ef_elec is explicitly supplied.
const DEFAULT_EMISSIONS_FACTORS = { gas: 50, propane: 59.87, oil: 72.13 };

// Columns returned for mode=rows. Kept to a sane, documented subset rather
// than `SELECT *` over all 214 raw columns.
const ROW_COLUMNS = [
  "evaluations_id", "eval_type", "eval_type_label", "PROVINCE", "city",
  "fsa", "source_year", "year_built", "year_entry", "BUILDINGTYPE", "house_type",
  "climate_zone", "hdd", "has_gas", "has_heat_pump", "has_cooling",
  "is_dual_fuel", "primary_heating_system", "MEUI", "calculated_meui",
  "TEDI", "calculated_tedi", "ghg_kg", "ghgs_stepcode", "ghgs_nrcan", "calculated_ghgi",
  "rounded_ach", "step_achieved", "calculated_meui_pct_improvement",
  "HEATEDFLOORAREA", "FLOORAREA", "elec_ef_default_gj", "energy_elec_gj",
  "energy_gas_gj", "energy_propane_gj", "energy_oil_gj",
];

// Builds the SQL expression for GHGs (or GHGs/area) recomputed from the
// per-fuel energy-in-GJ columns using a caller-supplied emissions-factor set
// (ef_elec/ef_gas/ef_propane/ef_oil), instead of reading the frozen
// ghgs_nrcan/ghgi columns - this is what lets BOTH a dashboard chart (mode=
// aggregate) AND an exported row (mode=rows) reflect whatever factors are
// active, computed once here rather than duplicated client-side. Returns
// { expr, args } - args must be spliced into the query's bound parameters at
// the point `expr`'s `?`s appear. Always safe to call (even with no ef_*
// params at all): with nothing overridden, this reproduces ghgs_nrcan/ghgi
// exactly, since it uses the same per-row province default for electricity.
function customFactorOrDefault(raw: string | null, fallback: number): number {
  // An explicit "0" (e.g. testing a zero-carbon scenario) must stick - only
  // an absent/empty/non-numeric param falls back to the default.
  if (raw === null || raw === "") return fallback;
  const n = Number(raw);
  return Number.isNaN(n) ? fallback : n;
}

function buildCustomGhgExpr(params: URLSearchParams, perArea: boolean) {
  const rawElec = params.get("ef_elec");
  const elecOverride =
    rawElec === null || rawElec === "" || Number.isNaN(Number(rawElec)) ? null : Number(rawElec);
  const ef = {
    gas: customFactorOrDefault(params.get("ef_gas"), DEFAULT_EMISSIONS_FACTORS.gas),
    propane: customFactorOrDefault(params.get("ef_propane"), DEFAULT_EMISSIONS_FACTORS.propane),
    oil: customFactorOrDefault(params.get("ef_oil"), DEFAULT_EMISSIONS_FACTORS.oil),
  };
  // COALESCE falls through to each row's own province-based default only
  // when no ef_elec override was supplied; an explicit override applies the
  // same flat number to every row regardless of province (deliberate - a
  // single what-if scenario value, not a province-by-province override).
  const args: (number | null)[] = [elecOverride, ef.gas, ef.propane, ef.oil];
  let expr = `("energy_elec_gj" * COALESCE(?, "elec_ef_default_gj") + "energy_gas_gj" * ? + "energy_propane_gj" * ? + "energy_oil_gj" * ?)`;
  if (perArea) {
    expr = `(${expr} / NULLIF("effective_floor_area", 0))`;
  }
  return { expr, args };
}

// Divides a raw column by effective_floor_area - HEATEDFLOORAREA, falling
// back to FLOORAREA when HEATEDFLOORAREA is below EFFECTIVE_FLOOR_AREA_MIN
// (a missing-data sentinel, not a real home - see add_stepcode_columns.py),
// precomputed once per row rather than recomputed per query. No precomputed
// *numerator* column holds this for EGHDESHTLOSS/ERSDesCoolLoss (unlike
// calculated_ghgi for GHGs), so design_heat_loss_per_area/
// design_cool_load_per_area are computed here at query time instead -
// matching the BC-only dashboard's own per-floor-area design heat
// loss/gain charts and column names.
function perAreaExpr(column: string): string {
  return `("${column}" / NULLIF("effective_floor_area", 0))`;
}
const PER_AREA_METRICS: Record<string, string> = {
  design_heat_loss_per_area: "EGHDESHTLOSS",
  design_cool_load_per_area: "ERSDesCoolLoss",
};

// Heating & Cooling tab's "Fireplaces by year" chart - 0/1 indicators (avg *
// n = count of homes with at least one, per fetchAvgByYear's own n) rather
// than stored columns, since SUPPHTGTYPE1/2 (raw, already in national_homes)
// are enough to classify them live. Matched by prefix, not exact string, to
// cover both spacing variants seen in the raw data for the same real type
// ("Fireplace with spark ignit.(sealed)" vs "...ignit. (sealed)"). No
// electric-fireplace indicator: cross-tabulating every SUPPHTGTYPE1/2 value
// containing "fireplace" against its own SUPPHTGFUEL1/2 found only Wood/
// Mixed Wood/Hardwood/Softwood/Wood Pellets or Natural Gas/Propane - HOT2000
// doesn't record electric fireplaces as a distinct equipment type (an
// electric fireplace would be indistinguishable from any other electric
// space heater here), so that series is left off rather than shown as a
// false zero.
const FIREPLACE_METRICS: Record<string, string> = {
  has_wood_fireplace:
    `(CASE WHEN "SUPPHTGTYPE1" LIKE 'Wood fireplace%' OR "SUPPHTGTYPE2" LIKE 'Wood fireplace%' THEN 1 ELSE 0 END)`,
  has_gas_fireplace:
    `(CASE WHEN "SUPPHTGTYPE1" LIKE 'Fireplace with%' OR "SUPPHTGTYPE2" LIKE 'Fireplace with%' THEN 1 ELSE 0 END)`,
};

// "Outlier filter" dropdown (app.js, global - applies to every chart's
// metric at once, on top of whatever other filters are already active).
// Replaces a permanent, nationwide-only Tukey fence that used to be baked
// into these same columns once per rebuild (add_stepcode_columns.py) - this
// version is computed fresh per request, over the CALLER'S OWN filtered
// scope (e.g. province=BC & eval_type=N), not the whole country, per
// Liam's request that it apply "on top of" whatever filters are already
// selected. "light" keeps the old fixed fence's multiplier (3x IQR, "far
// out"); "aggressive" tightens to the textbook 1.5x IQR ("mild outlier"),
// trimming more of the real-world tail - a viewer-chosen trade-off, not a
// correctness fix (see METHODOLOGY.md's "Outlier filtering" section).
const OUTLIER_K: Record<string, number> = { light: 3.0, aggressive: 1.5 };

// Only plain per-home averages this makes sense for - not the two
// %-improvement metrics (too skewed for a symmetric IQR fence; still only
// hard-bounded at rebuild time - see add_stepcode_columns.py), not
// HEATEDFLOORAREA/FLOORAREA (already protected by effective_floor_area's
// own ratio rule), and not step_achieved/elec_ef_default_gj (categorical or
// fixed-per-province, not a spread to fence).
const OUTLIER_ELIGIBLE_METRICS = new Set([
  "calculated_meui", "calculated_tedi", "calculated_ghgi", "ghg_kg",
  "rounded_ach", "calculated_nlr", "NLA", "EGHDESHTLOSS", "ERSDesCoolLoss",
  "design_heat_loss_per_area", "design_cool_load_per_area",
  "ghgs_custom", "ghgi_custom", "energy_elec_gj",
]);

// Live nearest-rank Q1/Q3 of metricExpr over the caller's current filtered
// scope (where/whereArgs - the same WHERE clause the actual chart query
// uses, not grouped by year/province/etc.), via the same ROW_NUMBER()/
// COUNT() OVER() window-function technique as the median path below -
// written as a nested subquery, not a CTE, since production traffic goes
// through a read-only proxy that only forwards statements starting with
// the literal word SELECT. Returns null (meaning: don't filter) when the
// scope has too few values (<4, same threshold the old rebuild-time
// version used) or a degenerate zero IQR, rather than risk collapsing the
// fence down to a single value and filtering out everything else.
async function computeOutlierFence(
  client: ReturnType<typeof createClient>,
  metricExpr: string,
  metricArgs: (string | number | null)[],
  where: string,
  whereArgs: (string | number | null)[],
  k: number,
): Promise<{ lo: number; hi: number } | null> {
  const nullGuard = `(${metricExpr}) IS NOT NULL`;
  const combinedWhere = where ? `${where} AND ${nullGuard}` : `WHERE ${nullGuard}`;
  const sql = `
    SELECT val, rn, cnt FROM (
      SELECT val,
             ROW_NUMBER() OVER (ORDER BY val) AS rn,
             COUNT(*) OVER () AS cnt
      FROM (
        SELECT (${metricExpr}) AS val
        FROM national_homes
        ${combinedWhere}
      )
    )
    WHERE cnt >= 4 AND (rn = CAST(0.25 * cnt AS INTEGER) + 1 OR rn = CAST(0.75 * cnt AS INTEGER) + 1)
    ORDER BY rn
  `;
  const result = await client.execute({ sql, args: [...metricArgs, ...whereArgs, ...metricArgs] });
  if (result.rows.length < 2) return null;
  const q1 = Number(result.rows[0].val);
  const q3 = Number(result.rows[result.rows.length - 1].val);
  const iqr = q3 - q1;
  if (!(iqr > 0)) return null;
  return { lo: q1 - k * iqr, hi: q3 + k * iqr };
}

// mode=aggregate fast path. national_homes is 2.4M rows x 222 columns;
// AVG/MIN/MAX over any column not covered by a covering index forces
// SQLite to fetch the full wide row for every matching record (measured:
// ~60s for a 189k-row single-province AVG with only the group column
// indexed, vs ~19ms once a 2-column covering index exists). Indexing every
// metric x group_by combination the dashboard uses would cost a few hundred
// MB and ~24M extra rows-written (each full-table index build writes one
// row per table row) - both scarce on Turso's free/low tiers - so instead
// these four tiny pre-aggregated tables cover every unfiltered-or-province-
// or-eval_type-filtered group_by/metric combination app.js actually
// requests, rebuilt from scratch (a few thousand rows written, not millions)
// alongside the rest of the pipeline at each twice-yearly data refresh - see
// build_national.py / add_stepcode_columns.py / build_summary_tables.py,
// which must run (in that order) after any national_homes rebuild to
// (re)create agg_by_year, agg_by_province, agg_by_category and
// agg_by_year_category. A request this doesn't cover (anything other than
// province/eval_type/one category dimension, or any group_by/metric pair not
// covered here) falls through to the direct query below unchanged (slow,
// but correct, and rare relative to the default dashboard load this exists
// to fix).
const YEAR_METRIC_COLS: Record<string, string> = {
  HEATEDFLOORAREA: "heatedfloorarea",
  rounded_ach: "rounded_ach",
  NLA: "nla",
  calculated_nlr: "calculated_nlr",
  calculated_meui: "calculated_meui",
  calculated_meui_pct_improvement: "calculated_meui_pct_improvement",
  calculated_tedi: "calculated_tedi",
  calculated_tedi_pct_imp: "calculated_tedi_pct_imp",
  ghg_kg: "ghg_kg",
  calculated_ghgi: "calculated_ghgi",
  EGHDESHTLOSS: "design_heat_loss",
  ERSDesCoolLoss: "design_cool_load",
};
const PROVINCE_METRIC_COLS: Record<string, string> = {
  ghg_kg: "ghg_kg",
  calculated_ghgi: "calculated_ghgi",
  calculated_meui: "calculated_meui",
  calculated_tedi: "calculated_tedi",
  rounded_ach: "rounded_ach",
  HEATEDFLOORAREA: "heatedfloorarea",
  step_achieved: "step_achieved",
};
const CATEGORY_DIMS = new Set([
  "step_achieved", "ach_step", "meui_step_achieved", "tedi_step_achieved", "el_achieved",
  "has_gas", "has_heat_pump", "has_cooling", "primary_heating_system", "primary_space_heating_fuel",
]);

async function fetchSimpleMetric(
  client: ReturnType<typeof createClient>,
  table: string,
  keyCol: string,
  suffix: string,
  evalTypeKey: string,
) {
  const result = await client.execute({
    sql:
      `SELECT "${keyCol}" AS group_value, n, avg_${suffix} AS avg_value, min_${suffix} AS min_value, max_${suffix} AS max_value ` +
      `FROM ${table} WHERE eval_type = ? ORDER BY group_value`,
    args: [evalTypeKey],
  });
  return result.rows;
}

// agg_by_year is keyed by (year_basis, group_value, province, eval_type),
// with province/eval_type = '__ALL__' holding the nationwide/all-eval-types
// rollup row (alongside the one row per real province/eval_type) - lets a
// single-province filter (province=BC, the dashboard's own default) and/or
// a single-eval_type filter hit this table too, not just the fully
// unfiltered case. agg_by_category/agg_by_year_category are keyed the same
// way on province/eval_type. See build_summary_tables.py for exactly how
// these are built.
const ALL_PROVINCES_KEY = "__ALL__";
const ALL_EVAL_TYPES_KEY = "__ALL__";

// Optionally restricts to a year range - agg_by_year has one row per
// (year_basis, group_value, province, eval_type), so narrowing which years
// come back is just a plain filter on rows that are each already a
// complete, correct per-year aggregate; it doesn't change any of their
// values. group_value already holds whichever basis (year_built/year_entry)
// elig.yearBasis selected - the WHERE clause itself never names the basis
// column, only the row's own year_basis = ? filter (added by each caller)
// does that.
function yearRangeClause(elig: FastPathEligibility): { clause: string; args: number[] } {
  const parts: string[] = [];
  const args: number[] = [];
  if (elig.yearMin !== null) {
    parts.push("group_value >= ?");
    args.push(elig.yearMin);
  }
  if (elig.yearMax !== null) {
    parts.push("group_value <= ?");
    args.push(elig.yearMax);
  }
  return { clause: parts.length ? ` AND ${parts.join(" AND ")}` : "", args };
}

async function fetchYearMetric(client: ReturnType<typeof createClient>, suffix: string, elig: FastPathEligibility) {
  const { clause, args: yearArgs } = yearRangeClause(elig);
  const result = await client.execute({
    sql:
      `SELECT group_value, n, avg_${suffix} AS avg_value, min_${suffix} AS min_value, max_${suffix} AS max_value ` +
      `FROM agg_by_year WHERE year_basis = ? AND province = ? AND eval_type = ?${clause} ORDER BY group_value`,
    args: [elig.yearBasis, elig.provinceValue ?? ALL_PROVINCES_KEY, elig.evalTypeValue ?? ALL_EVAL_TYPES_KEY, ...yearArgs],
  });
  return result.rows;
}

// app.js's fetchCategoryByYear issues one call per discovered category
// value: group_by=<year basis>, metric=HEATEDFLOORAREA (always, every one of
// the 10 category dimensions), filtered to that one dimension=value pair on
// top of the usual province/eval_type/year filters - e.g. the "Overall Step
// Code achieved, by year" chart's 4 requests, one per step_achieved value.
// Only `n` (the count) is ever read from this specific call shape (see
// fetchCategoryByYear in app.js - avg/min/max are never used here), so
// agg_by_year_category only stores counts, not the metric's own avg/min/max.
async function fetchYearCategoryCount(
  client: ReturnType<typeof createClient>,
  dim: string,
  value: string | number,
  elig: FastPathEligibility,
) {
  const { clause, args: yearArgs } = yearRangeClause(elig);
  const result = await client.execute({
    sql:
      "SELECT group_value, n, NULL AS avg_value, NULL AS min_value, NULL AS max_value " +
      "FROM agg_by_year_category WHERE dimension_name = ? AND dimension_value = ? AND province = ? AND eval_type = ? AND year_basis = ?" +
      `${clause} ORDER BY group_value`,
    args: [dim, value, elig.provinceValue ?? ALL_PROVINCES_KEY, elig.evalTypeValue ?? ALL_EVAL_TYPES_KEY, elig.yearBasis, ...yearArgs],
  });
  return result.rows;
}

// Returns rows in the same shape as the direct-query aggregate path, or
// null when this (group_by, metric) combination isn't covered by a summary
// table - the caller falls back to querying national_homes directly.
async function tryFastAggregate(
  client: ReturnType<typeof createClient>,
  groupBy: string | null,
  metric: string,
  params: URLSearchParams,
  elig: FastPathEligibility,
) {
  const provinceKey = elig.provinceValue ?? ALL_PROVINCES_KEY;
  const evalTypeKey = elig.evalTypeValue ?? ALL_EVAL_TYPES_KEY;
  // agg_by_province/agg_by_category have no year breakdown at all - a
  // restrictive year range can only be honoured when grouping by the active
  // year basis itself (handled below via yearRangeClause).
  const yearRestricted = elig.yearMin !== null || elig.yearMax !== null;

  // Category discovery: app.js's fetchCategoryByYear always asks for
  // metric=HEATEDFLOORAREA when discovering the distinct values under one
  // of the 10 category dimensions (the per-category-by-year breakdown that
  // follows is a *filtered* year-basis query per value, which isn't
  // covered here and falls back to the slow path).
  if (groupBy && CATEGORY_DIMS.has(groupBy) && metric === "HEATEDFLOORAREA") {
    if (elig.categoryFilter) return null;
    if (!yearRestricted) {
      const result = await client.execute({
        sql:
          "SELECT dimension_value AS group_value, n, avg_heatedfloorarea AS avg_value, " +
          "min_heatedfloorarea AS min_value, max_heatedfloorarea AS max_value " +
          "FROM agg_by_category WHERE dimension_name = ? AND province = ? AND eval_type = ? ORDER BY group_value",
        args: [groupBy, provinceKey, evalTypeKey],
      });
      return result.rows;
    }
    // A restricted year range (the common case now that DATA_MIN_YEAR/
    // DATA_MAX_YEAR reflect each column's true extreme rather than app.js's
    // default - see the comment above those constants) has no equivalent in
    // agg_by_category, which carries no year dimension at all. But
    // agg_by_year_category - already keyed by (year_basis, group_value=year,
    // dimension_name, dimension_value, province, eval_type) for the
    // per-category-value calls below - covers it too: summing n over the
    // selected year range per dimension_value is exactly this discovery
    // call's own count (avg/min/max are irrelevant here regardless - see
    // fetchCategoryByYear in app.js, only `n` is ever read for this call
    // shape). Keeps the common default-filters case on the fast path
    // instead of falling through to a direct scan of national_homes for
    // what is, site-wide, the single most frequently issued query shape.
    const { clause, args: yearArgs } = yearRangeClause(elig);
    const result = await client.execute({
      sql:
        "SELECT dimension_value AS group_value, SUM(n) AS n, NULL AS avg_value, NULL AS min_value, NULL AS max_value " +
        `FROM agg_by_year_category WHERE dimension_name = ? AND province = ? AND eval_type = ? AND year_basis = ?${clause} ` +
        "GROUP BY dimension_value ORDER BY group_value",
      args: [groupBy, provinceKey, evalTypeKey, elig.yearBasis, ...yearArgs],
    });
    return result.rows;
  }

  if (groupBy === "PROVINCE") {
    // agg_by_province is nationwide-only (one row per real province, no
    // __ALL__ rollup on that axis) - only usable with no province filter and
    // no year restriction; a province filter here would be a degenerate
    // "group by province, filtered to one province" request app.js never
    // makes. An eval_type filter IS honoured (eval_type has its own
    // '__ALL__' rollup on this table).
    if (elig.provinceValue !== null || yearRestricted || elig.categoryFilter) return null;
    const suffix = PROVINCE_METRIC_COLS[metric];
    if (!suffix) return null;
    return fetchSimpleMetric(client, "agg_by_province", "province", suffix, evalTypeKey);
  }

  if (groupBy !== elig.yearBasis) return null;

  if (elig.categoryFilter) {
    // app.js's fetchCategoryByYear only ever pairs a category-dimension
    // filter with metric=HEATEDFLOORAREA (and only reads `n` from the
    // result) - agg_by_year_category stores counts only, so anything else
    // falls through to the direct query.
    if (metric !== "HEATEDFLOORAREA") return null;
    return fetchYearCategoryCount(client, elig.categoryFilter.dim, elig.categoryFilter.value, elig);
  }

  if (metric === "ghgs_custom" || metric === "ghgi_custom") {
    const efKeys = ["ef_elec", "ef_gas", "ef_propane", "ef_oil"] as const;
    const anyOverride = efKeys.some((k) => {
      const raw = params.get(k);
      return raw !== null && raw !== "" && !Number.isNaN(Number(raw));
    });
    if (metric === "ghgi_custom") {
      // Per-area intensity is an AVERAGE OF PER-ROW RATIOS (GHGs_i /
      // area_i), not sum(GHGs)/sum(area) - that quantity can't be derived
      // from these sums without silently changing the number from what
      // mode=rows (or the direct query) would report for the same factors.
      // Only safe to serve from the summary table in the no-override case,
      // where it's exactly calculated_ghgi under another name.
      if (!anyOverride) return fetchYearMetric(client, "calculated_ghgi", elig);
      return null;
    }
    // ghgs_custom is AVG(per-row GHGs) across the group - exact from sums,
    // since it's linear in each row's own energy values. The one subtlety:
    // when ef_elec isn't overridden, each row's own elec_ef_default_gj
    // (which varies by province) applies - sum_default_elec_ghgs is
    // precomputed as SUM(energy_elec_gj * elec_ef_default_gj) specifically
    // so this stays exact even for the province='__ALL__' rollup row, which
    // spans every province's different default.
    const rawElec = params.get("ef_elec");
    const elecOverride =
      rawElec === null || rawElec === "" || Number.isNaN(Number(rawElec)) ? null : Number(rawElec);
    const ef = {
      gas: customFactorOrDefault(params.get("ef_gas"), DEFAULT_EMISSIONS_FACTORS.gas),
      propane: customFactorOrDefault(params.get("ef_propane"), DEFAULT_EMISSIONS_FACTORS.propane),
      oil: customFactorOrDefault(params.get("ef_oil"), DEFAULT_EMISSIONS_FACTORS.oil),
    };
    const elecExpr = elecOverride !== null ? "sum_energy_elec_gj * ?" : "sum_default_elec_ghgs";
    const elecArgs: number[] = elecOverride !== null ? [elecOverride] : [];
    const { clause: yearClause, args: yearArgs } = yearRangeClause(elig);
    const result = await client.execute({
      sql:
        "SELECT group_value, n, " +
        `((${elecExpr}) + sum_energy_gas_gj * ? + sum_energy_propane_gj * ? + sum_energy_oil_gj * ?) / n AS avg_value, ` +
        "NULL AS min_value, NULL AS max_value " +
        `FROM agg_by_year WHERE year_basis = ? AND province = ? AND eval_type = ?${yearClause} ORDER BY group_value`,
      args: [...elecArgs, ef.gas, ef.propane, ef.oil, elig.yearBasis, provinceKey, evalTypeKey, ...yearArgs],
    });
    return result.rows;
  }

  const suffix = YEAR_METRIC_COLS[metric];
  if (!suffix) return null;
  return fetchYearMetric(client, suffix, elig);
}

const MAX_ROWS = 500;
const DEFAULT_ROWS = 100;

// Which raw column the "by year" dashboard charts/filters use for a given
// request. Liam asked for a toggle between the home's actual YEARBUILT and
// its ENTRYDATE, replacing source_year (which raw yearly CSV a row came
// from - not a property of the home itself) in that role entirely.
// year_built defaults - "by year" here means by the home's construction
// vintage, not by when NRCan happened to evaluate/publish it. Both bases are
// ~100% populated (the YEARBUILT field's own normalization bug, now fixed
// via YEARBUILT_MIN_PLAUSIBLE_YEAR in extract_data.py, was the only reason
// year_built once looked sparse) - an explicit, invalid, or missing
// year_basis param all fall back to year_built.
type YearBasis = "year_built" | "year_entry";
function yearBasisColumn(params: URLSearchParams): YearBasis {
  return params.get("year_basis") === "year_entry" ? "year_entry" : "year_built";
}

function buildWhere(params: URLSearchParams) {
  const clauses: string[] = [];
  const args: (string | number)[] = [];
  for (const [key, spec] of Object.entries(ALLOWED_FILTERS)) {
    const raw = params.get(key);
    if (raw === null || raw === "") continue;
    const op = spec.op || "=";
    const value = spec.type === "number" ? Number(raw) : raw;
    if (spec.type === "number" && Number.isNaN(value)) {
      throw new Error(`Invalid numeric value for ${key}`);
    }
    const colSql = spec.raw ? spec.column : `"${spec.column}"`;
    clauses.push(`${colSql} ${op} ?`);
    args.push(value);
  }
  // year_min/year_max aren't in ALLOWED_FILTERS - which column they filter
  // depends on year_basis, decided per-request, not fixed at startup.
  const basisCol = yearBasisColumn(params);
  const yearMinRaw = params.get("year_min");
  if (yearMinRaw !== null && yearMinRaw !== "") {
    const n = Number(yearMinRaw);
    if (Number.isNaN(n)) throw new Error("Invalid numeric value for year_min");
    clauses.push(`"${basisCol}" >= ?`);
    args.push(n);
  }
  const yearMaxRaw = params.get("year_max");
  if (yearMaxRaw !== null && yearMaxRaw !== "") {
    const n = Number(yearMaxRaw);
    if (Number.isNaN(n)) throw new Error("Invalid numeric value for year_max");
    clauses.push(`"${basisCol}" <= ?`);
    args.push(n);
  }
  return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", args };
}

// app.js's currentFilters() unconditionally sends year_min/year_max on
// *every* request (its own "full range" default is 2016/2026 - see
// MIN_YEAR/MAX_YEAR in netlify-public/app.js), so treating ANY
// year_min/year_max as "a filter is active" would send every real request
// to the slow path, including the unfiltered default view this whole fast
// path exists for - only a year_min/year_max that actually narrows the
// range should count as restrictive and get passed through to
// yearRangeClause.
//
// These bounds must be each year basis column's own true outer extreme,
// NOT app.js's 2016/2026 default - a previous version of this code used
// 2016/2025 here (app.js's own slider bounds at the time), on the mistaken
// assumption that the data itself didn't extend outside that range. It
// does, for BOTH bases: year_built (YEARBUILT) is a home's *construction*
// year, unrelated to when it was evaluated - existing-home (D/E)
// evaluations routinely cover housing stock built decades or over a
// century before NRCan's own program existed (confirmed in the real data:
// values as far back as 1841). year_entry (ENTRYDATE's year) is less
// extreme but still has stray pre-2016 values (confirmed: entries as far
// back as 1991). With the old bounds, app.js's own default (year_min=2016,
// year_max=2026) was wrongly classified as "not restrictive" (2016 isn't >
// 2016; 2026 isn't < 2025), so yearRangeClause was skipped entirely and
// every "by year" fast-path query - which is to say nearly every chart on
// the site, since this is the default, most-loaded view - returned every
// distinct year on record instead of just 2016-2026, visibly breaking any
// chart with many bars/segments (a 100%-stacked chart renders 260+
// slivers instead of ~11 bars, reading as a single solid blob). Using each
// column's own true, data-driven extreme here instead of app.js's default
// means that default is always "restrictive" relative to it, so
// yearRangeClause is always applied, even in the common default case -
// narrowing the fast path's summary-table read to the intended range
// without giving up the fast path itself. A generously wide fixed bound
// (rather than a precise per-basis one) is deliberate: there's no
// correctness cost to using a wider true range than strictly necessary,
// only a vanishingly small one to "restrictive" classification overhead,
// so one constant pair safely covers both bases without needing to track
// each one's exact empirical extreme as more data is added.
const DATA_MIN_YEAR = 1600;
const DATA_MAX_YEAR = 2100;

interface FastPathEligibility {
  eligible: boolean; // false => always fall through to the direct query
  provinceValue: string | null; // null => the nationwide __ALL__ rollup row
  evalTypeValue: string | null; // null => the all-eval-types __ALL__ rollup row
  yearBasis: YearBasis;
  yearMin: number | null; // non-null only when it actually restricts the range
  yearMax: number | null;
  // app.js's fetchCategoryByYear adds exactly one of these on top of
  // province/eval_type/year when it fetches a single category's by-year
  // counts (e.g. step_achieved=3) - value is pre-converted to match
  // ALLOWED_FILTERS' declared type (number vs string) so it compares
  // correctly against agg_by_year_category's untyped (CTAS/UNION ALL)
  // dimension_value column.
  categoryFilter: { dim: string; value: string | number } | null;
}
const NOT_ELIGIBLE: FastPathEligibility = {
  eligible: false,
  provinceValue: null,
  evalTypeValue: null,
  yearBasis: "year_built",
  yearMin: null,
  yearMax: null,
  categoryFilter: null,
};

// Any filter other than province/eval_type/year_min/year_max/year_basis/one
// category dimension (building_type, city, ...) always falls through - the
// summary tables have no breakdown for those. province and eval_type are
// the two filters app.js's own views apply (province=BC by default; eval_type
// when the "Evaluation type" dropdown narrows to new construction vs.
// existing homes) - both have their own '__ALL__' rollup row in every
// summary table precisely so filtering by either one still hits the fast
// path. A single category-dimension filter is what fetchCategoryByYear's
// per-value calls add - handled specially rather than disqualifying the
// fast path.
function classifyFilters(params: URLSearchParams): FastPathEligibility {
  let provinceValue: string | null = null;
  let evalTypeValue: string | null = null;
  let categoryFilter: { dim: string; value: string | number } | null = null;
  const yearBasis = yearBasisColumn(params);
  for (const key of Object.keys(ALLOWED_FILTERS)) {
    const raw = params.get(key);
    if (raw === null || raw === "") continue;
    if (key === "province") {
      provinceValue = raw;
      continue;
    }
    if (key === "eval_type") {
      evalTypeValue = raw;
      continue;
    }
    if (CATEGORY_DIMS.has(key)) {
      if (categoryFilter !== null) return NOT_ELIGIBLE; // two at once - not a pattern app.js produces
      const spec = ALLOWED_FILTERS[key];
      const value = spec.type === "number" ? Number(raw) : raw;
      if (spec.type === "number" && Number.isNaN(value)) return NOT_ELIGIBLE;
      categoryFilter = { dim: key, value };
      continue;
    }
    return NOT_ELIGIBLE;
  }
  const parseRestrictiveYear = (raw: string | null, bound: number, cmp: (n: number, b: number) => boolean) => {
    if (raw === null || raw === "") return null;
    const n = Number(raw);
    return !Number.isNaN(n) && cmp(n, bound) ? n : null;
  };
  const yearMin = parseRestrictiveYear(params.get("year_min"), DATA_MIN_YEAR, (n, b) => n > b);
  const yearMax = parseRestrictiveYear(params.get("year_max"), DATA_MAX_YEAR, (n, b) => n < b);
  return { eligible: true, provinceValue, evalTypeValue, yearBasis, yearMin, yearMax, categoryFilter };
}

export default async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== "GET") {
    return json({ error: "GET only" }, { status: 405 });
  }

  const url = Netlify.env.get("TURSO_DATABASE_URL");
  const authToken = Netlify.env.get("TURSO_AUTH_TOKEN");
  if (!url || !authToken) {
    return json(
      { error: "TURSO_DATABASE_URL / TURSO_AUTH_TOKEN not configured" },
      { status: 500 },
    );
  }

  const params = new URL(req.url).searchParams;
  const mode = params.get("mode") === "aggregate" ? "aggregate" : "rows";

  // Widened to allow null (not just string | number): the outlier-filter
  // fence below can splice metricArgs - which, for ghgs_custom/ghgi_custom,
  // may contain a null ef_elec override - into this same array.
  let where: string, args: (string | number | null)[];
  try {
    ({ where, args } = buildWhere(params));
  } catch (err) {
    return json({ error: (err as Error).message }, { status: 400 });
  }

  const isLocalFile = url.startsWith("file:");
  const runQuery = async (): Promise<Response> => {
  const createClient = await getCreateClient(url);
  const client = isLocalFile ? (localClient ??= createClient({ url, authToken })) : createClient({ url, authToken });

  try {
    if (mode === "aggregate") {
      const groupBy = params.get("group_by");
      const metric = params.get("metric") || "ghg_kg";
      // "Statistic: median" (app.js's stat filter) has no precomputed home -
      // agg_by_year/agg_by_province/agg_by_category only store avg/min/max,
      // not a percentile, so a median request always takes the slow,
      // direct-query path below (see the stat === "median" branch), never
      // the summary-table fast path, regardless of how narrow its filters
      // otherwise are.
      const stat = params.get("stat") === "median" ? "median" : "mean";
      if (groupBy && !ALLOWED_GROUP_BY.has(groupBy)) {
        return json({ error: `group_by not allowed: ${groupBy}` }, { status: 400 });
      }

      // The live outlier-filter dropdown (app.js) needs this request's own
      // raw per-home values to compute and apply its fence - agg_by_year/
      // agg_by_province/agg_by_category only store already-reduced avg/min/
      // max, with no way to retroactively exclude rows from them - so it
      // forces the slow, direct-query path too, same as stat === "median".
      const outlierFilterParam = params.get("outlier_filter");
      const outlierK = outlierFilterParam ? OUTLIER_K[outlierFilterParam] : undefined;
      const outlierActive = outlierK !== undefined && OUTLIER_ELIGIBLE_METRICS.has(metric);

      // Unfiltered requests, requests filtered to a single province
      // (app.js's own default view), and/or a year range narrower than the
      // full 2016-2025 span, for a combination one of the summary tables
      // covers, skip the direct query entirely - see tryFastAggregate above.
      const elig = classifyFilters(params);
      if (stat === "mean" && elig.eligible && !outlierActive) {
        // A schema mismatch between this code and whatever the summary
        // tables actually look like right now (e.g. mid-rebuild, or a
        // column added here but not yet rebuilt into Turso) must not turn
        // into a 500 for what is otherwise a perfectly answerable request -
        // fall through to the slow-but-always-correct direct query instead.
        let fast = null;
        try {
          fast = await tryFastAggregate(client, groupBy, metric, params, elig);
        } catch (err) {
          console.warn("fast aggregate path failed, falling back to direct query:", (err as Error).message);
        }
        if (fast) return json(fast);
      }

      // "ghgs_custom" / "ghgi_custom" recompute GHGs (or GHGs/area) from the
      // per-fuel energy-in-GJ columns using a caller-supplied emissions-factor
      // set (ef_elec/ef_gas/ef_propane/ef_oil, kg CO2e/GJ; electricity
      // defaults to each row's own province, the rest to the BCBC values, if
      // omitted) instead of reading the fixed ghgs_nrcan/ghgi columns - lets
      // a dashboard user try their own factors live.
      let metricExpr: string;
      let metricArgs: (string | number | null)[] = [];
      if (metric === "ghgs_custom" || metric === "ghgi_custom") {
        const built = buildCustomGhgExpr(params, metric === "ghgi_custom");
        metricExpr = built.expr;
        metricArgs = built.args;
      } else if (PER_AREA_METRICS[metric]) {
        metricExpr = perAreaExpr(PER_AREA_METRICS[metric]);
      } else if (FIREPLACE_METRICS[metric]) {
        metricExpr = FIREPLACE_METRICS[metric];
      } else if (metric === "HEATEDFLOORAREA") {
        // The "Heated Floor Area" chart's own display metric - average/min/
        // max effective_floor_area (see add_stepcode_columns.py), not the
        // raw column, so the ~310k rows whose HEATEDFLOORAREA is a
        // missing-data sentinel don't drag this chart's average down. Most
        // metric=HEATEDFLOORAREA requests never reach this line at all -
        // they're answered by tryFastAggregate's precomputed summary tables
        // instead, which source the same effective_floor_area column (see
        // build_summary_tables.py) - this is only the slow-path fallback.
        metricExpr = `"effective_floor_area"`;
      } else if (ALLOWED_METRICS.has(metric)) {
        metricExpr = `"${metric}"`;
      } else {
        return json({ error: `metric not allowed: ${metric}` }, { status: 400 });
      }

      // Reassigning the outer where/args here (both declared with `let`
      // above) means every path below - the mean query's SELECT/WHERE and
      // the median query's own nullGuard/combinedWhere, which both start
      // from these two - picks up the fence with no further changes: its
      // bound args (and metricExpr's own placeholders, needed again since
      // the fence clause embeds another copy of metricExpr) are prepended
      // in exactly the left-to-right order they appear in the SQL text.
      if (outlierActive) {
        const fence = await computeOutlierFence(client, metricExpr, metricArgs, where, args, outlierK!);
        if (fence) {
          const fenceClause = `(${metricExpr}) BETWEEN ? AND ?`;
          where = where ? `${where} AND ${fenceClause}` : `WHERE ${fenceClause}`;
          args = [...args, ...metricArgs, fence.lo, fence.hi];
        }
      }

      const selectGroup = groupBy ? `${groupBySql(groupBy)} AS group_value,` : "";

      if (stat === "median") {
        // No covering index makes an exact per-group median computable from
        // sums the way AVG is, so this always reads every matching row's
        // metric value - the same "slow but correct" cost tryFastAggregate's
        // own comment describes for an uncovered AVG, just with a sort
        // added on top. min_value/max_value are deliberately NULL here
        // (unused by app.js for this call shape; MIN/MAX of only the middle
        // rank(s) would be meaningless) so the response shape still matches
        // the mean path's (group_value, n, avg_value, min_value, max_value)
        // exactly - app.js's chart code reads avg_value either way and never
        // has to know which statistic actually produced it.
        //
        // Written as nested subqueries rather than a WITH ... AS (...) CTE
        // on purpose: production traffic goes through a read-only reverse
        // proxy (see readonly_proxy.py on the self-hosted sqld box) that
        // only forwards statements starting with the literal word SELECT,
        // to stop a leaked token from writing/dropping anything - a CTE
        // starts with WITH and was being rejected with a 403, breaking every
        // chart under the "Median" statistic toggle. A nested subquery is
        // the same query, still a single read-only SELECT.
        const partitionClause = groupBy ? "PARTITION BY group_value " : "";
        const nullGuard = `(${metricExpr}) IS NOT NULL`;
        const combinedWhere = where ? `${where} AND ${nullGuard}` : `WHERE ${nullGuard}`;
        const sql = `
          SELECT ${groupBy ? "group_value," : ""}
                 MAX(cnt) AS n,
                 AVG(val) AS avg_value,
                 NULL AS min_value,
                 NULL AS max_value
          FROM (
            SELECT ${groupBy ? "group_value," : ""} val,
                   ROW_NUMBER() OVER (${partitionClause}ORDER BY val) AS rn,
                   COUNT(*) OVER (${partitionClause}) AS cnt
            FROM (
              SELECT ${selectGroup} (${metricExpr}) AS val
              FROM national_homes
              ${combinedWhere}
            )
          )
          WHERE rn IN ((cnt + 1) / 2, (cnt + 2) / 2)
          ${groupBy ? "GROUP BY group_value" : ""}
          ORDER BY ${groupBy ? "group_value" : "n"}
          LIMIT 1000
        `;
        // metricExpr's "?"s appear twice in the SQL text above (once in
        // base's SELECT, once in the null guard tacked onto WHERE, in that
        // order) - args must line up the same way.
        const result = await client.execute({
          sql,
          args: [...metricArgs, ...args, ...metricArgs],
        });
        return json(result.rows);
      }

      const groupClause = groupBy ? `GROUP BY ${groupBySql(groupBy)}` : "";
      const sql = `
        SELECT ${selectGroup}
               COUNT(*) AS n,
               AVG(${metricExpr}) AS avg_value,
               MIN(${metricExpr}) AS min_value,
               MAX(${metricExpr}) AS max_value
        FROM national_homes
        ${where}
        ${groupClause}
        ORDER BY ${groupBy ? "group_value" : "n"}
        LIMIT 1000
      `;
      // metricExpr's own "?"s appear three times (AVG/MIN/MAX), each needing
      // the same args repeated, and all come before the WHERE clause's "?"s
      // in the final SQL text.
      const result = await client.execute({
        sql,
        args: [...metricArgs, ...metricArgs, ...metricArgs, ...args],
      });
      return json(result.rows);
    }

    const limit = Math.min(Number(params.get("limit")) || DEFAULT_ROWS, MAX_ROWS);
    const offset = Math.max(Number(params.get("offset")) || 0, 0);
    // Always compute ghgs_effective/ghgi_effective in SQL (same expression
    // mode=aggregate's ghgs_custom/ghgi_custom use) rather than leaving the
    // caller to recompute GHGs client-side from the raw energy columns - so
    // a row returned here (and anything built from it later, e.g. an Excel
    // export honouring the dashboard's current filters/factors) always
    // reflects whatever emissions factors are active with no separate,
    // duplicated client-side math to keep in sync. With no ef_* params at
    // all, these reproduce ghgs_nrcan/ghgi exactly.
    const ghgsBuilt = buildCustomGhgExpr(params, false);
    const ghgiBuilt = buildCustomGhgExpr(params, true);
    const sql = `
      SELECT ${ROW_COLUMNS.map((c) => `"${c}"`).join(", ")},
             ${ghgsBuilt.expr} AS ghgs_effective,
             ${ghgiBuilt.expr} AS ghgi_effective
      FROM national_homes
      ${where}
      LIMIT ? OFFSET ?
    `;
    const result = await client.execute({
      sql,
      args: [...ghgsBuilt.args, ...ghgiBuilt.args, ...args, limit, offset],
    });
    return json(result.rows);
  } catch (err) {
    return json({ error: (err as Error).message }, { status: 500 });
  } finally {
    if (!isLocalFile) client.close();
  }
  };

  return isLocalFile ? runLocalSerialized(runQuery) : runQuery();
};
