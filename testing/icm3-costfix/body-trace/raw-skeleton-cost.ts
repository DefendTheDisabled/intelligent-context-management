// Author: Partner-Opus 2026-11-06T10:45-06:00 - S2 addendum measurement (test-only). Retained heap
// of the S2 raw-row index entry as designed in the addendum: assistant rows keep every decoded
// field except the content body leaves (text/reasoning text and native, tool input, metadata,
// content and pending raw); every other row type keeps only {id, type, seq} because it is hydrated
// per action. Reads one session of a real A4 base database, read-only.
// Usage: bun raw-skeleton-cost.ts <db> <sessionID> [intern=1]
import { Database } from "bun:sqlite"
import { heapSize } from "bun:jsc"

const [dbPath, sessionID, internArg] = process.argv.slice(2)
const intern = internArg !== "0"
const gc = () => { Bun.gc(true); Bun.gc(true); return heapSize() }
const db = new Database(dbPath, { readonly: true })
process.on("exit", () => db.close(true))
const q = db.query(`select id, type, seq, data from session_message where session_id = ? order by seq`)
const strings = new Map<string, string>()
const s = (value: unknown) => typeof value === "string" && intern ? (strings.get(value) ?? (strings.set(value, value), value)) : value
const h0 = gc()
let storedBytes = 0, assistants = 0, others = 0, tools = 0, launchOrIcm = 0
const ICM = new Set(["compress", "prune", "distill", "extract-distill", "execute-management"])
const entries: unknown[] = []
for (const raw of q.iterate(sessionID) as Iterable<{ id: string; type: string; seq: number; data: string }>) {
    storedBytes += raw.data.length
    if (raw.type !== "assistant") { others++; entries.push(Object.freeze({ id: raw.id, type: s(raw.type), seq: raw.seq })); continue }
    assistants++
    const row = JSON.parse(raw.data)
    const content = (row.content ?? []).map((item: any) => {
        if (item.type === "tool") {
            tools++
            if (item.name === "task" || item.name === "subagent" || ICM.has(item.name)) launchOrIcm++
            const { input: _i, metadata: _m, content: _c, raw: _r, ...state } = item.state ?? {}
            return { type: "tool", id: item.id, name: s(item.name), ...(item.executed !== undefined ? { executed: item.executed } : {}),
                ...(item.time ? { time: item.time } : {}), state: { ...state, status: s(state.status) } }
        }
        const { text: _t, native: _n, ...rest } = item
        return { ...rest, type: s(item.type) }
    })
    const { content: _content, ...fields } = row
    entries.push(Object.freeze({ ...fields, id: raw.id, type: "assistant", seq: raw.seq, agent: s(fields.agent),
        model: fields.model && { ...fields.model, id: s(fields.model.id), providerID: s(fields.model.providerID) }, content }))
}
const h1 = gc()
console.log(JSON.stringify({
    sessionID, rows: entries.length, assistants, others, tools, launchOrIcm, intern,
    storedMB: +(storedBytes / 2 ** 20).toFixed(1),
    indexMB: +((h1 - h0) / 2 ** 20).toFixed(2), bytesPerRow: Math.round((h1 - h0) / entries.length),
}))
void entries
