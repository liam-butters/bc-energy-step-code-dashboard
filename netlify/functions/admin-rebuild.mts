// TEMPORARY, one-time maintenance endpoint: rebuilds the fast-path summary
// tables (agg_by_year, agg_by_province, agg_by_category, agg_by_year_category)
// directly against the live Turso database, step by step (one HTTP call per
// step, kept small enough to finish well inside Netlify's function timeout).
// Mirrors build_summary_tables.py's logic exactly, but against
// national_homes on Turso instead of the local national.db, and using real
// staging tables (dropped at the end) instead of TEMP tables, since each
// request is a fresh connection. DELETE THIS FILE once the rebuild is
// verified - it is a destructive admin endpoint and has no business staying
// deployed.
// Same dynamic resolution as query.mts - lets this be dry-run tested
// locally (file:./national.db) before ever touching the real Turso
// database, which is what it's actually for once deployed.
async function getCreateClient(url: string) {
  return url.startsWith("file:")
    ? (await import("@libsql/client")).createClient
    : (await import("@libsql/client/web")).createClient;
}

// Same local-only workaround as query.mts: the native local-file binding
// crashes both under concurrent access and after enough repeated
// open/close cycles, so reuse one connection and serialize every query
// against it. Only matters for the local file: dry run; the real deployed
// target is always remote Turso over HTTPS, which has neither problem, so
// this never changes production behaviour.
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

// Not a real secret - just enough to keep this from being triggered by
// accident while it's briefly deployed.
const GATE = "rebuild-2026-12-nrcan-9f3a1c";

const YEAR_METRICS: [string, string][] = [
  ["HEATEDFLOORAREA", "heatedfloorarea"],
  ["rounded_ach", "rounded_ach"],
  ["NLA", "nla"],
  ["calculated_nlr", "calculated_nlr"],
  ["calculated_meui", "calculated_meui"],
  ["calculated_meui_pct_improvement", "calculated_meui_pct_improvement"],
  ["calculated_tedi", "calculated_tedi"],
  ["calculated_tedi_pct_imp", "calculated_tedi_pct_imp"],
  ["ghg_kg", "ghg_kg"],
  ["calculated_ghgi", "calculated_ghgi"],
];
const PROVINCE_METRICS: [string, string][] = [
  ["ghg_kg", "ghg_kg"],
  ["calculated_ghgi", "calculated_ghgi"],
  ["calculated_meui", "calculated_meui"],
  ["calculated_tedi", "calculated_tedi"],
  ["rounded_ach", "rounded_ach"],
  ["HEATEDFLOORAREA", "heatedfloorarea"],
  ["step_achieved", "step_achieved"],
];
const CATEGORY_DIMS = [
  "step_achieved", "ach_step", "meui_step_achieved", "tedi_step_achieved", "el_achieved",
  "has_gas", "has_heat_pump", "has_cooling", "primary_heating_system", "primary_space_heating_fuel",
];
const YEAR_BASES = ["year_built", "year_entry"];
const ALL = "__ALL__";

export default async (req: Request) => {
  const params = new URL(req.url).searchParams;
  if (params.get("gate") !== GATE) {
    return json({ error: "nope" }, 404);
  }
  const url = Netlify.env.get("TURSO_DATABASE_URL");
  const authToken = Netlify.env.get("TURSO_AUTH_TOKEN");
  if (!url || !authToken) return json({ error: "no creds" }, 500);

  const isLocalFile = url.startsWith("file:");
  const createClient = await getCreateClient(url);
  const client = isLocalFile ? (localClient ??= createClient({ url, authToken })) : createClient({ url, authToken });
  const step = params.get("step");
  const log: string[] = [];
  const exec = async (sql: string) => {
    log.push(sql.slice(0, 80).replace(/\s+/g, " "));
    await client.execute(sql);
  };

  try {
    switch (step) {
      case "drop_old": {
        for (const t of [
          "agg_by_year", "agg_by_province", "agg_by_category", "agg_by_year_category",
          "staging_year_metrics", "staging_province_metrics", "staging_cat_flat",
        ]) {
          await exec(`DROP TABLE IF EXISTS ${t}`);
        }
        break;
      }

      case "stage_year": {
        await exec("DROP TABLE IF EXISTS staging_year_metrics");
        const cols = YEAR_METRICS.map(([c]) => c).join(", ");
        await exec(`
          CREATE TABLE staging_year_metrics AS
          SELECT year_built, year_entry, PROVINCE AS province, eval_type,
                 ${cols}, energy_elec_gj, energy_gas_gj, energy_propane_gj,
                 energy_oil_gj, elec_ef_default_gj
          FROM national_homes
          WHERE PROVINCE IS NOT NULL AND PROVINCE != ''
        `);
        break;
      }

      case "build_year": {
        const metricSelect = YEAR_METRICS.map(([c]) => c).join(", ");
        const createCols = YEAR_METRICS.map(([, s]) => `"avg_${s}" REAL, "min_${s}" REAL, "max_${s}" REAL`).join(", ");
        const aggCols = YEAR_METRICS.map(([c, s]) => `AVG(${c}) AS "avg_${s}", MIN(${c}) AS "min_${s}", MAX(${c}) AS "max_${s}"`).join(", ");
        await exec(`
          CREATE TABLE agg_by_year (
            year_basis TEXT NOT NULL, group_value INTEGER, province TEXT NOT NULL,
            eval_type TEXT NOT NULL, n INTEGER NOT NULL,
            ${createCols},
            sum_energy_elec_gj REAL, sum_energy_gas_gj REAL, sum_energy_propane_gj REAL,
            sum_energy_oil_gj REAL, sum_default_elec_ghgs REAL
          )
        `);
        for (const basis of YEAR_BASES) {
          const branches: string[] = [];
          for (const provExpr of ["province", `'${ALL}'`]) {
            for (const etExpr of ["eval_type", `'${ALL}'`]) {
              branches.push(
                `SELECT ${basis} AS group_value, ${provExpr} AS province, ${etExpr} AS eval_type, ` +
                `${metricSelect}, energy_elec_gj, energy_gas_gj, energy_propane_gj, energy_oil_gj, ` +
                `elec_ef_default_gj FROM staging_year_metrics`,
              );
            }
          }
          await exec(`
            INSERT INTO agg_by_year
            SELECT '${basis}' AS year_basis, group_value, province, eval_type, COUNT(*) AS n,
                   ${aggCols},
                   SUM(energy_elec_gj), SUM(energy_gas_gj), SUM(energy_propane_gj), SUM(energy_oil_gj),
                   SUM(energy_elec_gj * elec_ef_default_gj)
            FROM (${branches.join(" UNION ALL ")})
            GROUP BY group_value, province, eval_type
          `);
        }
        await exec("CREATE INDEX idx_agg_year_lookup ON agg_by_year(year_basis, province, eval_type, group_value)");
        break;
      }

      case "stage_province": {
        await exec("DROP TABLE IF EXISTS staging_province_metrics");
        const cols = PROVINCE_METRICS.map(([c]) => c).join(", ");
        await exec(`
          CREATE TABLE staging_province_metrics AS
          SELECT PROVINCE AS province, eval_type, ${cols}
          FROM national_homes
          WHERE PROVINCE IS NOT NULL AND PROVINCE != ''
        `);
        break;
      }

      case "build_province": {
        const cols = PROVINCE_METRICS.map(([c]) => c).join(", ");
        const createCols = PROVINCE_METRICS.map(([, s]) => `"avg_${s}" REAL, "min_${s}" REAL, "max_${s}" REAL`).join(", ");
        const aggCols = PROVINCE_METRICS.map(([c, s]) => `AVG(${c}) AS "avg_${s}", MIN(${c}) AS "min_${s}", MAX(${c}) AS "max_${s}"`).join(", ");
        await exec(`CREATE TABLE agg_by_province (province TEXT NOT NULL, eval_type TEXT NOT NULL, n INTEGER NOT NULL, ${createCols})`);
        const branches: string[] = [];
        for (const etExpr of ["eval_type", `'${ALL}'`]) {
          branches.push(`SELECT province, ${etExpr} AS eval_type, ${cols} FROM staging_province_metrics`);
        }
        await exec(`
          INSERT INTO agg_by_province
          SELECT province, eval_type, COUNT(*) AS n, ${aggCols}
          FROM (${branches.join(" UNION ALL ")})
          GROUP BY province, eval_type
        `);
        await exec("CREATE INDEX idx_agg_province_lookup ON agg_by_province(province, eval_type)");
        break;
      }

      case "stage_cat": {
        const dim = params.get("dim");
        if (!dim || !CATEGORY_DIMS.includes(dim)) return json({ error: "bad dim" }, 400);
        await exec(`
          CREATE TABLE IF NOT EXISTS staging_cat_flat (
            dimension_name TEXT, dimension_value, year_built INTEGER, year_entry INTEGER,
            province TEXT, eval_type TEXT, heatedfloorarea REAL
          )
        `);
        await exec(`
          INSERT INTO staging_cat_flat
          SELECT '${dim}', ${dim}, year_built, year_entry, PROVINCE, eval_type, HEATEDFLOORAREA
          FROM national_homes
          WHERE ${dim} IS NOT NULL AND PROVINCE IS NOT NULL AND PROVINCE != ''
        `);
        break;
      }

      case "build_category": {
        await exec(`
          CREATE TABLE agg_by_category (
            dimension_name TEXT NOT NULL, dimension_value, province TEXT NOT NULL,
            eval_type TEXT NOT NULL, n INTEGER NOT NULL,
            avg_heatedfloorarea REAL, min_heatedfloorarea REAL, max_heatedfloorarea REAL
          )
        `);
        const branches: string[] = [];
        for (const provExpr of ["province", `'${ALL}'`]) {
          for (const etExpr of ["eval_type", `'${ALL}'`]) {
            branches.push(
              `SELECT dimension_name, dimension_value, ${provExpr} AS province, ${etExpr} AS eval_type, ` +
              `heatedfloorarea FROM staging_cat_flat`,
            );
          }
        }
        await exec(`
          INSERT INTO agg_by_category
          SELECT dimension_name, dimension_value, province, eval_type, COUNT(*) AS n,
                 AVG(heatedfloorarea), MIN(heatedfloorarea), MAX(heatedfloorarea)
          FROM (${branches.join(" UNION ALL ")})
          GROUP BY dimension_name, dimension_value, province, eval_type
        `);
        await exec("CREATE INDEX idx_agg_category_lookup ON agg_by_category(dimension_name, province, eval_type)");
        break;
      }

      case "build_year_category": {
        await exec(`
          CREATE TABLE agg_by_year_category (
            dimension_name TEXT NOT NULL, dimension_value, province TEXT NOT NULL,
            eval_type TEXT NOT NULL, year_basis TEXT NOT NULL, group_value INTEGER, n INTEGER NOT NULL
          )
        `);
        for (const basis of YEAR_BASES) {
          const branches: string[] = [];
          for (const provExpr of ["province", `'${ALL}'`]) {
            for (const etExpr of ["eval_type", `'${ALL}'`]) {
              branches.push(
                `SELECT dimension_name, dimension_value, ${provExpr} AS province, ${etExpr} AS eval_type, ` +
                `${basis} AS group_value FROM staging_cat_flat`,
              );
            }
          }
          await exec(`
            INSERT INTO agg_by_year_category
            SELECT dimension_name, dimension_value, province, eval_type, '${basis}' AS year_basis,
                   group_value, COUNT(*) AS n
            FROM (${branches.join(" UNION ALL ")})
            GROUP BY dimension_name, dimension_value, province, eval_type, group_value
          `);
        }
        await exec(`
          CREATE INDEX idx_agg_year_category_lookup
          ON agg_by_year_category(dimension_name, dimension_value, province, eval_type, year_basis)
        `);
        break;
      }

      case "cleanup": {
        for (const t of ["staging_year_metrics", "staging_province_metrics", "staging_cat_flat"]) {
          await exec(`DROP TABLE IF EXISTS ${t}`);
        }
        break;
      }

      case "status": {
        const r = await client.execute("SELECT ts, step, status, detail FROM admin_rebuild_log ORDER BY rowid");
        return json({ log: r.rows });
      }

      case "counts": {
        const out: Record<string, number> = {};
        for (const t of ["agg_by_year", "agg_by_province", "agg_by_category", "agg_by_year_category"]) {
          const r = await client.execute(`SELECT COUNT(*) AS n FROM ${t}`);
          out[t] = Number(r.rows[0].n);
        }
        return json({ counts: out });
      }

      default:
        return json({ error: "unknown step" }, 400);
    }
    return json({ ok: true, step, log });
  } catch (err) {
    return json({ error: (err as Error).message, step, log }, 500);
  } finally {
    if (!isLocalFile) client.close();
  }
};

function json(data: unknown, status = 200) {
  return Response.json(data, { status });
}
