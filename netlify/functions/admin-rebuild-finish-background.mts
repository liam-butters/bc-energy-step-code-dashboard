// TEMPORARY, one-time maintenance endpoint (background function). Runs ONLY
// the final two aggregation builds (agg_by_category, agg_by_year_category)
// plus cleanup, reading from staging_cat_flat that admin-rebuild-background
// already populated. Split out so it can be triggered manually once the
// staging phase is confirmed done via admin-rebuild.mts's "status" step,
// rather than depending on that function's own retry/resume to get this
// far within one 15-minute window. DELETE THIS FILE (and the other two
// admin-rebuild* functions) once the rebuild is verified.
import type { Config } from "@netlify/functions";
import { createClient } from "@libsql/client/web";

const YEAR_BASES = ["year_built", "year_entry"];
const ALL = "__ALL__";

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

  try {
    await mark("build_category", "running");
    {
      // One pass over staging_cat_flat (real province x real eval_type),
      // then build the three rollup slices (ALL-province, ALL-eval_type,
      // ALL-both) from that small result instead of re-scanning the staged
      // data 4x via UNION ALL - that 4x rescan is what made this time out
      // (staging_cat_flat is ~24M rows at full national scale). AVG is
      // reconstructed as SUM(avg*n)/SUM(n), mathematically identical to a
      // direct AVG, just computed in two stages.
      await client.execute("DROP TABLE IF EXISTS agg_by_category");
      await client.execute(`
        CREATE TABLE agg_by_category (
          dimension_name TEXT NOT NULL, dimension_value, province TEXT NOT NULL,
          eval_type TEXT NOT NULL, n INTEGER NOT NULL,
          avg_heatedfloorarea REAL, min_heatedfloorarea REAL, max_heatedfloorarea REAL
        )
      `);
      await client.execute(`
        INSERT INTO agg_by_category
        SELECT dimension_name, dimension_value, province, eval_type, COUNT(*) AS n,
               AVG(heatedfloorarea), MIN(heatedfloorarea), MAX(heatedfloorarea)
        FROM staging_cat_flat
        GROUP BY dimension_name, dimension_value, province, eval_type
      `);
      const rollups: [string, string, string][] = [
        [`'${ALL}'`, "eval_type", "dimension_name, dimension_value, eval_type"],
        ["province", `'${ALL}'`, "dimension_name, dimension_value, province"],
        [`'${ALL}'`, `'${ALL}'`, "dimension_name, dimension_value"],
      ];
      for (const [provExpr, etExpr, groupBy] of rollups) {
        await client.execute(`
          INSERT INTO agg_by_category
          SELECT dimension_name, dimension_value, ${provExpr}, ${etExpr}, SUM(n),
                 SUM(avg_heatedfloorarea * n) / SUM(n), MIN(min_heatedfloorarea), MAX(max_heatedfloorarea)
          FROM agg_by_category
          WHERE province != '${ALL}' AND eval_type != '${ALL}'
          GROUP BY ${groupBy}
        `);
      }
      await client.execute("CREATE INDEX idx_agg_category_lookup ON agg_by_category(dimension_name, province, eval_type)");
    }
    await mark("build_category", "done");

    await mark("build_year_category", "running");
    {
      // Same one-pass-then-rollup fix as build_category above.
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
    }
    await mark("build_year_category", "done");

    for (const t of ["staging_year_metrics", "staging_province_metrics", "staging_cat_flat"]) {
      await client.execute(`DROP TABLE IF EXISTS ${t}`);
    }
    await mark("cleanup", "done");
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
