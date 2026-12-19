// TEMPORARY, one-time maintenance endpoint (background function - up to 15
// min instead of the ~10s sync limit, needed because a full scan of the
// 2.39M-row national_homes table over the network blows past that). Runs
// the entire build_summary_tables.py rebuild in one connection/session
// against the live Turso database, logging progress to admin_rebuild_log
// (polled via admin-rebuild.mts's "status" step, since a background
// function returns no body to the caller). DELETE THIS FILE (and
// admin-rebuild.mts) once the rebuild is verified - these are destructive
// admin endpoints with no business staying deployed.
import type { Config } from "@netlify/functions";
import { createClient } from "@libsql/client/web";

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

// Same gate as admin-rebuild.mts - keeps this from being triggered by
// accident while it's briefly deployed.
const GATE = "rebuild-2026-12-nrcan-9f3a1c";

export default async (req: Request) => {
  if (new URL(req.url).searchParams.get("gate") !== GATE) return;
  const url = Netlify.env.get("TURSO_DATABASE_URL");
  const authToken = Netlify.env.get("TURSO_AUTH_TOKEN");
  if (!url || !authToken) return;

  const client = createClient({ url, authToken });
  const mark = async (step: string, status: "running" | "done" | "error", detail = "") => {
    await client.execute({
      sql: "INSERT INTO admin_rebuild_log (ts, step, status, detail) VALUES (datetime('now'), ?, ?, ?)",
      args: [step, status, detail],
    });
  };

  // A single run easily exceeds the 15-minute background-function budget, so
  // this is resumable: re-triggering (same URL) picks up after the last
  // step the log shows as "done", instead of starting over. Pass &reset=1
  // to force a from-scratch run instead (wipes the log and output tables).
  const forceReset = new URL(req.url).searchParams.get("reset") === "1";
  const done = new Set<string>();
  if (!forceReset) {
    try {
      const r = await client.execute("SELECT step FROM admin_rebuild_log WHERE status = 'done'");
      for (const row of r.rows) done.add(String(row.step));
    } catch {
      // admin_rebuild_log doesn't exist yet - first run, nothing done.
    }
  }
  const skip = (step: string) => done.has(step);

  try {
    await client.execute(`
      CREATE TABLE IF NOT EXISTS admin_rebuild_log (
        ts TEXT, step TEXT, status TEXT, detail TEXT
      )
    `);

    if (!skip("drop_old")) {
      await client.execute("DELETE FROM admin_rebuild_log");
      for (const t of [
        "agg_by_year", "agg_by_province", "agg_by_category", "agg_by_year_category",
        "staging_year_metrics", "staging_province_metrics", "staging_cat_flat",
      ]) {
        await client.execute(`DROP TABLE IF EXISTS ${t}`);
      }
      await mark("drop_old", "done");
    }

    // --- year metrics ---
    if (!skip("stage_year")) {
    await mark("stage_year", "running");
    {
      const cols = YEAR_METRICS.map(([c]) => c).join(", ");
      await client.execute(`
        CREATE TABLE staging_year_metrics AS
        SELECT year_built, year_entry, PROVINCE AS province, eval_type,
               ${cols}, energy_elec_gj, energy_gas_gj, energy_propane_gj,
               energy_oil_gj, elec_ef_default_gj
        FROM national_homes
        WHERE PROVINCE IS NOT NULL AND PROVINCE != ''
      `);
    }
    await mark("stage_year", "done");
    }

    if (!skip("build_year")) {
    await mark("build_year", "running");
    {
      const metricSelect = YEAR_METRICS.map(([c]) => c).join(", ");
      const createCols = YEAR_METRICS.map(([, s]) => `"avg_${s}" REAL, "min_${s}" REAL, "max_${s}" REAL`).join(", ");
      const aggCols = YEAR_METRICS.map(([c, s]) => `AVG(${c}) AS "avg_${s}", MIN(${c}) AS "min_${s}", MAX(${c}) AS "max_${s}"`).join(", ");
      await client.execute("DROP TABLE IF EXISTS agg_by_year");
      await client.execute(`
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
        await client.execute(`
          INSERT INTO agg_by_year
          SELECT '${basis}' AS year_basis, group_value, province, eval_type, COUNT(*) AS n,
                 ${aggCols},
                 SUM(energy_elec_gj), SUM(energy_gas_gj), SUM(energy_propane_gj), SUM(energy_oil_gj),
                 SUM(energy_elec_gj * elec_ef_default_gj)
          FROM (${branches.join(" UNION ALL ")})
          GROUP BY group_value, province, eval_type
        `);
      }
      await client.execute("CREATE INDEX idx_agg_year_lookup ON agg_by_year(year_basis, province, eval_type, group_value)");
    }
    await mark("build_year", "done");
    }

    // --- province metrics ---
    if (!skip("stage_province")) {
    await mark("stage_province", "running");
    {
      const cols = PROVINCE_METRICS.map(([c]) => c).join(", ");
      await client.execute(`
        CREATE TABLE staging_province_metrics AS
        SELECT PROVINCE AS province, eval_type, ${cols}
        FROM national_homes
        WHERE PROVINCE IS NOT NULL AND PROVINCE != ''
      `);
    }
    await mark("stage_province", "done");
    }

    if (!skip("build_province")) {
    await mark("build_province", "running");
    {
      const cols = PROVINCE_METRICS.map(([c]) => c).join(", ");
      const createCols = PROVINCE_METRICS.map(([, s]) => `"avg_${s}" REAL, "min_${s}" REAL, "max_${s}" REAL`).join(", ");
      const aggCols = PROVINCE_METRICS.map(([c, s]) => `AVG(${c}) AS "avg_${s}", MIN(${c}) AS "min_${s}", MAX(${c}) AS "max_${s}"`).join(", ");
      await client.execute("DROP TABLE IF EXISTS agg_by_province");
      await client.execute(`CREATE TABLE agg_by_province (province TEXT NOT NULL, eval_type TEXT NOT NULL, n INTEGER NOT NULL, ${createCols})`);
      const branches: string[] = [];
      for (const etExpr of ["eval_type", `'${ALL}'`]) {
        branches.push(`SELECT province, ${etExpr} AS eval_type, ${cols} FROM staging_province_metrics`);
      }
      await client.execute(`
        INSERT INTO agg_by_province
        SELECT province, eval_type, COUNT(*) AS n, ${aggCols}
        FROM (${branches.join(" UNION ALL ")})
        GROUP BY province, eval_type
      `);
      await client.execute("CREATE INDEX idx_agg_province_lookup ON agg_by_province(province, eval_type)");
    }
    await mark("build_province", "done");
    }

    // --- category dimensions ---
    if (!CATEGORY_DIMS.every((dim) => skip(`stage_cat:${dim}`))) {
      await client.execute(`
        CREATE TABLE IF NOT EXISTS staging_cat_flat (
          dimension_name TEXT, dimension_value, year_built INTEGER, year_entry INTEGER,
          province TEXT, eval_type TEXT, heatedfloorarea REAL
        )
      `);
    }
    for (const dim of CATEGORY_DIMS) {
      if (skip(`stage_cat:${dim}`)) continue;
      await mark(`stage_cat:${dim}`, "running");
      await client.execute(`
        INSERT INTO staging_cat_flat
        SELECT '${dim}', ${dim}, year_built, year_entry, PROVINCE, eval_type, HEATEDFLOORAREA
        FROM national_homes
        WHERE ${dim} IS NOT NULL AND PROVINCE IS NOT NULL AND PROVINCE != ''
      `);
      await mark(`stage_cat:${dim}`, "done");
    }

    if (!skip("build_category")) {
    await mark("build_category", "running");
    {
      await client.execute("DROP TABLE IF EXISTS agg_by_category");
      await client.execute(`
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
      await client.execute(`
        INSERT INTO agg_by_category
        SELECT dimension_name, dimension_value, province, eval_type, COUNT(*) AS n,
               AVG(heatedfloorarea), MIN(heatedfloorarea), MAX(heatedfloorarea)
        FROM (${branches.join(" UNION ALL ")})
        GROUP BY dimension_name, dimension_value, province, eval_type
      `);
      await client.execute("CREATE INDEX idx_agg_category_lookup ON agg_by_category(dimension_name, province, eval_type)");
    }
    await mark("build_category", "done");
    }

    if (!skip("build_year_category")) {
    await mark("build_year_category", "running");
    {
      await client.execute("DROP TABLE IF EXISTS agg_by_year_category");
      await client.execute(`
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
        await client.execute(`
          INSERT INTO agg_by_year_category
          SELECT dimension_name, dimension_value, province, eval_type, '${basis}' AS year_basis,
                 group_value, COUNT(*) AS n
          FROM (${branches.join(" UNION ALL ")})
          GROUP BY dimension_name, dimension_value, province, eval_type, group_value
        `);
      }
      await client.execute(`
        CREATE INDEX idx_agg_year_category_lookup
        ON agg_by_year_category(dimension_name, dimension_value, province, eval_type, year_basis)
      `);
    }
    await mark("build_year_category", "done");
    }

    if (!skip("cleanup")) {
      for (const t of ["staging_year_metrics", "staging_province_metrics", "staging_cat_flat"]) {
        await client.execute(`DROP TABLE IF EXISTS ${t}`);
      }
      await mark("cleanup", "done");
    }
    await mark("ALL", "done");
  } catch (err) {
    try {
      await mark("ALL", "error", (err as Error).message);
    } catch {
      // ignore - best-effort status write
    }
  } finally {
    client.close();
  }
};

export const config: Config = { background: true };
