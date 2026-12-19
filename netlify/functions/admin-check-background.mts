// TEMPORARY, one-time background function. The (evaluations_id, eval_type)
// duplicate check is an unindexed full-table scan over 2.39M rows that
// doesn't fit a sync function's time budget - runs here instead, writing
// its result into a one-row log table that admin-check.mts?check=duplog
// can poll cheaply. Read-only against national_homes; only writes to its
// own tiny log table. DELETE THIS FILE (and admin-check*.mts) once the
// investigation it supports is done.
import type { Config } from "@netlify/functions";
import { createClient } from "@libsql/client/web";

const GATE = "check-2026-12-nrcan-9f3a1c";

export default async (req: Request) => {
  if (new URL(req.url).searchParams.get("gate") !== GATE) return;
  const url = Netlify.env.get("TURSO_DATABASE_URL");
  const authToken = Netlify.env.get("TURSO_AUTH_TOKEN");
  if (!url || !authToken) return;

  const client = createClient({ url, authToken });
  try {
    await client.execute("CREATE TABLE IF NOT EXISTS admin_check_log (ts TEXT, check_name TEXT, result TEXT)");
    await client.execute({
      sql: "INSERT INTO admin_check_log (ts, check_name, result) VALUES (datetime('now'), 'started', '1')",
      args: [],
    });
    const dupCheck = await client.execute(`
      SELECT COUNT(*) AS dup_groups, COALESCE(SUM(c), 0) AS dup_rows_total FROM (
        SELECT COUNT(*) c FROM national_homes
        GROUP BY evaluations_id, eval_type
        HAVING c > 1
      )
    `);
    await client.execute({
      sql: "INSERT INTO admin_check_log (ts, check_name, result) VALUES (datetime('now'), 'dup', ?)",
      args: [JSON.stringify(dupCheck.rows[0])],
    });
  } catch (err) {
    try {
      await client.execute({
        sql: "INSERT INTO admin_check_log (ts, check_name, result) VALUES (datetime('now'), 'dup_error', ?)",
        args: [(err as Error).message],
      });
    } catch {
      // best-effort
    }
  } finally {
    client.close();
  }
};

export const config: Config = { background: true };
