// Author: Partner-Opus 2026-11-07T08:20-06:00 - cost fix D3 heap receipt (recheck ff3edd5f section 5; test-only,
// read-only). The real retained heap of the PRODUCTION row-index construction (ICM lib/host/v2/row-index.ts
// rowIndexEntry) built from rows decoded by Core itself (session/history.ts decodeMessageRowSync: the
// SessionMessage.Info form ContextView.bodies returns, with its date-time objects), not JSON.parse'd rows.
// Run from the Core venue's packages/core directory (Bun 1.4.2, no OPENCODE_DB needed: the A4 base DB is
// opened read-only with bun:sqlite):
//   bun run test/acf/context/a4/heap-decoded.ts <db> <icm worktree> <sessionID> [<sessionID> ...]
// Prints one JSON line per session: decoded rows' heap, the entries' retained heap after the decoded rows
// are released, and the index's own byte estimate (entry.bytes, which the budget pool counts).
import { Database } from "bun:sqlite"
import { heapSize } from "bun:jsc"
import { pathToFileURL } from "node:url"
import path from "node:path"
import { decodeMessageRowSync } from "../../../../src/session/history"

const [dbPath, worktree, ...sessions] = process.argv.slice(2)
if (!dbPath || !worktree || !sessions.length) throw new Error("usage: heap-decoded.ts <db> <icm worktree> <sessionID>...")
const { rowIndexEntry } = (await import(pathToFileURL(path.join(worktree, "lib", "host", "v2", "row-index.ts")).href)) as
    { rowIndexEntry: (raw: unknown, seq: number) => { bytes: number } }
const gc = () => { Bun.gc(true); Bun.gc(true); return heapSize() }
const db = new Database(dbPath, { readonly: true })
process.on("exit", () => db.close(true))
const q = db.query(`select * from session_message where session_id = ? order by seq`)
const kept: unknown[] = []
for (const sessionID of sessions) {
    const h0 = gc()
    const rows = q.all(sessionID) as { seq: number; data: string }[]
    let stored = 0
    for (const row of rows) stored += row.data.length
    const t0 = performance.now()
    // Drizzle reads the json column as an object; bun:sqlite returns its text.
    const decoded = rows.map((row) => decodeMessageRowSync({ ...row, data: JSON.parse(row.data) } as never))
    const decodeMs = performance.now() - t0
    const seqs = rows.map((row) => row.seq)
    rows.length = 0
    const hDecoded = gc()
    const t1 = performance.now()
    const entries = new Map<string, { bytes: number }>()
    let estimate = 0
    decoded.forEach((raw, i) => { const entry = rowIndexEntry(raw, seqs[i]); entries.set((raw as { id: string }).id, entry); estimate += entry.bytes })
    const constructMs = performance.now() - t1
    const sample = decoded[decoded.length - 1] as { time?: { created?: unknown } }
    decoded.length = 0
    const h1 = gc()
    kept.push(entries)
    const real = h1 - h0
    console.log(JSON.stringify({ input: "core-decoded", sessionID, rows: entries.size, storedMB: +(stored / 2 ** 20).toFixed(1),
        decodedHeapMB: +((hDecoded - h0) / 2 ** 20).toFixed(1), decodeMs: Math.round(decodeMs), constructMs: Math.round(constructMs),
        realMB: +(real / 2 ** 20).toFixed(2), realBytesPerRow: Math.round(real / entries.size),
        estimateMB: +(estimate / 2 ** 20).toFixed(2), estimateBytesPerRow: Math.round(estimate / entries.size),
        estimateOverReal: +(estimate / real).toFixed(2),
        createdIsObject: typeof sample?.time?.created === "object" }))
}
void kept
