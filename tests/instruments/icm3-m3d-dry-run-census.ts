// Author: Partner-Opus 2026-11-08T19:48-06:00
// Edited by: Partner-Opus 2026-11-08T20:38-06:00 — review M3D-07: every failure path reports codes and trusted IDs only
/**
 * M3d (CP-ctx-074 2.15): the converter's DRY RUN over a sample of real v1 sessions, within the bounds the
 * director set for Sean's grant. NOT to be run on real data until that grant is confirmed.
 *
 *   node --import tsx --import ./tests/xdg-isolate.mjs tests/instruments/icm3-m3d-dry-run-census.ts <command> ...
 *
 *   sample --run <dir> --source-db <v1 opencode.db> --source-storage <v1 storage/plugin dir>
 *          (--sessions <id,id,...> | --recent <n> [--days <d>])
 *       Short read-only reads of ONLY the sampled sessions' rows (one query per table per session) and a byte
 *       copy of each one's ICM sidecar, into <run>/copies. The source database opens read-only; nothing is
 *       written to any source path.
 *   census --run <dir> [--disabled-agents <a,b>] [--enabled false]
 *       For each copy: v1 extract (in memory; no packet is written), the REAL host importer projection (FX2's
 *       isolated child at a801), then `importV1Session` with apply=false against C0's import fake. Writes
 *       <run>/census.json: counts, codes and IDs only, never message, part, summary or tool content.
 *   clean --run <dir>
 *       Deletes <run>/copies and verifies it is gone. census.json stays.
 *
 * <run> must lie under the run root, ICM_TEST_RUN_ROOT (a throwaway folder). The owner policy is
 * ICM's default configuration unless --disabled-agents/--enabled are given; census.json records which.
 *
 * Privacy: an identifier appears in any output only if it is a trusted key of the copied session (its
 * session, message and part IDs and its tool call IDs) or a block label its certified v1 graph creates
 * (review M3D-D01: an ID-shaped word in a sidecar is not a block); every error is reduced to a fixed
 * code and its class name. No exception text reaches stdout, stderr or census.json.
 */
import { DatabaseSync } from "node:sqlite"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, relative, resolve, sep } from "node:path"
import { performance } from "node:perf_hooks"
import { fileURLToPath } from "node:url"
import { createFake } from "../../.c0/packages/core/test/acf/context/fake"
import { decodeRow } from "../../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../../lib/host/v2/capability"
import { defaultConfig, deepCloneConfig } from "../../lib/config"
import { importV1Session } from "../../lib/host/v2/import"
import { extractV1Session, createV1ImportCounterRegistry } from "../../lib/v1-import/extract"
import type { V1ImportPacket, V1ImportResidual } from "../../lib/v1-import/packet"
import { projectV1, importerSetup, type ProjectionJob, type ProjectionResult } from "./icm3-m3d-host-import"

/** The throwaway run root, from ICM_TEST_RUN_ROOT; needed only when a command names no root. */
const runRoot = () => {
    const r = process.env.ICM_TEST_RUN_ROOT
    if (!r) throw new Error("Set ICM_TEST_RUN_ROOT to a throwaway run folder")
    return r
}
export const CENSUS_FORMAT = "icm.m3d-dry-run-census/1"
const COPY_FORMAT = "icm.m3d-dry-run-copy/1"

type Row = { id: string; session_id: string; time_created: number; time_updated: number; data: string }
type PartRow = Row & { message_id: string }
interface Copy {
    format: typeof COPY_FORMAT
    session: { id: string; parentID: string | null; agent: string | null }
    rows: { message: Row[]; part: PartRow[] }
    sidecar: { name: string; text: string } | null
}

/** Paths are compared case-insensitively (Windows); `inside` requires a real descendant. */
function inside(root: string, path: string): boolean {
    const rel = relative(resolve(root).toLowerCase(), resolve(path).toLowerCase())
    return rel !== "" && !rel.startsWith("..") && !rel.includes(":") && !rel.startsWith(sep)
}
function requireRun(run: string, root: string) {
    if (!inside(root, run)) throw new Error(`--run must lie under ${root}: ${run}`)
}

const ID = /\b(?:ses|msg|prt|call|toolu|tool|ctx)_[A-Za-z0-9_-]+|\bb\d+\b/g
/** Identifier-shaped tokens of `text`; with `trusted`, only those in it: the session's own keys, plus the
 *  block labels its extracted graph creates. Free text can contain ID-shaped words (a malformed sidecar's
 *  `b123…` included), so real-session output always passes `trusted`. */
export const idsOnly = (text: string | undefined, trusted?: ReadonlySet<string>): string[] =>
    [...new Set(text?.match(ID) ?? [])].filter((id) => !trusted || trusted.has(id)).slice(0, 20)
/** Block labels the packet's certified graph creates; a refused or labels-only packet has none. */
function graphBlockLabels(packet: V1ImportPacket): string[] {
    const records = (packet.graph as { records?: unknown } | null)?.records
    if (!Array.isArray(records)) return []
    return records.flatMap((wrapper: any) => {
        const id = wrapper?.kind === "recorded-v6-exact-compress" ? wrapper.record?.createdBlockId : wrapper?.createdBlockId
        return Number.isSafeInteger(id) && id > 0 ? [`b${id}`] : []
    })
}
/** A copy's own keys: session, message and part row IDs, and the call IDs of its tool parts. */
function trustedIds(copy: Copy): Set<string> {
    const ids = new Set<string>([copy.session.id])
    for (const row of copy.rows.message) ids.add(row.id)
    for (const row of copy.rows.part) {
        ids.add(row.id)
        try {
            const data = JSON.parse(row.data)
            if (data?.type === "tool" && typeof data.callID === "string") ids.add(data.callID)
        } catch {
            // An unparsable part contributes only its row key.
        }
    }
    return ids
}
const kind = (error: unknown) => (error instanceof Error ? error.name : typeof error)
const residualCounts = (residuals: readonly V1ImportResidual[]) =>
    residuals.map((item) => ({ code: item.code, kind: item.kind, count: item.count }))

export interface SampleInput {
    run: string
    sourceDb: string
    sourceStorage: string
    sessions?: readonly string[]
    recent?: number
    days?: number
    now?: number
    /** Tests only: the throwaway root the run must lie under. */
    root?: string
}
export function sample(input: SampleInput): { sessions: string[]; copies: string } {
    const root = input.root ?? runRoot()
    requireRun(input.run, root)
    for (const source of [input.sourceDb, input.sourceStorage])
        if (inside(input.run, source) || resolve(source).toLowerCase() === resolve(input.run).toLowerCase())
            throw new Error(`a source must not lie inside the run folder: ${source}`)
    const copies = join(input.run, "copies")
    mkdirSync(copies, { recursive: true })
    const db = new DatabaseSync(input.sourceDb, { readOnly: true })
    try {
        const columns = new Set(
            (db.prepare("SELECT name FROM pragma_table_info('session')").all() as { name: string }[]).map((c) => c.name),
        )
        let ids = [...(input.sessions ?? [])]
        if (!ids.length) {
            if (!input.recent || input.recent < 1) throw new Error("give --sessions or --recent <n>")
            const since = (input.now ?? Date.now()) - (input.days ?? 28) * 86_400_000
            ids = (
                db
                    .prepare("SELECT id FROM session WHERE time_updated >= ? ORDER BY time_updated DESC LIMIT ?")
                    .all(since, input.recent) as { id: string }[]
            ).map((row) => row.id)
        }
        const agent = columns.has("agent") ? "agent" : "NULL AS agent"
        const sessionQuery = db.prepare(`SELECT id, parent_id, ${agent} FROM session WHERE id = ?`)
        const messageQuery = db.prepare(
            "SELECT id, session_id, time_created, time_updated, data FROM message WHERE session_id = ?",
        )
        const partQuery = db.prepare(
            "SELECT id, message_id, session_id, time_created, time_updated, data FROM part WHERE session_id = ?",
        )
        for (const id of ids) {
            const session = sessionQuery.get(id) as { id: string; parent_id: string | null; agent: string | null } | undefined
            if (!session) throw new Error(`session not found: ${id}`)
            const message = messageQuery.all(id) as unknown as Row[]
            const part = partQuery.all(id) as unknown as PartRow[]
            let sidecar: Copy["sidecar"] = null
            for (const folder of ["icm", "dcp"]) {
                const path = join(input.sourceStorage, folder, `${id}.json`)
                if (existsSync(path)) {
                    sidecar = { name: `${folder}/${id}.json`, text: readFileSync(path, "utf8") }
                    break
                }
            }
            const copy: Copy = {
                format: COPY_FORMAT,
                session: { id, parentID: session.parent_id ?? null, agent: session.agent ?? null },
                rows: { message, part },
                sidecar,
            }
            writeFileSync(join(copies, `${id}.json`), JSON.stringify(copy), { flag: "wx" })
        }
        return { sessions: ids, copies }
    } finally {
        db.close()
    }
}

export interface CensusSession {
    session: string
    child: boolean
    agent: string | null
    v1: { messages: number; parts: number; sidecar: string | null }
    extract:
        | { sidecarVersion: number | null; refusal: { code: string; ids: string[] } | null; labels: number; records: number }
        | { error: string }
    projection: { rows: number; warnings: number; normalized: number } | { failed: string[] }
    import:
        | { status: "dry-run"; summary: Record<string, number | boolean>; normalized: number }
        | { status: "refused"; code: string; ids: string[] }
        | { status: "error"; stage: "copy" | "extract" | "import"; kind: string }
        | { status: "skipped" }
    residuals: { code: string; kind: string; count: number }[]
    milliseconds: { extract: number; import: number }
}
export interface Census {
    format: typeof CENSUS_FORMAT
    policy: { enabled: boolean; disabledAgents: string[]; source: "default" | "flags" }
    sessions: CensusSession[]
    totals: { sessions: number; dryRunClean: number; dryRunWithLoss: number; refused: number; errors: number }
    /** Numbered across the sample, for Sean's decision: each loss and each refusal, with its session. */
    numbered: string[]
}

const failedEntry = (session: string, stage: "copy" | "extract", error: unknown, copy?: Copy): CensusSession => ({
    session,
    child: copy ? copy.session.parentID !== null : false,
    agent: copy?.session.agent ?? null,
    v1: { messages: copy?.rows.message.length ?? 0, parts: copy?.rows.part.length ?? 0, sidecar: copy?.sidecar ? copy.sidecar.name.split("/")[0] : null },
    extract: { error: kind(error) },
    projection: { failed: [] },
    import: { status: "error", stage, kind: kind(error) },
    residuals: [],
    milliseconds: { extract: 0, import: 0 },
})

export async function census(input: {
    run: string
    disabledAgents?: readonly string[]
    enabled?: boolean
    root?: string
}): Promise<Census> {
    requireRun(input.run, input.root ?? runRoot())
    const config = deepCloneConfig(defaultConfig)
    const flags = input.disabledAgents !== undefined || input.enabled !== undefined
    if (input.disabledAgents) config.contextAwareness.disabledAgents = [...input.disabledAgents]
    if (input.enabled !== undefined) config.enabled = input.enabled
    const registry = await createV1ImportCounterRegistry()
    const folder = join(input.run, "copies")
    const sessions: CensusSession[] = []
    const copies: Copy[] = []
    for (const name of readdirSync(folder).filter((n) => n.endsWith(".json")).sort()) {
        // The file name is a session ID sample() wrote; nothing else of an unreadable copy is reported.
        const id = name.slice(0, -".json".length)
        try {
            const copy = JSON.parse(readFileSync(join(folder, name), "utf8")) as Copy
            if (copy.format !== COPY_FORMAT || copy.session?.id !== id) throw new TypeError("not a census copy")
            copies.push(copy)
        } catch (error) {
            sessions.push(failedEntry(id, "copy", error))
        }
    }
    const jobs: ProjectionJob[] = copies.map((copy) => ({
        name: copy.session.id,
        session: { id: copy.session.id, parentID: copy.session.parentID, agent: copy.session.agent, title: null },
        rows: copy.rows,
    }))
    // One isolated child serves the batch; if it fails, isolate the failing sessions one by one.
    const prepared = importerSetup()
    const projected = new Map<string, ProjectionResult | Error>()
    try {
        for (const result of projectV1(jobs, prepared)) projected.set(result.name, result)
    } catch {
        for (const job of jobs)
            try {
                projected.set(job.name, projectV1([job], prepared)[0])
            } catch (error) {
                projected.set(job.name, error instanceof Error ? error : new Error(String(error)))
            }
    }
    for (const copy of copies) {
        const sessionID = copy.session.id
        const trusted = trustedIds(copy)
        const started = performance.now()
        let packet: V1ImportPacket
        try {
            packet = await extractV1Session({
                sessionID,
                rows: copy.rows,
                sidecar: copy.sidecar ? { bytes: Buffer.from(copy.sidecar.text, "utf8"), path: copy.sidecar.name } : null,
                icmVersion: "m3d-dry-run-census",
            })
        } catch (error) {
            sessions.push(failedEntry(sessionID, "extract", error, copy))
            continue
        }
        const extracted = performance.now()
        for (const label of graphBlockLabels(packet)) trusted.add(label)
        const projection = projected.get(sessionID)!
        const entry: CensusSession = {
            session: sessionID,
            child: copy.session.parentID !== null,
            agent: projection instanceof Error ? copy.session.agent : (projection.importer.session.agent ?? null),
            v1: { messages: copy.rows.message.length, parts: copy.rows.part.length, sidecar: copy.sidecar ? copy.sidecar.name.split("/")[0] : null },
            extract: {
                sidecarVersion: packet.source.sidecarVersion,
                refusal: packet.refusal ? { code: packet.refusal.code, ids: idsOnly(packet.refusal.detail, trusted) } : null,
                labels: packet.labels.length,
                records: Array.isArray((packet.graph as any)?.records) ? (packet.graph as any).records.length : 0,
            },
            projection:
                projection instanceof Error
                    ? { failed: idsOnly(projection.message, trusted) }
                    : { rows: projection.rows.length, warnings: projection.importer.warnings.length, normalized: projection.normalized.length },
            import: { status: "skipped" },
            residuals: residualCounts(packet.residuals),
            milliseconds: { extract: Math.round(extracted - started), import: 0 },
        }
        if (!(projection instanceof Error)) {
            try {
                const rows = projection.rows.map((row) => ({ seq: row.seq, message: decodeRow(row.message as any) }))
                const fake = createFake(rows, { sessionID, ...(copy.session.parentID ? { parentID: copy.session.parentID } : {}) } as any)
                await fake.domain.register({ ...FOUNDATION_OWNER, owns: async () => true } as any)
                const report = await importV1Session({
                    core: fake.domain as any,
                    sessionID: sessionID as any,
                    packet,
                    config,
                    facts: { agent: entry.agent ?? undefined, parentID: copy.session.parentID ?? undefined },
                    registry,
                    apply: false,
                })
                entry.import =
                    report.status === "refused"
                        ? { status: "refused", code: report.code, ids: idsOnly(report.detail, trusted) }
                        : { status: "dry-run", summary: { ...report.summary }, normalized: report.normalized }
                entry.residuals = residualCounts(report.residuals)
            } catch (error) {
                entry.import = { status: "error", stage: "import", kind: kind(error) }
            }
        }
        entry.milliseconds.import = Math.round(performance.now() - extracted)
        sessions.push(entry)
    }
    sessions.sort((a, b) => (a.session < b.session ? -1 : a.session > b.session ? 1 : 0))
    const numbered: string[] = []
    for (const entry of sessions) {
        if (entry.import.status === "refused")
            numbered.push(`${entry.session}: refused ${entry.import.code}${entry.import.ids.length ? ` (${entry.import.ids.join(", ")})` : ""}`)
        if (entry.import.status === "error") numbered.push(`${entry.session}: ${entry.import.stage} error (${entry.import.kind})`)
        if ("failed" in entry.projection && entry.import.status !== "error") numbered.push(`${entry.session}: host projection failed`)
        for (const item of entry.residuals)
            if (item.kind === "loss") numbered.push(`${entry.session}: ${item.code} x${item.count}`)
    }
    const loss = (entry: CensusSession) => entry.residuals.some((item) => item.kind === "loss")
    const result: Census = {
        format: CENSUS_FORMAT,
        policy: {
            enabled: config.enabled,
            disabledAgents: [...config.contextAwareness.disabledAgents],
            source: flags ? "flags" : "default",
        },
        sessions,
        totals: {
            sessions: sessions.length,
            dryRunClean: sessions.filter((e) => e.import.status === "dry-run" && !loss(e)).length,
            dryRunWithLoss: sessions.filter((e) => e.import.status === "dry-run" && loss(e)).length,
            refused: sessions.filter((e) => e.import.status === "refused").length,
            errors: sessions.filter((e) => e.import.status === "error" || e.import.status === "skipped").length,
        },
        numbered: numbered.map((line, index) => `${index + 1}. ${line}`),
    }
    writeFileSync(join(input.run, "census.json"), JSON.stringify(result, null, 2) + "\n")
    return result
}

export function clean(input: { run: string; root?: string }): void {
    requireRun(input.run, input.root ?? runRoot())
    const copies = join(input.run, "copies")
    rmSync(copies, { recursive: true, force: true })
    if (existsSync(copies)) throw new Error(`copies still present: ${copies}`)
}

/** The command line, behind one error boundary: a failure prints its command and error class, never text. */
export async function runCli(argv: readonly string[], options: { root?: string } = {}): Promise<number> {
    const fail = (error: unknown) => {
        process.stderr.write(JSON.stringify({ error: `${argv[0] ?? "census"} failed`, kind: kind(error) }) + "\n")
        process.exitCode = 1
    }
    process.on("uncaughtException", fail)
    process.on("unhandledRejection", fail)
    try {
        const [command, ...rest] = argv
        const args = new Map<string, string>()
        for (let index = 0; index < rest.length; index += 2) args.set(rest[index], rest[index + 1] ?? "")
        const run = args.get("--run")
        if (!run) throw new Error("--run is required")
        if (command === "sample") {
            const out = sample({
                run,
                sourceDb: args.get("--source-db") ?? "",
                sourceStorage: args.get("--source-storage") ?? "",
                sessions: args.get("--sessions")?.split(",").filter(Boolean),
                recent: args.has("--recent") ? Number(args.get("--recent")) : undefined,
                days: args.has("--days") ? Number(args.get("--days")) : undefined,
                root: options.root,
            })
            process.stdout.write(JSON.stringify({ sampled: out.sessions.length, sessions: out.sessions }, null, 2) + "\n")
        } else if (command === "census") {
            const result = await census({
                run,
                disabledAgents: args.get("--disabled-agents")?.split(",").filter(Boolean),
                enabled: args.has("--enabled") ? args.get("--enabled") !== "false" : undefined,
                root: options.root,
            })
            process.stdout.write(JSON.stringify({ totals: result.totals, numbered: result.numbered, census: join(run, "census.json") }, null, 2) + "\n")
        } else if (command === "clean") {
            clean({ run, root: options.root })
            process.stdout.write(JSON.stringify({ cleaned: join(run, "copies") }) + "\n")
        } else throw new Error("command must be sample, census or clean")
        return 0
    } catch (error) {
        fail(error)
        return 1
    }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url)))
    process.exitCode = await runCli(process.argv.slice(2))
