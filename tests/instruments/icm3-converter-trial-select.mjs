// Author: Partner-Opus 2026-11-09T02:18-06:00
// M3d converter trial on real data (Sean's grant 2026-11-09, relayed by the director): CANDIDATE SELECTION.
// Read-only over the live v1 store. Writes one content-free candidates file under the trial venue: session IDs,
// counts, sizes, sidecar format facts, agent and model identifiers. No message, part, title or summary text is read
// into the output; the live database opens readOnly, and every source path must lie outside the venue.
//
//   node tests/instruments/icm3-converter-trial-select.mjs --source-db <opencode.db> --sidecars <storage/plugin/icm>
//        --days 28 --out <venue>\candidates.json
import { DatabaseSync } from "node:sqlite"
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"

const VENUE = process.env.ICM_CONVERTER_TRIAL_VENUE
if (!VENUE) throw new Error("Set ICM_CONVERTER_TRIAL_VENUE to the trial's run folder")
const args = new Map()
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i], process.argv[i + 1])
const sourceDb = args.get("--source-db"), sidecars = args.get("--sidecars"), out = args.get("--out")
const days = Number(args.get("--days") ?? 28)
const under = (root, p) => { const r = relative(resolve(root).toLowerCase(), resolve(p).toLowerCase()); return r !== "" && !r.startsWith("..") && !r.includes(":") }
if (!sourceDb || !sidecars || !out) throw new Error("usage: --source-db --sidecars --days --out")
if (!under(VENUE, out)) throw new Error("--out must lie under the trial venue")
// The venue must be one the trial's `init` created and marked (icm3-converter-trial.ts); never adopt a folder.
let marked = false
try { marked = JSON.parse(readFileSync(join(VENUE, "icm3-converter-trial-venue.json"), "utf8"))?.schema === "icm3-converter-trial-venue-v1" } catch { marked = false }
if (!marked) throw new Error("the trial venue carries no marker: create it with the trial's `init` command")
for (const s of [sourceDb, sidecars]) if (under(VENUE, s)) throw new Error("a source must not lie in the venue")

const since = Date.now() - days * 86_400_000
const features = new Map()
for (const name of readdirSync(sidecars)) {
    if (!/^ses_[A-Za-z0-9]+\.json$/.test(name)) continue
    const path = join(sidecars, name), st = statSync(path)
    if (st.mtimeMs < since) continue
    const id = name.slice(0, -5)
    const f = { id, sidecarBytes: st.size, sidecarMtime: new Date(st.mtimeMs).toISOString() }
    try {
        const j = JSON.parse(readFileSync(path, "utf8"))
        const s = j.session ?? {}, g = j.graph ?? {}
        const records = Array.isArray(g.records) ? g.records : []
        Object.assign(f, {
            version: j.persistedVersion ?? null,
            isSubAgent: s.isSubAgent === true,
            agentName: typeof s.agentName === "string" ? s.agentName : null,
            records: records.length,
            recordKinds: [...new Set(records.map((r) => r?.kind))],
            forkLineageRecords: records.filter((r) => r?.forkLineage != null).length,
            nextBlock: g.nextCompressBlockId ?? null,
            legacyFloor: Array.isArray(g.legacyCompressedMessageIds) ? g.legacyCompressedMessageIds.length : 0,
            outputRevisions: Object.keys(g.outputs?.revisions ?? {}).length,
            regions: Object.keys(s.manage?.regionRevisions ?? {}).length,
            binding: s.acceptedReadingBinding?.identity ? { providerId: s.acceptedReadingBinding.identity.providerId, modelId: s.acceptedReadingBinding.identity.modelId } : null,
            epoch: typeof s.ordinaryCounterEpoch === "string",
            cycles: s.contextAwareness?.managementCycleCount ?? 0,
            activated: s.contextAwareness?.activated === true,
            checkpointEpoch: s.checkpointEpoch ?? null,
            resetCount: s.resetCount ?? 0,
            withheld: (s.overflowWithheldCallIds ?? []).length,
        })
    } catch (error) {
        f.unreadable = error?.name ?? "error"
    }
    features.set(id, f)
}

const db = new DatabaseSync(sourceDb, { readOnly: true })
const result = { schema: "icm3-converter-trial-candidates-v1", created: new Date().toISOString(), days, sidecarsInWindow: features.size, sessions: [], noSidecar: [] }
try {
    const cols = new Set(db.prepare("SELECT name FROM pragma_table_info('session')").all().map((c) => c.name))
    const sel = ["id", "parent_id", "time_created", "time_updated", "title"].filter((c) => cols.has(c)).join(", ")
    const sessionQ = db.prepare(`SELECT ${sel} FROM session WHERE id = ?`)
    const countQ = db.prepare("SELECT count(*) AS n FROM message WHERE session_id = ?")
    const partQ = db.prepare("SELECT count(*) AS n FROM part WHERE session_id = ?")
    for (const f of features.values()) {
        const row = sessionQ.get(f.id)
        if (!row) { f.dbRow = false; result.sessions.push(f); continue }
        f.parent = row.parent_id ?? null
        f.forkTitle = typeof row.title === "string" && /\(fork #\d+\)\s*$/.test(row.title) // flag only; the title is not kept
        f.created = row.time_created; f.updated = row.time_updated
        f.messages = countQ.get(f.id).n
        f.parts = partQ.get(f.id).n
        result.sessions.push(f)
    }
    // Sessions in the window with no ICM sidecar (never written by ICM): counts only, for one or two short picks.
    const recent = db.prepare("SELECT id, parent_id, time_updated FROM session WHERE time_updated >= ? ORDER BY time_updated DESC").all(since)
    for (const r of recent) if (!features.has(r.id)) result.noSidecar.push({ id: r.id, parent: r.parent_id ?? null, updated: r.time_updated, messages: countQ.get(r.id).n })
} finally {
    db.close()
}
writeFileSync(out, JSON.stringify(result, null, 1) + "\n", { flag: "wx" })
const s = result.sessions
console.log(JSON.stringify({ sidecars: s.length, noSidecar: result.noSidecar.length, withRegions: s.filter((x) => x.regions > 0).length,
    withLegacyFloor: s.filter((x) => x.legacyFloor > 0).length, withForkLineage: s.filter((x) => x.forkLineageRecords > 0).length,
    forkTitles: s.filter((x) => x.forkTitle).length, children: s.filter((x) => x.parent).length, unreadable: s.filter((x) => x.unreadable).length }))
