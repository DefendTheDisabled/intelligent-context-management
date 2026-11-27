import { Database } from "bun:sqlite"
const db = new Database("C:\\ai-work\\DTD\\home\\share\\opencode\\opencode-v2.db", { readonly: true, create: false })
// A connection still open at exit checkpoints and holds the live DB's write lock (~1.4 s), stalling the service (Bun #48317).
process.on("exit", () => db.close(true))
db.exec("PRAGMA query_only = 1")
const t0 = Date.now()
console.log("session_part count", (db.query("select count(*) n from session_part").get() as any).n)
// Imported v1 assistant rows: are their tool parts inline? (bounded sample, stops at 300 rows)
const imp = db.query(`select data from session_message where type = 'assistant' and data like '%"importedV1":true%' and data like '%"type":"tool"%' limit 300`).all() as any[]
let impTools = 0, impCompress = 0, impWithMeta = 0
for (const r of imp) { const d = JSON.parse(r.data); if (d?.metadata?.acf?.importedV1 === true) impWithMeta++
  for (const c of d.content ?? []) if (c?.type === "tool") { impTools++; if (c.name === "compress") impCompress++ } }
console.log("imported sample rows", imp.length, "with importedV1 metadata", impWithMeta, "inline tool parts", impTools, "inline compress", impCompress)
// Native rows since the before-arm start: inline management parts
const lo = Date.parse("2026-11-20T16:01:54Z")
const nat = db.query(`select data from session_message where type = 'assistant' and time_created >= ? and (data like '%"name":"compress"%' or data like '%"name":"extract-distill"%')`).all(lo) as any[]
let comp = 0, compRaw = 0, compCompleted = 0, ed = 0, native = 0
for (const r of nat) { const d = JSON.parse(r.data); if (d?.metadata?.acf?.importedV1 === true) continue; native++
  for (const c of d.content ?? []) { if (c?.type !== "tool") continue
    if (c.name === "compress") { comp++; if (c.state?.status === "completed") compCompleted++; if (typeof c.state?.input?.content?.summary === "string" && c.state.input.content.summary.length) compRaw++ }
    if (c.name === "extract-distill") ed++ } }
console.log("since arm start: native rows", native, "inline compress", comp, "completed", compCompleted, "with raw summary", compRaw, "inline extract-distill", ed)
console.log("ms", Date.now() - t0)
