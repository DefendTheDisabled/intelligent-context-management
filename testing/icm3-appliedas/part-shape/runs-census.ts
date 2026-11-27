import { Database } from "bun:sqlite"
import { existsSync, readdirSync } from "node:fs"
import path from "node:path"
const ROOT = "C:\\ai-work\\testing\\_test-runs\\icm3-appliedas\\runs"
const out: any[] = []
for (const label of readdirSync(ROOT)) {
  const file = path.join(ROOT, label, "opencode.db")
  if (!existsSync(file)) { out.push({ label, db: "none" }); continue }
  const db = new Database(file, { readonly: true, create: false }); db.exec("PRAGMA query_only = 1")
  const parts = (db.query("select count(*) n from session_part").get() as any).n
  const rows = db.query("select session_id sid, data from session_message where type = 'assistant'").all() as any[]
  const by: Record<string, number> = {}; let compressRaw = 0, compressApplied = 0, sessionsWithTools = new Set<string>()
  for (const r of rows) {
    const d = JSON.parse(r.data)
    for (const c of d.content ?? []) {
      if (c?.type !== "tool") continue
      sessionsWithTools.add(r.sid)
      by[`${c.name}:${c.state?.status}`] = (by[`${c.name}:${c.state?.status}`] ?? 0) + 1
      if (c.name === "compress" && typeof c.state?.input?.content?.summary === "string" && c.state.input.content.summary.length > 0) {
        compressRaw++; if (c.state?.status === "completed") compressApplied++
      }
    }
  }
  const sessions = (db.query("select count(*) n from session_v2").get() as any).n
  db.close()
  out.push({ label, sessions, sessionsWithInlineTools: sessionsWithTools.size, assistantRows: rows.length, session_part: parts,
    inlineCompressWithRawSummary: compressRaw, inlineCompressCompletedWithRawSummary: compressApplied,
    inline: Object.fromEntries(Object.entries(by).filter(([k]) => /^(compress|extract-distill|execute-management|read|bash):/.test(k))) })
}
for (const o of out) console.log(JSON.stringify(o))
