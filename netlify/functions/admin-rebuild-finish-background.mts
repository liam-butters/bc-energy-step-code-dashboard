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
