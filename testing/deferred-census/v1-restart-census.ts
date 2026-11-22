// Read-only, content-free restart-population census for the ICM 3.x deferred-restore design (B2).
// DB opened { readonly: true, create: false }; SQL returns only ids, counts and enum values (tool name/status
// computed by json_extract inside SQLite). Sidecars are parsed in process memory for array/object sizes only;
// nothing but aggregate counts is printed or saved.
import { Database } from "bun:sqlite"
import { existsSync, readFileSync } from "node:fs"
const db = new Database("C:/ai-work/DTD/test-home/share/opencode/opencode.db", { readonly: true, create: false })
process.on("exit", () => db.close(true))
const dir = "C:/ai-work/DTD/test-home/share/opencode/storage/plugin/icm"
const now = Date.now(), days = Number(process.argv[2] ?? 14)
const since = now - days * 86_400_000
const t0 = performance.now()
const sessions = db.query(`select id, parent_id is not null as sub, time_updated from session where time_updated >= ?`).all(since) as any[]
const rowsQ = db.query(`select count(*) as n from message where session_id = ?`)
const mgmtQ = db.query(`select json_extract(data,'$.tool') as tool, count(*) as n from part where session_id = ? and json_extract(data,'$.type') = 'tool'
  and json_extract(data,'$.tool') in ('compress','extract-distill','prune','execute-management') and json_extract(data,'$.state.status') = 'completed' group by 1`)
type B = { rows: number; cheapRows: number; sessions: number; sidecar: number; staged: number; executed: number; graph: number; outputs: number; applied: number; withheld: number; cheap: number }
const band = (n: number) => n < 100 ? "a <100" : n < 1000 ? "b 100-999" : n < 5000 ? "c 1K-4.9K" : n < 20000 ? "d 5K-19.9K" : "e >=20K"
const table = new Map<string, B>()
const get = (k: string) => { let b = table.get(k); if (!b) table.set(k, b = { rows: 0, cheapRows: 0, sessions: 0, sidecar: 0, staged: 0, executed: 0, graph: 0, outputs: 0, applied: 0, withheld: 0, cheap: 0 }); return b }
for (const s of sessions) {
  const rows = (rowsQ.get(s.id) as any).n as number
  if (!rows) continue
  const m = new Map((mgmtQ.all(s.id) as any[]).map((r) => [r.tool, r.n as number]))
  const staged = (m.get("compress") ?? 0) + (m.get("extract-distill") ?? 0) + (m.get("prune") ?? 0), executed = m.get("execute-management") ?? 0
  const file = `${dir}/${s.id}.json`
  let sidecar = false, graph = 0, outputs = 0, withheld = 0
  if (existsSync(file)) {
    sidecar = true
    try {
      const j = JSON.parse(readFileSync(file, "utf8"))
      graph = Array.isArray(j?.graph?.records) ? j.graph.records.length : 0
      outputs = j?.graph?.outputs && typeof j.graph.outputs === "object" ? Object.keys(j.graph.outputs).length : 0
      withheld = (Array.isArray(j?.session?.overflowWithheldCallIds) ? j.session.overflowWithheldCallIds.length : 0) +
        (Array.isArray(j?.session?.overflowWithheldRegionKeys) ? j.session.overflowWithheldRegionKeys.length : 0)
    } catch { /* unreadable sidecar: counted as sidecar without facts */ }
  }
  const applied = graph > 0 || executed > 0
  for (const k of [`${s.sub ? "sub " : "pri "}${band(rows)}`, `all ${band(rows)}`]) {
    const b = get(k); b.sessions++; b.rows += rows; if (sidecar && !applied && !withheld) b.cheapRows += rows; if (sidecar) b.sidecar++; if (staged) b.staged++; if (executed) b.executed++
    if (graph) b.graph++; if (outputs) b.outputs++; if (applied) b.applied++; if (withheld) b.withheld++
    if (sidecar && !applied && !withheld) b.cheap++
  }
}
console.log(JSON.stringify({ days, sinceIso: new Date(since).toISOString(), at: new Date().toISOString(), scanned: sessions.length, ms: Math.round(performance.now() - t0) }))
console.log("class           sessions sidecar staged executed graph outputs applied withheld cheap(no-applied,no-withheld,sidecar)")
for (const [k, b] of [...table].sort()) console.log(k.padEnd(16), String(b.sessions).padStart(7), String(b.sidecar).padStart(7), String(b.staged).padStart(6), String(b.executed).padStart(8), String(b.graph).padStart(5), String(b.outputs).padStart(7), String(b.applied).padStart(7), String(b.withheld).padStart(8), String(b.cheap).padStart(6), " rows", b.rows, "cheapRows", b.cheapRows, (100 * b.cheapRows / Math.max(1, b.rows)).toFixed(1) + "%")


