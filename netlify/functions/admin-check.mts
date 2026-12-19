// TEMPORARY, one-time read-only diagnostic endpoint. Checks (a) whether
// Turso's national_homes has the raw YEARBUILT/ENTRYDATE columns needed to
// derive year_built/year_entry directly via SQL, and (b) whether any
// (evaluations_id, eval_type) duplicates exist. Does not write anything.
// DELETE THIS FILE once the investigation it supports is done.
import { createClient } from "@libsql/client/web";

const GATE = "check-2026-12-nrcan-9f3a1c";

function params(req: Request) {
  return new URL(req.url).searchParams;
}

export default async (req: Request) => {
  if (params(req).get("gate") !== GATE) {
    return new Response(JSON.stringify({ error: "nope" }), { status: 404 });
  }
  const url = Netlify.env.get("TURSO_DATABASE_URL");
  const authToken = Netlify.env.get("TURSO_AUTH_TOKEN");
  if (!url || !authToken) {
    return new Response(JSON.stringify({ error: "not configured" }), { status: 500 });
  }

  const client = createClient({ url, authToken });
  try {
    const total = await client.execute("SELECT COUNT(*) AS c FROM national_homes");

    const yearbuiltSample = await client.execute(
      "SELECT YEARBUILT, ENTRYDATE, year_built, year_entry FROM national_homes WHERE PROVINCE = 'BC' LIMIT 5",
    );

    const yearbuiltNulls = await client.execute(
      "SELECT COUNT(*) AS total, SUM(CASE WHEN YEARBUILT IS NULL THEN 1 ELSE 0 END) AS yb_null, " +
      "SUM(CASE WHEN ENTRYDATE IS NULL THEN 1 ELSE 0 END) AS ed_null " +
      "FROM national_homes",
    );

    const dup = params(req).get("dup");
    let duplicateCheck: unknown = "skipped (pass ?dup=1, separately - full scan, too slow for this check alone)";
    if (dup === "1") {
      const dupCheck = await client.execute(`
        SELECT COUNT(*) AS dup_groups, COALESCE(SUM(c), 0) AS dup_rows_total FROM (
          SELECT COUNT(*) c FROM national_homes
          GROUP BY evaluations_id, eval_type
          HAVING c > 1
        )
      `);
      duplicateCheck = dupCheck.rows[0];
    }

    return new Response(
      JSON.stringify({
        total: total.rows[0],
        sample: yearbuiltSample.rows,
        rawColumnNulls: yearbuiltNulls.rows[0],
        duplicateCheck,
      }),
      { headers: { "content-type": "application/json" } },
    );
  } catch (err) {
    return new Response(JSON.stringify({ error: (err as Error).message }), { status: 500 });
  } finally {
    client.close();
  }
};
