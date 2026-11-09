// Author: Partner-Opus 2026-11-09T02:38-06:00
// M3d converter trial: census of the `not-settled` refusal class over the whole 28-day window, read-only.
// For every window session whose ICM sidecar holds compress records: the assistant messages v1 stored without a
// completion time (with their error class name, if any), and which of them a v1 record selects, removes, omits or
// retains. Writes counts, IDs and error class names only. The live database opens readOnly.
//   node tests/instruments/icm3-converter-trial-unsettled-census.mjs --source-db <db> --sidecars <dir> --candidates <json> --out <venue file>
import { DatabaseSync } from "node:sqlite"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const args = new Map()
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i], process.argv[i + 1])
const candidates = JSON.parse(readFileSync(args.get("--candidates"), "utf8")).sessions.filter((s) => s.records > 0)
const db = new DatabaseSync(args.get("--source-db"), { readOnly: true })
const q = db.prepare(
    "SELECT id, json_extract(data, '$.error.name') AS err, time_created FROM message WHERE session_id = ? AND json_extract(data, '$.role') = 'assistant' AND json_extract(data, '$.time.completed') IS NULL ORDER BY time_created, id",
)
const last = db.prepare("SELECT id FROM message WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT 1")
const out = { schema: "icm3-converter-trial-unsettled-census-v1", at: new Date().toISOString(), managedSessions: candidates.length, sessions: [] }
const totals = { withIncomplete: 0, incomplete: 0, incompleteNotLast: 0, targeted: 0, sessionsRefused: 0, errors: {} }
const started = Date.now()
try {
    for (const c of candidates) {
        const rows = q.all(c.id)
        if (!rows.length) continue
        const tail = last.get(c.id)?.id
        const sidecar = JSON.parse(readFileSync(join(args.get("--sidecars"), `${c.id}.json`), "utf8"))
        const covered = new Map()
        for (const r of sidecar.graph?.records ?? []) {
            const rec = r.kind === "recorded-v6-exact-compress" ? r.record : r
            for (const list of [rec?.selectedSourceMessageIds, rec?.removableMessageIds, rec?.omittedMessageIds, rec?.retainedMessageIds])
                for (const id of Array.isArray(list) ? list : []) (covered.get(id) ?? covered.set(id, new Set()).get(id)).add(`b${rec.createdBlockId}`)
        }
        const items = rows.map((row) => ({ id: row.id, error: row.err ?? null, last: row.id === tail, blocks: [...(covered.get(row.id) ?? [])] }))
        const targeted = items.filter((i) => i.blocks.length)
        totals.withIncomplete++
        totals.incomplete += items.length
        totals.incompleteNotLast += items.filter((i) => !i.last).length
        totals.targeted += targeted.length
        if (targeted.length) totals.sessionsRefused++
        for (const i of items) totals.errors[i.error ?? "none"] = (totals.errors[i.error ?? "none"] ?? 0) + 1
        out.sessions.push({ id: c.id, updated: c.updated, messages: c.messages, incomplete: items.length, targeted: targeted.map((i) => ({ id: i.id, error: i.error, last: i.last, blocks: i.blocks })) })
    }
} finally {
    db.close()
}
out.totals = totals
out.ms = Date.now() - started
writeFileSync(args.get("--out"), JSON.stringify(out, null, 1) + "\n", { flag: "wx" })
console.log(JSON.stringify({ ...totals, managed: candidates.length, ms: out.ms }))
