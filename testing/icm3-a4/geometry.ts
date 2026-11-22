// Geometry of a post-setup DB: shown/omitted rows, omitted bytes, omitted intervals, replaced outputs.
import { Database } from "bun:sqlite"
const db = new Database(process.argv[2], { readonly: true })
process.on("exit", () => db.close(true))
const sessions = db.query("SELECT session_id FROM _acf_context_session").all().map((r: any) => r.session_id)
const out: any[] = []
for (const sid of sessions) {
  const rows = db.query("SELECT id, seq, type, length(data) n FROM session_message WHERE session_id=? ORDER BY seq").all(sid) as any[]
  const omitted = new Set<string>()
  for (const r of db.query("SELECT targets FROM _acf_context_record WHERE session_id=? AND kind='omit' AND retired_rev IS NULL").all(sid) as any[])
    for (const t of JSON.parse(r.targets)) omitted.add(t)
  const replaced = (db.query("SELECT count(*) n FROM _acf_context_record WHERE session_id=? AND kind='replace' AND retired_rev IS NULL").get(sid) as any).n
  let intervals = 0, prev = false, bytes = 0, omBytes = 0, shown = 0
  for (const r of rows) { const o = omitted.has(r.id); if (o && !prev) intervals++; prev = o; bytes += r.n; if (o) omBytes += r.n; else shown++ }
  out.push({ sid, rows: rows.length, shown, omitted: omitted.size, omittedRowPct: +(100 * omitted.size / rows.length).toFixed(2), storedMB: +(bytes / 1048576).toFixed(1), omittedBytePct: +(100 * omBytes / bytes).toFixed(2), intervals, replaced })
}
if (out.length <= 3) for (const o of out) console.log(JSON.stringify(o))
else {
  const agg = (k: string) => { const xs = out.map((o) => o[k]).sort((a, b) => a - b); return `${k} min/median/max ${xs[0]}/${xs[Math.floor(xs.length / 2)]}/${xs.at(-1)}` }
  console.log(`sessions=${out.length}`); for (const k of ["rows", "shown", "omittedRowPct", "storedMB", "omittedBytePct", "intervals", "replaced"]) console.log(agg(k))
  console.log(`total storedMB=${out.reduce((a, o) => a + o.storedMB, 0).toFixed(0)}`)
}
