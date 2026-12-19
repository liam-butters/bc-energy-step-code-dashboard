// TEMPORARY, one-time maintenance endpoint. Accepts a batch of already-
// computed rows (from the local rebuild pipeline - pull_national_homes.py +
// apply_year_fix.py + build_summary_tables.py) and writes them verbatim.
// No joins, no unions, no rollups, no category flattening happen here or
// anywhere on Turso - all of that ran locally for free. This is pure
// batched INSERT, which is the only Turso write cost this pipeline incurs
// going forward (tens of thousands of rows, not tens of millions).
// DELETE THIS FILE once the migration to the local pipeline is verified.
import { createClient } from "@libsql/client/web";

const GATE = "check-2026-12-nrcan-9f3a1c";

// One entry per summary table this endpoint is allowed to touch - the
// exact CREATE TABLE/INDEX statements from build_summary_tables.py, kept
// in lockstep with it and with query.mts's expectations.
const TABLE_DDL: Record<string, { create: string; indexes: string[] }> = {
  agg_by_year: {
    create: `CREATE TABLE agg_by_year (
      year_basis TEXT NOT NULL, group_value INTEGER, province TEXT NOT NULL,
      eval_type TEXT NOT NULL, n INTEGER NOT NULL,
      "avg_heatedfloorarea" REAL, "min_heatedfloorarea" REAL, "max_heatedfloorarea" REAL,
      "avg_rounded_ach" REAL, "min_rounded_ach" REAL, "max_rounded_ach" REAL,
      "avg_nla" REAL, "min_nla" REAL, "max_nla" REAL,
      "avg_calculated_nlr" REAL, "min_calculated_nlr" REAL, "max_calculated_nlr" REAL,
      "avg_calculated_meui" REAL, "min_calculated_meui" REAL, "max_calculated_meui" REAL,
      "avg_calculated_meui_pct_improvement" REAL, "min_calculated_meui_pct_improvement" REAL, "max_calculated_meui_pct_improvement" REAL,
      "avg_calculated_tedi" REAL, "min_calculated_tedi" REAL, "max_calculated_tedi" REAL,
      "avg_calculated_tedi_pct_imp" REAL, "min_calculated_tedi_pct_imp" REAL, "max_calculated_tedi_pct_imp" REAL,
      "avg_ghg_kg" REAL, "min_ghg_kg" REAL, "max_ghg_kg" REAL,
      "avg_calculated_ghgi" REAL, "min_calculated_ghgi" REAL, "max_calculated_ghgi" REAL,
      sum_energy_elec_gj REAL, sum_energy_gas_gj REAL, sum_energy_propane_gj REAL,
      sum_energy_oil_gj REAL, sum_default_elec_ghgs REAL
    )`,
    indexes: ["CREATE INDEX idx_agg_year_lookup ON agg_by_year(year_basis, province, eval_type, group_value)"],
  },
  agg_by_province: {
    create: `CREATE TABLE agg_by_province (
      province TEXT NOT NULL, eval_type TEXT NOT NULL, n INTEGER NOT NULL,
      "avg_ghg_kg" REAL, "min_ghg_kg" REAL, "max_ghg_kg" REAL,
      "avg_calculated_ghgi" REAL, "min_calculated_ghgi" REAL, "max_calculated_ghgi" REAL,
      "avg_calculated_meui" REAL, "min_calculated_meui" REAL, "max_calculated_meui" REAL,
      "avg_calculated_tedi" REAL, "min_calculated_tedi" REAL, "max_calculated_tedi" REAL,
      "avg_rounded_ach" REAL, "min_rounded_ach" REAL, "max_rounded_ach" REAL,
      "avg_heatedfloorarea" REAL, "min_heatedfloorarea" REAL, "max_heatedfloorarea" REAL,
      "avg_step_achieved" REAL, "min_step_achieved" REAL, "max_step_achieved" REAL
    )`,
    indexes: ["CREATE INDEX idx_agg_province_lookup ON agg_by_province(province, eval_type)"],
  },
  agg_by_category: {
    create: `CREATE TABLE agg_by_category (
      dimension_name TEXT NOT NULL, dimension_value, province TEXT NOT NULL,
      eval_type TEXT NOT NULL, n INTEGER NOT NULL,
      avg_heatedfloorarea REAL, min_heatedfloorarea REAL, max_heatedfloorarea REAL
    )`,
    indexes: ["CREATE INDEX idx_agg_category_lookup ON agg_by_category(dimension_name, province, eval_type)"],
  },
  agg_by_year_category: {
    create: `CREATE TABLE agg_by_year_category (
      dimension_name TEXT NOT NULL, dimension_value, province TEXT NOT NULL,
      eval_type TEXT NOT NULL, year_basis TEXT NOT NULL, group_value INTEGER, n INTEGER NOT NULL
    )`,
    indexes: [
      "CREATE INDEX idx_agg_year_category_lookup ON agg_by_year_category(dimension_name, dimension_value, province, eval_type, year_basis)",
    ],
  },
};

export default async (req: Request) => {
  const params = new URL(req.url).searchParams;
  if (params.get("gate") !== GATE) return new Response(JSON.stringify({ error: "nope" }), { status: 404 });

  const url = Netlify.env.get("TURSO_DATABASE_URL");
  const authToken = Netlify.env.get("TURSO_AUTH_TOKEN");
  if (!url || !authToken) return new Response(JSON.stringify({ error: "not configured" }), { status: 500 });

  let body: { table: string; columns: string[]; rows: unknown[][]; first?: boolean; last?: boolean };
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: "invalid json body" }), { status: 400 });
  }

  const ddl = TABLE_DDL[body.table];
  if (!ddl) return new Response(JSON.stringify({ error: `unknown table ${body.table}` }), { status: 400 });

  const client = createClient({ url, authToken });
  try {
    if (body.first) {
      await client.execute(`DROP TABLE IF EXISTS ${body.table}`);
      await client.execute(ddl.create);
    }
    if (body.rows.length) {
      const rowPlaceholder = `(${body.columns.map(() => "?").join(", ")})`;
      const sql =
        `INSERT INTO ${body.table} (${body.columns.join(", ")}) VALUES ` +
        body.rows.map(() => rowPlaceholder).join(", ");
      const args = body.rows.flat() as (string | number | null)[];
      await client.execute({ sql, args });
    }
    if (body.last) {
      for (const idx of ddl.indexes) await client.execute(idx);
    }
    return new Response(JSON.stringify({ ok: true, inserted: body.rows.length }), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: (err as Error).message }), { status: 500 });
  } finally {
    client.close();
  }
};
