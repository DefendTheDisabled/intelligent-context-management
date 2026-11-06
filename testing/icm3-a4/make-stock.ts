// Stock-arm DB: the same session rows with every ACF context row removed (never enrolled: Core's native path).
import { Database } from "bun:sqlite"
import { copyFileSync, existsSync } from "node:fs"
const [src, dst] = process.argv.slice(2)
if (existsSync(dst)) throw new Error(`exists: ${dst}`)
{ const s = new Database(src); s.run("PRAGMA wal_checkpoint(TRUNCATE)"); s.close() }
copyFileSync(src, dst)
const db = new Database(dst)
db.run("PRAGMA foreign_keys=OFF")
const out: Record<string, number> = {}
for (const t of ["_acf_context_label", "_acf_context_reading", "_acf_context_commit", "_acf_context_record", "_acf_context_session"])
  out[t] = db.run(`DELETE FROM ${t}`).changes
db.run("PRAGMA wal_checkpoint(TRUNCATE)")
db.close()
console.log(JSON.stringify({ src, dst, deleted: out }))
