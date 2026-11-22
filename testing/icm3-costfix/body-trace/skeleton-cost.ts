// Author: Partner-Opus 2026-11-06 — D1 design measurement (test-only). Over a real A4 base
// database (read-only), price the pieces of ICM 3.x's management-time policy read that D1 would
// change: raw decode, mapRows, the whole-session structuredClone, and the retained size of a
// metadata-only skeleton of every stored row (the proposed per-session raw index).
// Usage: bun skeleton-cost.ts <db> <sessionID>
import { Database } from "bun:sqlite"
import { heapSize } from "bun:jsc"
import { mapRows, type StoredRow } from "../../../lib/host/v2/evidence"

const [dbPath, sessionID] = process.argv.slice(2)
const gc = () => { Bun.gc(true); Bun.gc(true); return heapSize() }
const ms = (t: number) => Math.round((performance.now() - t) * 10) / 10
const db = new Database(dbPath, { readonly: true })
process.on("exit", () => db.close(true))
const q = db.query(`select id, type, seq, time_created, time_updated, data from session_message where session_id = ? order by seq`)

const h0 = gc()
let t = performance.now()
const raw = q.all(sessionID) as { id: string; type: string; seq: number; time_created: number; time_updated: number; data: string }[]
const readMs = ms(t)
const storedBytes = raw.reduce((n, r) => n + r.data.length, 0)
t = performance.now()
const rows: StoredRow[] = raw.map((r) => {
    const data = JSON.parse(r.data)
    return { ...data, id: r.id, type: r.type, time: data.time ?? { created: r.time_created, ...(r.type === "assistant" ? { completed: r.time_updated } : {}) } }
})
const decodeMs = ms(t)
const metadata = raw.map((r, i) => ({ seq: r.seq, id: r.id as any, type: r.type as any, keepOnly: false, ordinal: i }))
t = performance.now()
let mapped: any = mapRows(sessionID, rows, metadata as any)
const mapMs = ms(t)
raw.length = 0
const hFull = gc()
t = performance.now()
const clone = structuredClone(mapped.messages)
const cloneMs = ms(t)
void clone.length

// The proposed skeleton: every body field emptied; ids, types, tool names, call IDs, statuses,
// times, tokens and row metadata kept. Role rows (user/synthetic, async launches, ICM calls) would
// stay hydrated in the design; they are counted separately here.
const ICM_TOOLS = new Set(["compress", "prune", "distill", "extract-distill", "execute-management"])
let roleRows = 0, roleBytes = 0
const skeleton = mapped.messages.map((m: any) => {
    const role = m.info.role === "user" || m.parts.some((p: any) => p.type === "tool" && (p.tool === "task" || ICM_TOOLS.has(p.tool)))
    if (role) { roleRows++; roleBytes += JSON.stringify(m).length; return structuredClone(m) }
    return {
        info: structuredClone(m.info), host: m.host && structuredClone(m.host),
        parts: m.parts.map((p: any) => p.type === "text" || p.type === "reasoning" ? { ...p, text: "" }
            : p.type === "tool" ? { ...p, state: { ...p.state, ...("input" in p.state ? { input: {} } : {}),
                ...("output" in p.state ? { output: "" } : {}), ...("metadata" in p.state ? { metadata: {} } : {}),
                ...("attachments" in p.state ? { attachments: [] } : {}) } }
            : p.type === "file" ? { ...p, url: "" } : structuredClone(p)),
    }
})
const keep = { skeleton }
mapped = null
;(rows as any).length = 0
clone.length = 0
const hSkeleton = gc()
const parts = skeleton.reduce((n, m) => n + m.parts.length, 0)
console.log(JSON.stringify({
    sessionID, rows: rows.length || skeleton.length, parts, storedMB: +(storedBytes / 2 ** 20).toFixed(1),
    sqliteReadMs: readMs, jsonDecodeMs: decodeMs, mapRowsMs: mapMs, wholeCloneMs: cloneMs,
    heapFullMappedMB: +((hFull - h0) / 2 ** 20).toFixed(1),
    heapSkeletonMB: +((hSkeleton - h0) / 2 ** 20).toFixed(1),
    skeletonBytesPerRow: Math.round((hSkeleton - h0) / skeleton.length),
    roleRows, roleMB: +(roleBytes / 2 ** 20).toFixed(2),
}))
void keep
