// TEMPORARY, one-time read-only diagnostic endpoint. Checks (a) whether
// Turso's national_homes has the raw YEARBUILT/ENTRYDATE columns needed to
// derive year_built/year_entry directly via SQL, and (b) whether any
// (evaluations_id, eval_type) duplicates exist. Does not write anything.
// One query per call (?check=sample|nulls|dup|total) - each of these is its
// own full-table scan at 2.39M rows (no index covers any of them), and
// running more than one per sync-function invocation was timing out before
// any of them could return. DELETE THIS FILE once the investigation it
// supports is done.
import { createClient } from "@libsql/client/web";

const GATE = "check-2026-12-nrcan-9f3a1c";

export default async (req: Request) => {
  const params = new URL(req.url).searchParams;
  if (params.get("gate") !== GATE) {
    return new Response(JSON.stringify({ error: "nope" }), { status: 404 });
  }
  const url = Netlify.env.get("TURSO_DATABASE_URL");
  const authToken = Netlify.env.get("TURSO_AUTH_TOKEN");
  if (!url || !authToken) {
    return new Response(JSON.stringify({ error: "not configured" }), { status: 500 });
  }

  const client = createClient({ url, authToken });
  try {
    const check = params.get("check") || "sample";
    let result: unknown;
    if (check === "sample") {
      const r = await client.execute(
        "SELECT YEARBUILT, ENTRYDATE, year_built, year_entry FROM national_homes WHERE PROVINCE = 'BC' LIMIT 5",
      );
      result = r.rows;
    } else if (check === "total") {
      const r = await client.execute("SELECT COUNT(*) AS c FROM national_homes");
      result = r.rows[0];
    } else if (check === "nulls") {
      const r = await client.execute(
        "SELECT COUNT(*) AS total, SUM(CASE WHEN YEARBUILT IS NULL THEN 1 ELSE 0 END) AS yb_null, " +
        "SUM(CASE WHEN ENTRYDATE IS NULL THEN 1 ELSE 0 END) AS ed_null " +
        "FROM national_homes",
      );
      result = r.rows[0];
    } else if (check === "dup") {
      const r = await client.execute(`
        SELECT COUNT(*) AS dup_groups, COALESCE(SUM(c), 0) AS dup_rows_total FROM (
          SELECT COUNT(*) c FROM national_homes
          GROUP BY evaluations_id, eval_type
          HAVING c > 1
        )
      `);
      result = r.rows[0];
    } else {
      return new Response(JSON.stringify({ error: `unknown check: ${check}` }), { status: 400 });
    }
    return new Response(JSON.stringify({ check, result }), { headers: { "content-type": "application/json" } });
  } catch (err) {
    return new Response(JSON.stringify({ error: (err as Error).message }), { status: 500 });
  } finally {
    client.close();
  }
};
