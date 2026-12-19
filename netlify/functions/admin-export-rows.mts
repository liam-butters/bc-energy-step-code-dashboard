// TEMPORARY, one-time read-only export endpoint. Lets a local script pull
// national_homes down in pages (keyset on rowid) so the expensive
// transform/rebuild work (joins, unions, category flattening, rollups) can
// run locally in Python/SQLite - free and unlimited - instead of as SQL
// executed on Turso, which is what burned through the Scaler plan's
// monthly rows-written cap. Only ever reads; never writes.
// DELETE THIS FILE once the local-pipeline migration is done.
import { createClient } from "@libsql/client/web";

const GATE = "check-2026-12-nrcan-9f3a1c";

// Exactly the columns build_summary_tables.py reads from national_homes
// (YEAR_METRICS + PROVINCE_METRICS + CATEGORY_DIMS + province/eval_type),
// plus YEARBUILT/ENTRYDATE (raw, to recompute year_built/year_entry locally)
// and id (keyset pagination cursor). Deliberately NOT all 222 columns -
// this is a pure read for rebuilding the 4 summary tables, nothing else.
const COLUMNS = [
  "id", "PROVINCE", "eval_type", "YEARBUILT", "ENTRYDATE",
  "HEATEDFLOORAREA", "rounded_ach", "NLA", "calculated_nlr",
  "calculated_meui", "calculated_meui_pct_improvement", "calculated_tedi",
  "calculated_tedi_pct_imp", "ghg_kg", "calculated_ghgi", "step_achieved",
  "ach_step", "meui_step_achieved", "tedi_step_achieved", "el_achieved",
  "has_gas", "has_heat_pump", "has_cooling", "primary_heating_system",
  "primary_space_heating_fuel", "energy_elec_gj", "energy_gas_gj",
  "energy_propane_gj", "energy_oil_gj", "elec_ef_default_gj",
];

export default async (req: Request) => {
  const params = new URL(req.url).searchParams;
  if (params.get("gate") !== GATE) return new Response(JSON.stringify({ error: "nope" }), { status: 404 });

  const url = Netlify.env.get("TURSO_DATABASE_URL");
  const authToken = Netlify.env.get("TURSO_AUTH_TOKEN");
  if (!url || !authToken) return new Response(JSON.stringify({ error: "not configured" }), { status: 500 });

  const after = Number(params.get("after") || "0");
  const limit = Math.min(Number(params.get("limit") || "20000"), 50000);

  const client = createClient({ url, authToken });
  try {
    const cols = COLUMNS.join(", ");
    const result = await client.execute({
      sql: `SELECT ${cols} FROM national_homes WHERE id > ? ORDER BY id LIMIT ?`,
      args: [after, limit],
    });
    return new Response(JSON.stringify({ columns: COLUMNS, rows: result.rows }), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: (err as Error).message }), { status: 500 });
  } finally {
    client.close();
  }
};
