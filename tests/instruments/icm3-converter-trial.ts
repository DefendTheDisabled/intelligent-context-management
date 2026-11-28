// Author: Partner-Opus 2026-11-09T02:27-06:00
/**
 * M3d converter TRIAL on copies of real recent v1 sessions, each run approved by the
 * maintainer. Tier 1: the converter against C0's import fake, compared with v1's own rendering.
 * Tier 2 (native Core) is testing/icm3-converter-trial/; it reads the copies and oracles this file writes.
 *
 *   ICM_CONVERTER_TRIAL_VENUE=<venue> (set for every command, including init; --run must name the same folder)
 *
 *   node --import tsx --import ./tests/xdg-isolate.mjs tests/instruments/icm3-converter-trial.ts init --run <venue>
 *       First, with TEMP left as it is: creates <venue>, which must not exist, and marks it as the trial's.
 *       Inside it, the names copies, oracle, packets, tmp, sample.json, tier1.json, tier1-<n>.json and
 *       candidates.json are reserved for the trial: `clean` removes them whoever wrote them.
 *
 *   TEMP=<venue>\tmp TMP=<venue>\tmp node --max-old-space-size=12288 --import tsx --import ./tests/xdg-isolate.mjs \
 *       tests/instruments/icm3-converter-trial.ts <command> --run <venue> ...
 *
 *   sample --source-db <v1 opencode.db> --source-storage <storage/plugin> --sessions <id,id,...>
 *       Per session: the ICM sidecar's bytes FIRST, then the session's message and part rows in ONE read
 *       transaction (a consistent snapshot; rows can only be newer than the sidecar, as on a v1 resume). The
 *       database opens readOnly; nothing is written to any source path. Copies go to <run>/copies.
 *   tier1 [--host <commit>] [--only <id,...>]
 *       Per copy: v1's own oracle (pin 92e6c4f4's loader, numbering and compression snapshot), the REAL host
 *       importer projection at --host (one isolated child per session), the extractor, the dry run and the
 *       apply against C0's import fake, then the window suite's comparisons. Writes <run>/tier1.json (counts,
 *       codes and IDs only), <run>/oracle/<id>.json (IDs and labels only) and <run>/packets/<id>.json.
 *   clean [--keep <name,...>]
 *       Deletes the trial's own outputs under <run> except those kept (the content-free results); lists what
 *       remains and the bytes removed. Anything the trial did not write is left and listed.
 *
 * The run folder is the trial's own: only `init` creates it, and only as a new folder, marked at once; `sample`,
 * `tier1`, `clean` and the selection script refuse a folder without that marker. No command adopts an existing
 * folder, so a failed command can never leave a marker on one.
 *
 * Privacy: no message, part, summary or tool text reaches stdout, stderr or a result file. An identifier appears
 * only if it is a trusted key of the copied session or a block label its certified graph creates; every error is
 * reduced to its stage and class name. Real data stays under <run>: TEMP must point inside it (checked), so the
 * xdg-isolate root, the oracle's sidecar placement and every temporary file land there and are removed.
 */
import { DatabaseSync } from "node:sqlite"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve, sep } from "node:path"
import { performance } from "node:perf_hooks"
import { fileURLToPath } from "node:url"
import { createFake } from "../../.c0/packages/core/test/acf/context/fake"
import { decodeRow } from "../../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../../lib/host/v2/capability"
import { defaultConfig, deepCloneConfig } from "../../lib/config"
import { importV1Session } from "../../lib/host/v2/import"
import { decodeIcmV2State } from "../../lib/host/v2/state"
import { CarrierMeta, RecordMeta } from "../../lib/host/v2/records/meta"
import { mapRows } from "../../lib/host/v2/evidence"
import { readRecordHistory } from "../../lib/host/v2/records/read"
import { scopeHandoverBodies, scopeToHandover } from "../../lib/host/v2/handover"
import { extractV1Session, createV1ImportCounterRegistry } from "../../lib/v1-import/extract"
import type { V1ImportPacket } from "../../lib/v1-import/packet"
import { computeOracle, engineFor, rebuildMessages } from "../fixtures/v1-import/generate-v1"
import { releasePinnedV1At } from "./icm3-pinned-v1-at"
import { importerSetup, projectV1 } from "./icm3-m3d-host-import"

/** The trial's run folder, from ICM_CONVERTER_TRIAL_VENUE; `--run` must name the same folder. */
const venue = () => {
    const v = process.env.ICM_CONVERTER_TRIAL_VENUE
    if (!v) throw new Error("Set ICM_CONVERTER_TRIAL_VENUE to the trial's run folder")
    return v
}

/**
 * The trial owns its run folder from the moment it exists. `init` creates the folder, which must not exist yet,
 * and writes VENUE_MARKER into it before anything else can; no command ever adopts an existing folder, whatever
 * it holds. Every other command, and the selection script, refuses a folder without the marker, and `clean`
 * removes only TRIAL_OUTPUTS, so a mistyped or reused path cannot lose anything the trial did not write.
 */
export const VENUE_MARKER = "icm3-converter-trial-venue.json"
const VENUE_MARKER_SCHEMA = "icm3-converter-trial-venue-v1"
/** What the trial and its selection script write under the run folder; TEMP's folder is `tmp`. */
const TRIAL_OUTPUTS = new Set(["copies", "oracle", "packets", "tmp", "sample.json", "tier1.json", "candidates.json"])
const isTrialOutput = (name: string) => TRIAL_OUTPUTS.has(name) || /^tier1-\d+\.json$/.test(name)
const ownsVenue = (run: string): boolean => {
    const marker = join(run, VENUE_MARKER)
    if (!existsSync(marker)) return false
    try {
        return JSON.parse(readFileSync(marker, "utf8"))?.schema === VENUE_MARKER_SCHEMA
    } catch {
        return false
    }
}
/** Creates the run folder, which must not exist, and marks it as the trial's. */
export function initVenue(run: string) {
    if (resolve(run).toLowerCase() !== resolve(venue()).toLowerCase()) throw new Error("--run must be the trial venue")
    mkdirSync(dirname(resolve(run)), { recursive: true })
    mkdirSync(run) // throws EEXIST for any existing folder: init never adopts one
    writeFileSync(join(run, VENUE_MARKER), JSON.stringify({ schema: VENUE_MARKER_SCHEMA, at: new Date().toISOString() }) + "\n", { flag: "wx" })
}
function requireVenue(run: string) {
    if (!ownsVenue(run)) throw new Error(`the run folder carries no ${VENUE_MARKER}: create it with \`init\``)
}
const COPY_FORMAT = "icm.m3d-dry-run-copy/1"
const ORACLE_PIN = "92e6c4f4" as const
const DEFAULT_HOST = "50425b160ccce7922cf58758ee2fe9101c9886da"

type Row = { id: string; session_id: string; time_created: number; time_updated: number; data: string }
type PartRow = Row & { message_id: string }
interface Copy {
    format: typeof COPY_FORMAT
    session: { id: string; parentID: string | null; agent: string | null }
    rows: { message: Row[]; part: PartRow[] }
    sidecar: { name: string; text: string } | null
}

const inside = (root: string, path: string) => {
    const rel = relative(resolve(root).toLowerCase(), resolve(path).toLowerCase())
    return rel !== "" && !rel.startsWith("..") && !rel.includes(":") && !rel.startsWith(sep)
}
const kind = (error: unknown) => (error instanceof Error ? error.name : typeof error)
const ID = /\b(?:ses|msg|prt|call|toolu|tool)_[A-Za-z0-9_-]+|\bb\d+\b/g
const idsOnly = (text: string | undefined, trusted: ReadonlySet<string>) =>
    [...new Set(text?.match(ID) ?? [])].filter((id) => trusted.has(id)).slice(0, 20)
const trustedIds = (copy: Copy) => {
    const ids = new Set<string>([copy.session.id])
    if (copy.session.parentID) ids.add(copy.session.parentID)
    for (const row of copy.rows.message) ids.add(row.id)
    for (const row of copy.rows.part) {
        ids.add(row.id)
        try {
            const data = JSON.parse(row.data)
            if (data?.type === "tool" && typeof data.callID === "string") ids.add(data.callID)
        } catch {
            // an unparsable part contributes its row key only
        }
    }
    return ids
}
const bytesUnder = (path: string): number => {
    if (!existsSync(path)) return 0
    const st = statSync(path)
    if (!st.isDirectory()) return st.size
    return readdirSync(path).reduce((sum, name) => sum + bytesUnder(join(path, name)), 0)
}

// ---------------------------------------------------------------------------------------------------- sample
export function sample(input: { run: string; sourceDb: string; sourceStorage: string; sessions: readonly string[] }) {
    if (resolve(input.run).toLowerCase() !== resolve(venue()).toLowerCase()) throw new Error("--run must be the trial venue")
    for (const source of [input.sourceDb, input.sourceStorage]) if (inside(venue(), source)) throw new Error("a source lies in the venue")
    requireVenue(input.run)
    const copies = join(input.run, "copies")
    mkdirSync(copies, { recursive: true })
    const db = new DatabaseSync(input.sourceDb, { readOnly: true })
    const out: { id: string; messages: number; parts: number; sidecar: boolean; sidecarBytes: number; copyBytes: number; ms: number }[] = []
    try {
        const sessionQ = db.prepare("SELECT id, parent_id, agent FROM session WHERE id = ?")
        const messageQ = db.prepare("SELECT id, session_id, time_created, time_updated, data FROM message WHERE session_id = ?")
        const partQ = db.prepare("SELECT id, message_id, session_id, time_created, time_updated, data FROM part WHERE session_id = ?")
        for (const id of input.sessions) {
            const started = performance.now()
            // The sidecar first: v1 saves it after the rows it names, so the later row snapshot covers them.
            const path = join(input.sourceStorage, "icm", `${id}.json`)
            const sidecar = existsSync(path) ? { name: `icm/${id}.json`, text: readFileSync(path, "utf8") } : null
            db.exec("BEGIN")
            let copy: Copy
            try {
                const session = sessionQ.get(id) as { id: string; parent_id: string | null; agent: string | null } | undefined
                if (!session) throw new Error(`session not found: ${id}`)
                copy = {
                    format: COPY_FORMAT,
                    session: { id, parentID: session.parent_id ?? null, agent: session.agent ?? null },
                    rows: { message: messageQ.all(id) as unknown as Row[], part: partQ.all(id) as unknown as PartRow[] },
                    sidecar,
                }
            } finally {
                db.exec("COMMIT")
            }
            const file = join(copies, `${id}.json`)
            writeFileSync(file, JSON.stringify(copy), { flag: "wx" })
            out.push({ id, messages: copy.rows.message.length, parts: copy.rows.part.length, sidecar: sidecar !== null,
                sidecarBytes: sidecar ? Buffer.byteLength(sidecar.text) : 0, copyBytes: statSync(file).size, ms: Math.round(performance.now() - started) })
        }
    } finally {
        db.close()
    }
    writeFileSync(join(input.run, "sample.json"), JSON.stringify({ schema: "icm3-converter-trial-sample-v1", at: new Date().toISOString(), sessions: out }, null, 1) + "\n")
    return out
}

// ---------------------------------------------------------------------------------------------------- tier 1
type Check = { pass: boolean; mismatches?: number; ids?: string[]; detail?: Record<string, number | string | boolean> }
interface Tier1Session {
    session: string
    child: boolean
    agent: string | null
    v1: { messages: number; parts: number; sidecar: boolean }
    oracle: { refs: number; omitted: number; activeBlocks: number; managed: number } | { error: string }
    projection: { rows: number; notes: number; warnings: number; normalized: number; importerCounts: Record<string, number> } | { error: string }
    extract: { sidecarVersion: number | null; refusal: { code: string; ids: string[] } | null; labels: number; records: number; regionKeys: number } | { error: string }
    dryRun: { status: string; code?: string; ids?: string[]; summary?: Record<string, number | boolean> } | { error: string }
    apply: { status: string; code?: string; ids?: string[] } | { error: string }
    checks: Record<string, Check>
    residuals: { code: string; kind: string; count: number }[]
    ms: Record<string, number>
}

async function tier1One(copy: Copy, v1: any, host: string, registry: unknown): Promise<{ entry: Tier1Session; packet?: V1ImportPacket; oracle?: any }> {
    const id = copy.session.id
    const trusted = trustedIds(copy)
    const ms: Record<string, number> = {}
    let t = performance.now()
    const lap = (name: string) => { const now = performance.now(); ms[name] = Math.round(now - t); t = now }
    const entry: Tier1Session = {
        session: id, child: copy.session.parentID !== null, agent: copy.session.agent,
        v1: { messages: copy.rows.message.length, parts: copy.rows.part.length, sidecar: copy.sidecar !== null },
        oracle: { error: "not-run" }, projection: { error: "not-run" }, extract: { error: "not-run" },
        dryRun: { error: "not-run" }, apply: { error: "not-run" }, checks: {}, residuals: [], ms,
    }
    // v1's own rendering on resume: the latest pin's loader, numbering and compression snapshot.
    let oracle: any
    try {
        const raw = rebuildMessages(copy.rows as any)
        oracle = await computeOracle(v1, { id, parentID: copy.session.parentID, agent: copy.session.agent ?? "build", title: "" }, raw, copy.sidecar?.text ?? null)
        entry.oracle = { refs: Object.keys(oracle.refs).length, omitted: oracle.omittedMessageIds.length, activeBlocks: oracle.activeBlockIds.length,
            managed: Object.keys(oracle.activeManagedOutputs ?? {}).length }
    } catch (error) {
        entry.oracle = { error: `oracle:${kind(error)}` }
    }
    lap("oracle")
    // The real host importer projection, one isolated child for this session.
    let projected: any
    try {
        projected = projectV1([{ name: id, session: { id, parentID: copy.session.parentID, agent: copy.session.agent, title: null } as any, rows: copy.rows as any }], host)[0]
        entry.projection = {
            rows: projected.rows.length,
            notes: projected.rows.filter((row: any) => row.message?.metadata?.acf?.userOnly === true).length,
            warnings: projected.importer.warnings.length,
            normalized: projected.normalized.length,
            importerCounts: { ...(projected.importer.report?.counts ?? {}) },
        }
    } catch (error) {
        entry.projection = { error: `projection:${kind(error)}` }
    }
    lap("projection")
    let packet: V1ImportPacket
    try {
        packet = await extractV1Session({ sessionID: id, rows: copy.rows as any,
            sidecar: copy.sidecar ? { bytes: Buffer.from(copy.sidecar.text, "utf8"), path: copy.sidecar.name } : null, icmVersion: "converter-trial" })
        const records = (packet.graph as any)?.records
        for (const record of Array.isArray(records) ? records : []) {
            const block = record?.kind === "recorded-v6-exact-compress" ? record.record?.createdBlockId : record?.createdBlockId
            if (Number.isSafeInteger(block)) trusted.add(`b${block}`)
        }
        entry.extract = { sidecarVersion: packet.source.sidecarVersion, refusal: packet.refusal ? { code: packet.refusal.code, ids: idsOnly(packet.refusal.detail, trusted) } : null,
            labels: packet.labels.length, records: Array.isArray(records) ? records.length : 0, regionKeys: Object.keys(packet.regions?.revisions ?? {}).length }
        entry.residuals = packet.residuals.map((r) => ({ code: r.code, kind: r.kind, count: r.count }))
    } catch (error) {
        entry.extract = { error: `extract:${kind(error)}` }
        lap("extract")
        return { entry, oracle }
    }
    lap("extract")
    if ("error" in entry.projection) return { entry, packet, oracle }
    const config = deepCloneConfig(defaultConfig)
    const fresh = async () => {
        const rows = projected.rows.map((row: any) => ({ seq: row.seq, message: decodeRow(row.message as any) }))
        const fake = createFake(rows, { sessionID: id, ...(copy.session.parentID ? { parentID: copy.session.parentID } : {}) } as any)
        await fake.domain.register({ ...FOUNDATION_OWNER, owns: async () => true } as any)
        return fake
    }
    const run = async (apply: boolean) => {
        const fake = await fresh()
        const report = await importV1Session({ core: fake.domain as any, sessionID: id as any, packet, config,
            facts: { agent: copy.session.agent ?? undefined, parentID: copy.session.parentID ?? undefined }, registry: registry as any, apply })
        return { fake, report }
    }
    try {
        const { fake, report } = await run(false)
        entry.dryRun = report.status === "refused" ? { status: "refused", code: report.code, ids: idsOnly(report.detail, trusted) }
            : { status: report.status, summary: { ...report.summary } }
        entry.residuals = report.residuals.map((r) => ({ code: r.code, kind: r.kind, count: r.count }))
        const view = await fake.domain.view(id as any, { presented: false })
        entry.checks["dry-run-wrote-nothing"] = { pass: view.commits.length === 0 }
    } catch (error) {
        entry.dryRun = { error: `dry-run:${kind(error)}` }
    }
    lap("dryRun")
    if ("error" in entry.dryRun || entry.dryRun.status === "refused") return { entry, packet, oracle }
    let applied: { fake: any; report: any }
    try {
        applied = await run(true)
        entry.apply = applied.report.status === "refused" ? { status: "refused", code: applied.report.code, ids: idsOnly(applied.report.detail, trusted) } : { status: applied.report.status }
    } catch (error) {
        entry.apply = { error: `apply:${kind(error)}` }
        lap("apply")
        return { entry, packet, oracle }
    }
    lap("apply")
    if (entry.apply.status !== "applied" || !oracle) return { entry, packet, oracle }
    try {
        await compareAsync(entry, copy, packet, oracle, applied.fake, trusted)
    } catch (error) {
        entry.checks["compare-ran"] = { pass: false, detail: { error: kind(error) } }
    }
    lap("compare")
    return { entry, packet, oracle }
}

/** The window suite's comparisons (tests/v1-import-window.test.ts), recorded instead of asserted. */
async function compareAsync(entry: Tier1Session, copy: Copy, packet: V1ImportPacket, oracle: any, fake: any, trusted: Set<string>) {
    const id = copy.session.id
    const check = (name: string, bad: string[], detail?: Check["detail"]) =>
        (entry.checks[name] = { pass: bad.length === 0, mismatches: bad.length, ids: bad.filter((x) => trusted.has(x) || /^b\d+$/.test(x)).slice(0, 12), ...(detail ? { detail } : {}) })
    const view = await fake.domain.view(id, { presented: false, bodies: true })
    entry.checks["owner-icm-one-import-commit"] = { pass: view.owner === "icm" && view.commits.length === 1 }
    const state = decodeIcmV2State(view.state)
    entry.checks["fresh-enrollment-provenance"] = { pass: state.importProvenance?.icmVersion === "converter-trial" }
    for (const record of view.records) (record.kind === "carrier" ? CarrierMeta : RecordMeta).parse(record.meta)
    // Labels keep v1's own numbering.
    const ordinal = new Map(view.rows.map((row: any) => [row.id as string, row.ordinal]))
    const pair = packet.compaction
    const badLabels: string[] = []
    let labelled = 0
    for (const label of packet.labels) {
        if (!ordinal.has(label.messageID)) continue
        labelled++
        const source = pair && label.messageID === pair.userMessageID ? pair.summaryMessageID : label.messageID
        if (`msg${String(ordinal.get(label.messageID)).padStart(4, "0")}` !== oracle.refs[source]) badLabels.push(label.messageID)
    }
    check("labels-keep-v1-numbering", badLabels, { labelled })
    // Omitted rows.
    const companion = new Map<string, string>()
    for (const seq of state.importedCompanions) {
        const row = view.rows.find((item: any) => item.seq === seq)!, parent = view.rows.find((item: any) => item.seq === seq - 1)!
        companion.set(row.id, parent.id)
    }
    const alias = new Map<string, string>(pair ? [[pair.summaryMessageID, pair.userMessageID]] : [])
    const notes = new Set(view.rows.filter((row: any) => row.userOnly === true).map((row: any) => row.id as string))
    const omitted = new Set<string>()
    for (const record of view.records) {
        if (record.retired || record.masked) continue
        if (record.kind === "omit" || (record.kind === "replace" && record.record?.kind === "replace" && record.record.field === "text" && record.record.value === "" &&
            view.rows.find((r: any) => r.id === record.targets[0])?.type === "compaction"))
            for (const target of record.targets) if (!notes.has(target)) omitted.add(companion.get(target) ?? target)
    }
    const expected = new Set((oracle.omittedMessageIds as string[]).map((x) => alias.get(x) ?? x))
    check("omitted-rows-equal-v1", [...[...omitted].filter((x) => !expected.has(x)), ...[...expected].filter((x) => !omitted.has(x))], { omitted: omitted.size, expected: expected.size })
    // Receipts: notes, unnumbered, never labelled by the packet.
    const receipts = copy.rows.message.filter((message) => {
        const parts = copy.rows.part.filter((part) => part.message_id === message.id).map((part) => JSON.parse(part.data))
        return JSON.parse(message.data).role === "user" && parts.length > 0 && parts.every((part: any) => part.type === "text" && part.ignored === true)
    }).map((message) => message.id)
    const badReceipts = receipts.filter((r) => {
        const row = view.rows.find((item: any) => item.id === r)
        return !row || row.userOnly !== true || row.ordinal !== undefined || packet.labels.some((label) => label.messageID === r)
    })
    check("receipts-are-unnumbered-notes", badReceipts, { receipts: receipts.length })
    // Active blocks.
    const hidden = new Set(view.records.filter((e: any) => !e.retired && e.record?.kind === "hideCarrier").map((e: any) => e.record.carrier))
    const active: number[] = view.records.filter((e: any) => e.kind === "carrier" && !e.retired && !e.masked && !hidden.has(e.id)).map((e: any) => CarrierMeta.parse(e.meta).blockId as number)
    const want = new Set<number>(oracle.activeBlockIds)
    check("active-blocks-equal-v1", [...active.filter((b) => !want.has(b)), ...[...want].filter((b) => !active.includes(b))].map((b) => `b${b}`), { active: active.length, expected: want.size })
    // Managed output forms and regions, through ICM's own reader.
    const bodies = await fake.domain.bodies(id, undefined, { presented: false })
    const model = scopeToHandover(view as any, null) as any
    const mapped = mapRows(id as any, scopeHandoverBodies(view as any, bodies as any, null) as any, model.rows, state.importedCompanions)
    const history = readRecordHistory(model, mapped, state.blockLabelHighWater)
    const forms: Record<string, string> = {}
    for (const record of view.records) {
        if (record.retired || record.masked || !record.record) continue
        const meta = RecordMeta.safeParse(record.meta)
        if (!meta.success || meta.data.kind !== "tool") continue
        const target = (record.record as any).target
        const callId = target.callID ?? mapped.shells.get(target.messageID)?.callID
        forms[callId] = record.kind === "dropItem" ? "journal-part-removed" : meta.data.form === "prune" ? "journal-prune" : "journal-body"
    }
    const oracleForms = Object.entries(oracle.activeManagedOutputs ?? {}).filter(([, form]) => String(form).startsWith("journal-"))
    check("managed-forms-equal-v1", oracleForms.filter(([call, form]) => forms[call] !== form).map(([call]) => call), { managed: oracleForms.length })
    const regionKeys = Object.keys(packet.regions?.revisions ?? {}).length
    const lost = entry.residuals.find((r) => r.code === "regions-not-placeable")?.count ?? 0
    entry.checks["regions-travel"] = { pass: Object.keys(history.regions).length > 0 || regionKeys === 0, detail: { packetRegions: regionKeys, importedRegions: Object.keys(history.regions).length, lostRevisions: lost } }
    // Item 7 / R-78: each exact record's stored D is v1's own removableMessageIds, never its O.
    const seqOf = new Map(view.rows.map((row: any) => [row.id as string, row.seq as number]))
    const badD: string[] = []
    let exact = 0
    for (const record of ((packet.graph as any)?.records ?? []).filter((r: any) => r.kind === "exact-compress")) {
        exact++
        const removable = (record.removableMessageIds as string[]).map((x) => alias.get(x) ?? x)
        const direct = new Set(removable.map((x) => seqOf.get(x)!))
        const runs: [number, number][] = []
        let open: [number, number] | undefined
        for (const row of model.rows as any[]) {
            if (!direct.has(row.seq)) { open = undefined; continue }
            if (open) open[1] = row.seq
            else runs.push((open = [row.seq, row.seq]))
        }
        const carrier = view.records.find((e: any) => e.kind === "carrier" && CarrierMeta.parse(e.meta).blockId === record.createdBlockId)
        const meta = carrier ? CarrierMeta.parse(carrier.meta) : undefined
        const readBack = (history.graph.records as any[]).find((item) => item.kind === "exact-compress" && item.createdBlockId === record.createdBlockId)
        if (!meta || meta.kind !== "exact-compress" || JSON.stringify(meta.direct) !== JSON.stringify(runs) ||
            JSON.stringify(readBack?.removableMessageIds) !== JSON.stringify(removable)) badD.push(`b${record.createdBlockId}`)
    }
    check("direct-selection-is-v1-D", badD, { exactRecords: exact })
}
export async function tier1(input: { run: string; host?: string; only?: readonly string[] }) {
    requireVenue(input.run)
    if (!inside(input.run, tmpdir())) throw new Error(`TEMP must lie inside the run folder (it is ${tmpdir()})`)
    const host = input.host ?? DEFAULT_HOST
    const prepared = importerSetup(host)
    const v1 = await engineFor(ORACLE_PIN)
    const registry = await createV1ImportCounterRegistry()
    const folder = join(input.run, "copies")
    for (const dir of ["oracle", "packets"]) mkdirSync(join(input.run, dir), { recursive: true })
    const sessions: Tier1Session[] = []
    const names = readdirSync(folder).filter((n) => n.endsWith(".json")).sort()
    for (const name of names) {
        const id = name.slice(0, -5)
        if (input.only && !input.only.includes(id)) continue
        let copy: Copy
        try {
            copy = JSON.parse(readFileSync(join(folder, name), "utf8"))
            if (copy.format !== COPY_FORMAT || copy.session.id !== id) throw new TypeError("not a copy")
        } catch (error) {
            sessions.push({ session: id, child: false, agent: null, v1: { messages: 0, parts: 0, sidecar: false }, oracle: { error: "copy" }, projection: { error: "copy" },
                extract: { error: `copy:${kind(error)}` }, dryRun: { error: "copy" }, apply: { error: "copy" }, checks: {}, residuals: [], ms: {} })
            continue
        }
        const { entry, packet, oracle } = await tier1One(copy, v1, prepared as any, registry)
        if (packet) writeFileSync(join(input.run, "packets", `${id}.json`), JSON.stringify(packet))
        if (oracle) writeFileSync(join(input.run, "oracle", `${id}.json`), JSON.stringify(oracle))
        sessions.push(entry)
        process.stdout.write(JSON.stringify({ session: id, dryRun: (entry.dryRun as any).status ?? (entry.dryRun as any).error, apply: (entry.apply as any).status ?? (entry.apply as any).error,
            failed: Object.entries(entry.checks).filter(([, c]) => !c.pass).map(([n]) => n), losses: entry.residuals.filter((r) => r.kind === "loss" && r.count > 0) }) + "\n")
    }
    releasePinnedV1At()
    const totals = {
        sessions: sessions.length,
        dryRunClean: sessions.filter((s) => (s.dryRun as any).status === "dry-run" && !s.residuals.some((r) => r.kind === "loss" && r.count > 0)).length,
        applied: sessions.filter((s) => (s.apply as any).status === "applied").length,
        refused: sessions.filter((s) => (s.dryRun as any).status === "refused" || (s.apply as any).status === "refused").length,
        errors: sessions.filter((s) => "error" in s.dryRun || "error" in s.extract).length,
        allChecksPass: sessions.filter((s) => Object.keys(s.checks).length > 0 && Object.values(s.checks).every((c) => c.pass)).length,
        residuals: Object.fromEntries(["regions-not-placeable", "reading-binding-not-carried", "floor-summary-shown"].map((code) =>
            [code, sessions.reduce((sum, s) => sum + (s.residuals.find((r) => r.code === code)?.count ?? 0), 0)])),
    }
    const result = { schema: "icm3-converter-trial-tier1-v1", at: new Date().toISOString(), host, oraclePin: ORACLE_PIN, policy: "ICM default configuration (the live icm.jsonc sets no disabledAgents)", totals, sessions }
    writeFileSync(join(input.run, input.only ? `tier1-${Date.now()}.json` : "tier1.json"), JSON.stringify(result, null, 1) + "\n")
    return result
}

// ---------------------------------------------------------------------------------------------------- clean
export function clean(run: string, keep: readonly string[]) {
    if (resolve(run).toLowerCase() !== resolve(venue()).toLowerCase()) throw new Error("clean runs only on the trial venue")
    requireVenue(run)
    let removed = 0
    const gone: string[] = []
    for (const name of readdirSync(run)) {
        if (keep.includes(name) || !isTrialOutput(name)) continue
        const path = join(run, name)
        removed += bytesUnder(path)
        rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
        gone.push(name)
    }
    const remaining = readdirSync(run).map((name) => ({ name, bytes: bytesUnder(join(run, name)) }))
    return { removedBytes: removed, removed: gone, remaining }
}

export async function runCli(argv: readonly string[]): Promise<number> {
    const fail = (error: unknown) => {
        process.stderr.write(JSON.stringify({ error: `${argv[0] ?? "trial"} failed`, kind: kind(error) }) + "\n")
        process.exitCode = 1
    }
    try {
        const [command, ...rest] = argv
        const args = new Map<string, string>()
        for (let index = 0; index < rest.length; index += 2) args.set(rest[index], rest[index + 1] ?? "")
        const run = args.get("--run") ?? ""
        if (resolve(run).toLowerCase() !== resolve(venue()).toLowerCase()) throw new Error("--run must be the trial venue")
        if (command === "init") {
            initVenue(run)
            process.stdout.write(JSON.stringify({ initialized: true }) + "\n")
        } else if (command === "sample") {
            const out = sample({ run, sourceDb: args.get("--source-db") ?? "", sourceStorage: args.get("--source-storage") ?? "",
                sessions: (args.get("--sessions") ?? "").split(",").filter(Boolean) })
            process.stdout.write(JSON.stringify({ sampled: out.length, bytes: out.reduce((s, x) => s + x.copyBytes, 0) }) + "\n")
        } else if (command === "tier1") {
            const result = await tier1({ run, host: args.get("--host"), only: args.get("--only")?.split(",").filter(Boolean) })
            process.stdout.write(JSON.stringify(result.totals) + "\n")
        } else if (command === "clean") {
            process.stdout.write(JSON.stringify(clean(run, (args.get("--keep") ?? "").split(",").filter(Boolean)), null, 1) + "\n")
        } else throw new Error("command must be init, sample, tier1 or clean")
        return 0
    } catch (error) {
        fail(error)
        return 1
    }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) process.exitCode = await runCli(process.argv.slice(2))
