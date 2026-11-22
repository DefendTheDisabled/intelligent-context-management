// Author: Partner-Opus 2026-11-06T07:00-06:00 — count Core "Context management is inactive" stored notices in A4 run DBs. Test-only.
import { Database } from "bun:sqlite"
for (const file of process.argv.slice(2)) {
  const db = new Database(file, { readonly: true })
  process.on("exit", () => db.close(true))
  const sid = (db.query(`select session_id from _acf_context_session`).get() as any).session_id
  const rows = db.query(`select seq, type, data from session_message where session_id = ? and data like '%Context management is inactive%' order by seq`).all(sid) as any[]
  const total = db.query(`select count(*) n from session_message where session_id = ? and data like '%Context management is inactive%'`).get(sid) as any
  // rows created in the measured phase: after the setup's max seq is unknown here; report seqs
  const head = db.query(`select max(seq) m from session_message where session_id = ?`).get(sid) as any
  console.log(file.split(/[\\/]/).pop(), "inactive notices:", total.n, "head", head.m, "seqs", rows.map((r) => r.seq).slice(-12).join(","))
  if (rows.length) { const d = JSON.parse(rows.at(-1).data); console.log("  last:", JSON.stringify(d).slice(0, 700)) }
  db.close()
}
