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
