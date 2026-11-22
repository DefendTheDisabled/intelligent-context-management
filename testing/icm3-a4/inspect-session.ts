// Author: Partner-Opus 2026-11-06T06:44-06:00 — print _acf_context_session/_reading shape of an A4 DB. Test-only.
import { Database } from "bun:sqlite"
const db = new Database(process.argv[2], { readonly: true })
process.on("exit", () => db.close(true))
for (const t of ["_acf_context_session", "_acf_context_reading"]) {
  console.log(t, JSON.stringify(db.query(`select sql from sqlite_master where name = ?`).get(t)))
  console.log(" rows", JSON.stringify(db.query(`select count(*) n from ${t}`).get()))
}
console.log(JSON.stringify(db.query(`select * from _acf_context_session`).all()).slice(0, 600))
console.log(JSON.stringify(db.query(`select seq, revision from _acf_context_reading order by seq desc limit 3`).all()).slice(0, 600))
