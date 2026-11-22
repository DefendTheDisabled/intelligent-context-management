// Author: Partner-Opus 2026-11-07T02:40-06:00 - cost fix D4 (test-only, read-only). The real retained
// heap of the PRODUCTION row-index construction (lib/host/v2/row-index.ts rowIndexEntry) for one
// session of an A4 base database, against the index's own byte estimate (entry.bytes, which the
// budget pool counts). Rows are decoded with JSON.parse of session_message.data, as Core's stored
// form; Core's decode adds no retained fields the entry keeps beyond these.
// Usage (from the worktree): bun testing/icm3-costfix/body-trace/real-index-heap.ts <db> <sessionID> [<sessionID> ...]
import { Database } from "bun:sqlite"
import { heapSize } from "bun:jsc"
import { rowIndexEntry } from "../../../lib/host/v2/row-index"

const [dbPath, ...sessions] = process.argv.slice(2)
// A4_VARIANT=nogetters: the same construction without the stored throwing getters and SKELETON marks (a trim candidate).
const variant = process.env.A4_VARIANT ?? "production"
const nogetters = (raw: any, seq: number) => {
    if (raw.type !== "assistant" || !Array.isArray(raw.content)) return { id: raw.id, type: raw.type, seq, bytes: 0, toolDemand: false, unsettled: false }
    const content = raw.content.map((item: any) => item?.type === "text" || item?.type === "reasoning" ? (({ text: _t, native: _n, ...rest }) => rest)(item)
        : item?.type === "tool" && item.state ? { ...item, state: (({ input: _i, metadata: _m, content: _c, ...st }) => st)(item.state) } : item)
    return { id: raw.id, type: raw.type, seq, bytes: 0, row: { ...raw, content }, toolDemand: false, unsettled: false }
}
const build = variant === "nogetters" ? nogetters : rowIndexEntry
const gc = () => { Bun.gc(true); Bun.gc(true); return heapSize() }
const db = new Database(dbPath, { readonly: true })
process.on("exit", () => db.close(true))
const q = db.query(`select id, type, seq, data from session_message where session_id = ? order by seq`)
const kept: unknown[] = []
for (const sessionID of sessions) {
    const h0 = gc()
    const rows = q.all(sessionID) as { id: string; type: string; seq: number; data: string }[]
    let stored = 0
    const decoded = rows.map((r) => { stored += r.data.length; return { ...JSON.parse(r.data), id: r.id, type: r.type } })
    rows.length = 0
    const entries = new Map<string, ReturnType<typeof rowIndexEntry>>()
    let estimate = 0
    decoded.forEach((raw, i) => { const e = build(raw, i + 1) as ReturnType<typeof rowIndexEntry>; entries.set((raw as { id: string }).id, e); estimate += e.bytes })
    decoded.length = 0
    const h1 = gc()
    kept.push(entries)
    const real = h1 - h0
    console.log(JSON.stringify({ variant, sessionID, rows: entries.size, storedMB: +(stored / 2 ** 20).toFixed(1),
        realMB: +(real / 2 ** 20).toFixed(2), realBytesPerRow: Math.round(real / entries.size),
        estimateMB: +(estimate / 2 ** 20).toFixed(2), estimateBytesPerRow: Math.round(estimate / entries.size),
        estimateOverReal: +(estimate / real).toFixed(2) }))
}
void kept
