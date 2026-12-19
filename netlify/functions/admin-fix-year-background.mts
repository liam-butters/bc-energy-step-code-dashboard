// TEMPORARY, one-time maintenance background function. Fixes
// national_homes.year_built/year_entry on the remote Turso database -
// these were populated by an older, buggy version of build_national.py
// (YEARBUILT wasn't clamped to YEARBUILT_MIN_PLAUSIBLE_YEAR=1600, and
// ENTRYDATE's "YYYY-MM-DD" string was fed into Excel-serial-date parsing
// that silently returned null for every row) and were never resynced
// after both bugs were fixed locally. The raw YEARBUILT/ENTRYDATE columns
// on Turso are themselves correct (confirmed via admin-check.mts), so
// both derived columns can be recomputed directly via SQL - no local-to-
// remote data transfer needed. These SQL expressions were verified
// against the local, already-correct database with zero mismatches
// before being used here (see conversation).
//
// Two phases (?phase=1, ?phase=2), same reasoning as admin-rebuild-
// background.mts's split - each phase fits one 15-minute window;
// triggered by hand in sequence, no retry/resume involved.
// phase=1: the UPDATE itself, then rebuild agg_by_year (year_basis only,
//   no category breakdown).
// phase=2: rebuild staging_cat_flat + agg_by_year_category (the only
//   other table with a year dimension). agg_by_province/agg_by_category
//   don't group by year, so they're untouched - this fix doesn't change
//   anything they read.
// DELETE THIS FILE once the fix is verified.
import type { Config } from "@netlify/functions";
import { createClient } from "@libsql/client/web";

const GATE = "check-2026-12-nrcan-9f3a1c";
const ALL = "__ALL__";

const YEAR_METRICS: [string, string][] = [
  ["HEATEDFLOORAREA", "heatedfloorarea"], ["rounded_ach", "rounded_ach"], ["NLA", "nla"],
  ["calculated_nlr", "calculated_nlr"], ["calculated_meui", "calculated_meui"],
  ["calculated_meui_pct_improvement", "calculated_meui_pct_improvement"],
  ["calculated_tedi", "calculated_tedi"], ["calculated_tedi_pct_imp", "calculated_tedi_pct_imp"],
  ["ghg_kg", "ghg_kg"], ["calculated_ghgi", "calculated_ghgi"],
];
const CATEGORY_DIMS = [
  "step_achieved", "ach_step", "meui_step_achieved", "tedi_step_achieved", "el_achieved",
  "has_gas", "has_heat_pump", "has_cooling", "primary_heating_system", "primary_space_heating_fuel",
];
const YEAR_BASES = ["year_built", "year_entry"];

export default async (req: Request) => {
  const params = new URL(req.url).searchParams;
  if (params.get("gate") !== GATE) return;
  const phase = params.get("phase");
  if (phase !== "1" && phase !== "2") return;

  const url = Netlify.env.get("TURSO_DATABASE_URL");
  const authToken = Netlify.env.get("TURSO_AUTH_TOKEN");
  if (!url || !authToken) return;

  const client = createClient({ url, authToken });
  const mark = async (step: string, status: "running" | "done" | "error", detail = "") => {
    await client.execute({
      sql: "INSERT INTO admin_check_log (ts, check_name, result) VALUES (datetime('now'), ?, ?)",
      args: [step, JSON.stringify({ status, detail })],
    });
  };

  try {
    await client.execute("CREATE TABLE IF NOT EXISTS admin_check_log (ts TEXT, check_name TEXT, result TEXT)");

    if (phase === "1") {
      await mark("fix_update_years", "running");
      await client.execute(`
        UPDATE national_homes SET
          year_built = CASE
            WHEN YEARBUILT IS NOT NULL AND CAST(YEARBUILT AS INTEGER) BETWEEN 1600 AND CAST(strftime('%Y','now') AS INTEGER) + 1
            THEN CAST(YEARBUILT AS INTEGER) ELSE NULL END,
          year_entry = CASE
            WHEN ENTRYDATE IS NOT NULL AND length(ENTRYDATE) >= 4 AND substr(ENTRYDATE,1,4) GLOB '[0-9][0-9][0-9][0-9]'
                 AND CAST(substr(ENTRYDATE,1,4) AS INTEGER) BETWEEN 1990 AND CAST(strftime('%Y','now') AS INTEGER) + 1
            THEN CAST(substr(ENTRYDATE,1,4) AS INTEGER) ELSE NULL END
      `);
      await mark("fix_update_years", "done");

      await mark("rebuild_agg_by_year", "running");
      await client.execute("DROP TABLE IF EXISTS staging_year_metrics");
      const cols = YEAR_METRICS.map(([c]) => c).join(", ");
      await client.execute(`
        CREATE TABLE staging_year_metrics AS
        SELECT year_built, year_entry, PROVINCE AS province, eval_type,
               ${cols}, energy_elec_gj, energy_gas_gj, energy_propane_gj,
               energy_oil_gj, elec_ef_default_gj
        FROM national_homes
        WHERE PROVINCE IS NOT NULL AND PROVINCE != ''
      `);
      await client.execute("DROP TABLE IF EXISTS agg_by_year");
      const createCols = YEAR_METRICS.map(([, s]) => `"avg_${s}" REAL, "min_${s}" REAL, "max_${s}" REAL`).join(", ");
      await client.execute(`
        CREATE TABLE agg_by_year (
          year_basis TEXT NOT NULL, group_value INTEGER, province TEXT NOT NULL,
          eval_type TEXT NOT NULL, n INTEGER NOT NULL,
          ${createCols},
          sum_energy_elec_gj REAL, sum_energy_gas_gj REAL, sum_energy_propane_gj REAL,
          sum_energy_oil_gj REAL, sum_default_elec_ghgs REAL
        )
      `);
      const metricSelect = YEAR_METRICS.map(([c]) => c).join(", ");
      const aggCols = YEAR_METRICS.map(([c, s]) => `AVG(${c}) AS "avg_${s}", MIN(${c}) AS "min_${s}", MAX(${c}) AS "max_${s}"`).join(", ");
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
      await mark("rebuild_agg_by_year", "done");
      await mark("phase1", "done");
    } else {
      await mark("rebuild_staging_cat_flat", "running");
      await client.execute("DROP TABLE IF EXISTS staging_cat_flat");
      await client.execute(`
        CREATE TABLE staging_cat_flat (
          dimension_name TEXT, dimension_value, year_built INTEGER, year_entry INTEGER,
          province TEXT, eval_type TEXT, HEATEDFLOORAREA REAL
        )
      `);
      for (const dim of CATEGORY_DIMS) {
        await client.execute(`
          INSERT INTO staging_cat_flat
          SELECT '${dim}', ${dim}, year_built, year_entry, PROVINCE, eval_type, HEATEDFLOORAREA
          FROM national_homes
          WHERE ${dim} IS NOT NULL AND PROVINCE IS NOT NULL AND PROVINCE != ''
        `);
      }
      await mark("rebuild_staging_cat_flat", "done");

      await mark("rebuild_agg_by_year_category", "running");
      await client.execute("DROP TABLE IF EXISTS agg_by_year_category");
      await client.execute(`
        CREATE TABLE agg_by_year_category (
          dimension_name TEXT NOT NULL, dimension_value, province TEXT NOT NULL,
          eval_type TEXT NOT NULL, year_basis TEXT NOT NULL, group_value INTEGER, n INTEGER NOT NULL
        )
      `);
      for (const basis of YEAR_BASES) {
        await client.execute(`
          INSERT INTO agg_by_year_category
          SELECT dimension_name, dimension_value, province, eval_type, '${basis}' AS year_basis,
                 ${basis} AS group_value, COUNT(*) AS n
          FROM staging_cat_flat
          GROUP BY dimension_name, dimension_value, province, eval_type, group_value
        `);
        const rollups: [string, string, string][] = [
          [`'${ALL}'`, "eval_type", "dimension_name, dimension_value, eval_type, group_value"],
          ["province", `'${ALL}'`, "dimension_name, dimension_value, province, group_value"],
          [`'${ALL}'`, `'${ALL}'`, "dimension_name, dimension_value, group_value"],
        ];
        for (const [provExpr, etExpr, groupBy] of rollups) {
          await client.execute(`
            INSERT INTO agg_by_year_category
            SELECT dimension_name, dimension_value, ${provExpr}, ${etExpr}, '${basis}', group_value, SUM(n)
            FROM agg_by_year_category
            WHERE year_basis = '${basis}' AND province != '${ALL}' AND eval_type != '${ALL}'
            GROUP BY ${groupBy}
          `);
        }
      }
      await client.execute(`
        CREATE INDEX idx_agg_year_category_lookup
        ON agg_by_year_category(dimension_name, dimension_value, province, eval_type, year_basis)
      `);
      await mark("rebuild_agg_by_year_category", "done");

      await client.execute("DROP TABLE IF EXISTS staging_cat_flat");
      await mark("phase2", "done");
    }
  } catch (err) {
    try {
      await mark(`phase${phase}`, "error", (err as Error).message);
    } catch {
      // best-effort
    }
  } finally {
    client.close();
  }
};

export const config: Config = { background: true };
