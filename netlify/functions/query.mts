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
  "ghg_kg", "ghgs_stepcode", "calculated_meui", "MEUI", "calc_tedi", "TEDI",
  "rounded_ach", "calc_nlr", "NLA", "calculated_meui_pct_improvement",
  "calc_tedi_pct_imp", "step_achieved", "HEATEDFLOORAREA", "FLOORAREA",
]);

// Columns returned for mode=rows. Kept to a sane, documented subset rather
// than `SELECT *` over all 214 raw columns.
const ROW_COLUMNS = [
  "evaluations_id", "eval_type", "eval_type_label", "PROVINCE", "city",
  "fsa", "source_year", "year_built", "BUILDINGTYPE", "house_type",
  "climate_zone", "hdd", "has_gas", "has_heat_pump", "has_cooling",
  "is_dual_fuel", "primary_heating_system", "MEUI", "calculated_meui",
  "TEDI", "calc_tedi", "ghg_kg", "ghgs_stepcode", "rounded_ach",
  "step_achieved", "calculated_meui_pct_improvement", "HEATEDFLOORAREA",
];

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
      if (!ALLOWED_METRICS.has(metric)) {
        return Response.json({ error: `metric not allowed: ${metric}` }, { status: 400 });
      }
      const selectGroup = groupBy ? `"${groupBy}" AS group_value,` : "";
      const groupClause = groupBy ? `GROUP BY "${groupBy}"` : "";
      const sql = `
        SELECT ${selectGroup}
               COUNT(*) AS n,
               AVG("${metric}") AS avg_value,
               MIN("${metric}") AS min_value,
               MAX("${metric}") AS max_value
        FROM national_homes
        ${where}
        ${groupClause}
        ORDER BY ${groupBy ? "group_value" : "n"}
        LIMIT 1000
      `;
      const result = await client.execute({ sql, args });
      return Response.json(result.rows);
    }

    const limit = Math.min(Number(params.get("limit")) || DEFAULT_ROWS, MAX_ROWS);
    const offset = Math.max(Number(params.get("offset")) || 0, 0);
    const sql = `
      SELECT ${ROW_COLUMNS.map((c) => `"${c}"`).join(", ")}
      FROM national_homes
      ${where}
      LIMIT ? OFFSET ?
    `;
    const result = await client.execute({ sql, args: [...args, limit, offset] });
    return Response.json(result.rows);
  } catch (err) {
    return Response.json({ error: (err as Error).message }, { status: 500 });
  } finally {
    client.close();
  }
};
