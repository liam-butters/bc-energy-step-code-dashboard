// Generic, safe read-only query endpoint over the `national_homes` table in
// Turso (libSQL). Every identifier (column name) that ends up in SQL comes
// only from the allowlists below, never from the request; every value comes
// in as a bound parameter, never string-interpolated.
//
// Imports from '@libsql/client/web' (not the bare '@libsql/client' package)
// because that's the pure-JS/fetch transport with no native binary - the
// bare package's CJS `require()` path always resolves to the native Node
// build regardless of platform, which fails to load on Netlify's Linux
// functions runtime when installed from Windows (Cannot find module
// '@libsql/linux-x64-gnu').
import { createClient } from "@libsql/client/web";

// query-string param -> { column, type }. Only these can be filtered on.
const ALLOWED_FILTERS: Record<string, { column: string; type: "string" | "number"; op?: string }> = {
  province: { column: "PROVINCE", type: "string" },
  eval_type: { column: "eval_type", type: "string" },
  year: { column: "source_year", type: "number" },
  year_min: { column: "source_year", type: "number", op: ">=" },
  year_max: { column: "source_year", type: "number", op: "<=" },
  building_type: { column: "BUILDINGTYPE", type: "string" },
  house_type: { column: "house_type", type: "string" },
  city: { column: "city", type: "string" },
  climate_zone: { column: "climate_zone", type: "number" },
  has_gas: { column: "has_gas", type: "string" },
  has_heat_pump: { column: "has_heat_pump", type: "string" },
  primary_heating_system: { column: "primary_heating_system", type: "string" },
  step_achieved: { column: "step_achieved", type: "number" },
};

// Columns that may be used as a GROUP BY dimension.
const ALLOWED_GROUP_BY = new Set([
  "PROVINCE", "eval_type", "source_year", "BUILDINGTYPE", "house_type",
  "city", "climate_zone", "has_gas", "has_heat_pump", "has_cooling", "is_dual_fuel",
  "primary_heating_system", "primary_space_heating_fuel", "step_achieved",
  "tedi_size_bucket", "ach_step", "meui_step_achieved", "tedi_step_achieved",
  "el_achieved",
]);

// Numeric columns that may be averaged/aggregated.
const ALLOWED_METRICS = new Set([
  "ghg_kg", "ghgs_stepcode", "ghgs_nrcan", "calculated_ghgi", "calculated_meui", "MEUI", "calculated_tedi", "TEDI",
  "rounded_ach", "calculated_nlr", "NLA", "calculated_meui_pct_improvement",
  "calculated_tedi_pct_imp", "step_achieved", "HEATEDFLOORAREA", "FLOORAREA",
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
  "fsa", "source_year", "year_built", "BUILDINGTYPE", "house_type",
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
    expr = `(${expr} / NULLIF(COALESCE(NULLIF("HEATEDFLOORAREA", 0), NULLIF("FLOORAREA", 0)), 0))`;
  }
  return { expr, args };
}

// mode=aggregate fast path. national_homes is 2.4M rows x 220 columns;
// AVG/MIN/MAX over any column not covered by a covering index forces
// SQLite to fetch the full wide row for every matching record (measured:
// ~60s for a 189k-row single-province AVG with only the group column
// indexed, vs ~19ms once a 2-column covering index exists). Indexing every
// metric x group_by combination the dashboard uses would cost a few hundred
// MB and ~24M extra rows-written (each full-table index build writes one
// row per table row) - both scarce on Turso's free/low tiers - so instead
// these three tiny pre-aggregated tables cover every *unfiltered*
// group_by/metric combination app.js actually requests, rebuilt from
// scratch (a handful of rows written, not millions) alongside the rest of
// the pipeline at each twice-yearly data refresh - see build_national.py /
// add_stepcode_columns.py, which must create agg_by_year, agg_by_province
// and agg_by_category after any national_homes rebuild. A *filtered*
// request, or any group_by/metric pair not covered here, falls through to
// the direct query below unchanged (slow, but correct, and rare relative to
// the default unfiltered dashboard load this exists to fix).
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
) {
  const result = await client.execute(
    `SELECT "${keyCol}" AS group_value, n, avg_${suffix} AS avg_value, min_${suffix} AS min_value, max_${suffix} AS max_value ` +
      `FROM ${table} ORDER BY group_value`,
  );
  return result.rows;
}

// agg_by_year is keyed by (source_year, PROVINCE), with PROVINCE =
// '__ALL__' holding the nationwide rollup row for each year (alongside the
// one row per real province) - lets a single-province filter (province=BC,
// the dashboard's own default) hit this table too, not just the fully
// unfiltered case. agg_by_category is keyed the same way (dimension_name,
// dimension_value, PROVINCE).
const ALL_PROVINCES_KEY = "__ALL__";

// Optionally restricts to a year range - agg_by_year has one row per
// (source_year, PROVINCE), so narrowing which years come back is just a
// plain filter on rows that are each already a complete, correct
// per-year aggregate; it doesn't change any of their values.
function yearRangeClause(elig: FastPathEligibility): { clause: string; args: number[] } {
  const parts: string[] = [];
  const args: number[] = [];
  if (elig.yearMin !== null) {
    parts.push("source_year >= ?");
    args.push(elig.yearMin);
  }
  if (elig.yearMax !== null) {
    parts.push("source_year <= ?");
    args.push(elig.yearMax);
  }
  return { clause: parts.length ? ` AND ${parts.join(" AND ")}` : "", args };
}

async function fetchYearMetric(client: ReturnType<typeof createClient>, suffix: string, elig: FastPathEligibility) {
  const { clause, args: yearArgs } = yearRangeClause(elig);
  const result = await client.execute({
    sql:
      `SELECT source_year AS group_value, n, avg_${suffix} AS avg_value, min_${suffix} AS min_value, max_${suffix} AS max_value ` +
      `FROM agg_by_year WHERE PROVINCE = ?${clause} ORDER BY group_value`,
    args: [elig.provinceValue ?? ALL_PROVINCES_KEY, ...yearArgs],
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
  // agg_by_province/agg_by_category have no year breakdown at all - a
  // restrictive year range can only be honoured when grouping by
  // source_year itself (handled below via yearRangeClause).
  const yearRestricted = elig.yearMin !== null || elig.yearMax !== null;

  // Category discovery: app.js's fetchCategoryByYear always asks for
  // metric=HEATEDFLOORAREA when discovering the distinct values under one
  // of the 10 category dimensions (the per-category-by-year breakdown that
  // follows is a *filtered* source_year query per value, which isn't
  // covered here and falls back to the slow path).
  if (groupBy && CATEGORY_DIMS.has(groupBy) && metric === "HEATEDFLOORAREA") {
    if (yearRestricted) return null;
    const result = await client.execute({
      sql:
        "SELECT dimension_value AS group_value, n, avg_heatedfloorarea AS avg_value, " +
        "min_heatedfloorarea AS min_value, max_heatedfloorarea AS max_value " +
        "FROM agg_by_category WHERE dimension_name = ? AND PROVINCE = ? ORDER BY group_value",
      args: [groupBy, provinceKey],
    });
    return result.rows;
  }

  if (groupBy === "PROVINCE") {
    // agg_by_province is nationwide-only (one row per real province, no
    // __ALL__ rollup) - only usable with no province filter and no year
    // restriction; a province filter here would be a degenerate "group by
    // province, filtered to one province" request app.js never makes.
    if (elig.provinceValue !== null || yearRestricted) return null;
    const suffix = PROVINCE_METRIC_COLS[metric];
    if (!suffix) return null;
    return fetchSimpleMetric(client, "agg_by_province", "PROVINCE", suffix);
  }

  if (groupBy !== "source_year") return null;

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
    // so this stays exact even for the PROVINCE='__ALL__' rollup row, which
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
        "SELECT source_year AS group_value, n, " +
        `((${elecExpr}) + sum_energy_gas_gj * ? + sum_energy_propane_gj * ? + sum_energy_oil_gj * ?) / n AS avg_value, ` +
        "NULL AS min_value, NULL AS max_value " +
        `FROM agg_by_year WHERE PROVINCE = ?${yearClause} ORDER BY group_value`,
      args: [...elecArgs, ef.gas, ef.propane, ef.oil, provinceKey, ...yearArgs],
    });
    return result.rows;
  }

  const suffix = YEAR_METRIC_COLS[metric];
  if (!suffix) return null;
  return fetchYearMetric(client, suffix, elig);
}

const MAX_ROWS = 500;
const DEFAULT_ROWS = 100;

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
    clauses.push(`"${spec.column}" ${op} ?`);
    args.push(value);
  }
  return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", args };
}

// The dashboard's actual data spans 2016-2025. app.js's currentFilters()
// unconditionally sends year_min/year_max on *every* request (its own
// "full range" default is 2016/2026 - see MIN_YEAR/MAX_YEAR in
// netlify-public/app.js), so treating any year_min/year_max as "a filter
// is active" would send every real request to the slow path, including
// the unfiltered default view this whole fast path exists for. Only a
// year_min/year_max that actually narrows below the full data range counts
// as restrictive.
const DATA_MIN_YEAR = 2016;
const DATA_MAX_YEAR = 2025;

interface FastPathEligibility {
  eligible: boolean; // false => always fall through to the direct query
  provinceValue: string | null; // null => the nationwide __ALL__ rollup row
  yearMin: number | null; // non-null only when it actually restricts the range
  yearMax: number | null;
}
const NOT_ELIGIBLE: FastPathEligibility = { eligible: false, provinceValue: null, yearMin: null, yearMax: null };

// Any filter other than province/year_min/year_max (building_type, city,
// has_gas, ...) always falls through - the summary tables have no
// breakdown for those dimensions. province is the one filter app.js's own
// default view applies (province=BC), so it's handled specially rather
// than disqualifying the fast path.
function classifyFilters(params: URLSearchParams): FastPathEligibility {
  let provinceValue: string | null = null;
  for (const key of Object.keys(ALLOWED_FILTERS)) {
    const raw = params.get(key);
    if (raw === null || raw === "") continue;
    if (key === "province") {
      provinceValue = raw;
      continue;
    }
    if (key === "year_min" || key === "year_max") continue;
    return NOT_ELIGIBLE;
  }
  const parseRestrictiveYear = (raw: string | null, bound: number, cmp: (n: number, b: number) => boolean) => {
    if (raw === null || raw === "") return null;
    const n = Number(raw);
    return !Number.isNaN(n) && cmp(n, bound) ? n : null;
  };
  const yearMin = parseRestrictiveYear(params.get("year_min"), DATA_MIN_YEAR, (n, b) => n > b);
  const yearMax = parseRestrictiveYear(params.get("year_max"), DATA_MAX_YEAR, (n, b) => n < b);
  return { eligible: true, provinceValue, yearMin, yearMax };
}

export default async (req: Request) => {
  if (req.method !== "GET") {
    return Response.json({ error: "GET only" }, { status: 405 });
  }

  const url = Netlify.env.get("TURSO_DATABASE_URL");
  const authToken = Netlify.env.get("TURSO_AUTH_TOKEN");
  if (!url || !authToken) {
    return Response.json(
      { error: "TURSO_DATABASE_URL / TURSO_AUTH_TOKEN not configured" },
      { status: 500 },
    );
  }

  const params = new URL(req.url).searchParams;
  const mode = params.get("mode") === "aggregate" ? "aggregate" : "rows";

  let where: string, args: (string | number)[];
  try {
    ({ where, args } = buildWhere(params));
  } catch (err) {
    return Response.json({ error: (err as Error).message }, { status: 400 });
  }

  const client = createClient({ url, authToken });

  try {
    if (mode === "aggregate") {
      const groupBy = params.get("group_by");
      const metric = params.get("metric") || "ghg_kg";
      if (groupBy && !ALLOWED_GROUP_BY.has(groupBy)) {
        return Response.json({ error: `group_by not allowed: ${groupBy}` }, { status: 400 });
      }

      // Unfiltered requests, requests filtered to a single province
      // (app.js's own default view), and/or a year range narrower than the
      // full 2016-2025 span, for a combination one of the summary tables
      // covers, skip the direct query entirely - see tryFastAggregate above.
      const elig = classifyFilters(params);
      if (elig.eligible) {
        const fast = await tryFastAggregate(client, groupBy, metric, params, elig);
        if (fast) return Response.json(fast);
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
      } else if (ALLOWED_METRICS.has(metric)) {
        metricExpr = `"${metric}"`;
      } else {
        return Response.json({ error: `metric not allowed: ${metric}` }, { status: 400 });
      }

      const selectGroup = groupBy ? `"${groupBy}" AS group_value,` : "";
      const groupClause = groupBy ? `GROUP BY "${groupBy}"` : "";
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
      return Response.json(result.rows);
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
    return Response.json(result.rows);
  } catch (err) {
    return Response.json({ error: (err as Error).message }, { status: 500 });
  } finally {
    client.close();
  }
};
