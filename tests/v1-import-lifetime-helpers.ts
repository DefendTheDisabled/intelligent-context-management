// Author: FX1 (Associate-Opus, ses_e4247b5a0ffeA2GKDG79dlYdT2) 2026-11-08T20:34-06:00
/**
 * M3d T-IMPORT lifetime helpers (tests/v1-import-lifetime.test.ts). A v1 source (rows plus the
 * sidecar its pinned canonical writer saved) is projected by the REAL host importer, extracted,
 * and imported through C0's fake with every commit batch captured. "v1 after the same revert" is
 * the pin's own restore (FX1's computeOracle) over the v1 history truncated where the v2 revert
 * cut it: v1 drops what no longer survives, by its own rules, never by this file's.
 * Synthetic; no session data.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { importV1Session, type IcmImportReport } from "../lib/host/v2/import"
import { decodeIcmV2State } from "../lib/host/v2/state"
import { CarrierMeta } from "../lib/host/v2/records/meta"
import { mapRows } from "../lib/host/v2/evidence"
import { readRecordHistory } from "../lib/host/v2/records/read"
import { extractV1Session, createV1ImportCounterRegistry } from "../lib/v1-import/extract"
import type { V1ImportPacket } from "../lib/v1-import/packet"
import { projectV1 } from "./instruments/icm3-m3d-host-import"
import {
    GPT,
    Harness,
    Transcript,
    computeOracle,
    engineFor,
    rebuildMessages,
    releaseClock,
    setClock,
    type FixtureSession,
    type Oracle,
    type Pin8,
    type V1Fixture,
} from "./fixtures/v1-import/generate-v1"

export const registry = await createV1ImportCounterRegistry()
const ROOT = join(import.meta.dirname, "fixtures", "v1-import")

/** A v1 session as v1 stored it, with the pin whose loader is "v1" for it. */
export interface V1Source {
    readonly name: string
    readonly session: FixtureSession
    readonly rows: V1Fixture["rows"]
    readonly sidecar: string | null
    /** The canonical build whose restore defines what v1 presents for this sidecar. */
    readonly pin: Pin8
}
export type V2Rows = { seq: number; message: any }[]

/** A committed FX1 fixture and the v2 rows FX2's real host importer wrote for it. */
export function fixture(name: string, pin?: Pin8): { source: V1Source; rows: V2Rows } {
    const v1 = JSON.parse(readFileSync(join(ROOT, "v1", `${name}.json`), "utf8")) as V1Fixture
    const v2 = JSON.parse(readFileSync(join(ROOT, "v2", `${name}.v2.json`), "utf8"))
    return {
        source: {
            name,
            session: v1.session,
            rows: v1.rows,
            sidecar: v1.sidecar,
            pin: pin ?? (name.split(".")[1] as Pin8),
        },
        rows: v2.rows.map((row: any) => ({ seq: row.seq, message: decodeRow(row.message) })),
    }
}

/** The real host importer over sources built in the test (one child process for all). */
export function project(sources: readonly V1Source[]): Map<string, V2Rows> {
    const results = projectV1(
        sources.map((source) => ({
            name: source.name,
            session: source.session,
            rows: source.rows as any,
        })),
    )
    return new Map(
        results.map((result) => [
            result.name,
            result.rows.map((row) => ({ seq: row.seq, message: decodeRow(row.message) })),
        ]),
    )
}

export const extract = (source: V1Source, sidecar: string | null = source.sidecar) =>
    extractV1Session(
        {
            sessionID: source.session.id,
            rows: source.rows as any,
            sidecar:
                sidecar === null
                    ? null
                    : { bytes: Buffer.from(sidecar, "utf8"), path: `fixture:${source.name}` },
            icmVersion: "lifetime-test",
        },
        { registry },
    )

/** C0's fake holding the imported rows, ICM registered as Core holds it, every commit captured. */
export async function host(source: V1Source, rows: V2Rows) {
    const sessionID = source.session.id as any
    const fake = createFake(rows, {
        sessionID,
        ...(source.session.parentID ? { parentID: source.session.parentID } : {}),
    } as any)
    await fake.domain.register({ ...FOUNDATION_OWNER, owns: async () => true } as any)
    const batches: any[] = []
    const core = {
        ...fake.domain,
        commit: async (session: any, input: any) => {
            batches.push(structuredClone(input))
            return fake.domain.commit(session, input)
        },
    }
    return { fake, core, batches, sessionID }
}

export async function importSource(
    source: V1Source,
    rows: V2Rows,
    apply = true,
    packet?: V1ImportPacket,
) {
    const hosted = await host(source, rows)
    packet ??= await extract(source)
    const report = await importV1Session({
        core: hosted.core as any,
        sessionID: hosted.sessionID,
        packet,
        config: deepCloneConfig(defaultConfig),
        facts: { agent: source.session.agent, parentID: source.session.parentID ?? undefined },
        registry,
        apply,
    })
    /** The batch Core accepted as applied (the last commit; the first is its dry run). */
    const batch = hosted.batches.at(-1)
    return { ...hosted, packet, report, batch }
}

export function accepted(report: IcmImportReport) {
    assert.notEqual(
        report.status,
        "refused",
        report.status === "refused" ? `${report.code}: ${report.detail}` : "",
    )
    return report as Extract<IcmImportReport, { status: "dry-run" | "applied" }>
}

export interface Presented {
    /** v2 row IDs the live records hide, companions folded into their user row. */
    readonly omitted: string[]
    readonly active: number[]
    /** Call ID -> journal-prune / journal-body, from ICM's own record reader. */
    readonly forms: Record<string, string>
}

/** What the imported records present, by the window test's rules (v1-import-window.test.ts). */
export async function presented(
    fake: ReturnType<typeof createFake>,
    sessionID: any,
): Promise<Presented> {
    const view = await fake.domain.view(sessionID, { presented: false, bodies: true })
    const state = decodeIcmV2State(view.state)
    const companion = new Map<string, string>()
    for (const seq of state.importedCompanions) {
        const row = view.rows.find((item) => item.seq === seq)
        const parent = view.rows.find((item) => item.seq === seq - 1)
        if (row && parent) companion.set(row.id, parent.id)
    }
    const omitted = new Set<string>()
    for (const entry of view.records) {
        if (entry.retired || entry.masked) continue
        const summaryHide =
            entry.kind === "replace" &&
            entry.record?.kind === "replace" &&
            entry.record.field === "text" &&
            entry.record.value === "" &&
            view.rows.find((row) => row.id === entry.targets[0])?.type === "compaction"
        if (entry.kind === "omit" || summaryHide)
            for (const id of entry.targets) omitted.add(companion.get(id) ?? id)
    }
    const hidden = new Set(
        view.records
            .filter((e) => !e.retired && e.record?.kind === "hideCarrier")
            .map((e) => (e.record as any).carrier),
    )
    const active = view.records
        .filter((e) => e.kind === "carrier" && !e.retired && !e.masked && !hidden.has(e.id))
        .map((e) => CarrierMeta.parse(e.meta).blockId)
        .sort((a, b) => a - b)
    const bodies = await fake.domain.bodies(sessionID, undefined, { presented: false })
    const mapped = mapRows(sessionID, bodies as any, view.rows, state.importedCompanions)
    const history = readRecordHistory(view as any, mapped, state.blockLabelHighWater)
    // An output whose row is omitted presents nothing; v1's managed-output view leaves it out too.
    const parentOf = new Map(
        mapped.messages.flatMap((message) =>
            message.parts.flatMap((part: any) =>
                part.type === "tool" ? [[part.callID, message.info.id] as const] : [],
            ),
        ),
    )
    const forms: Record<string, string> = {}
    for (const [callId, stream] of Object.entries(history.graph.outputs.revisions)) {
        if (omitted.has(parentOf.get(callId) ?? "")) continue
        const kind = stream.revisions.at(-1)!.representation.kind
        forms[callId] =
            kind === "prune"
                ? "journal-prune"
                : kind === "extract-distill"
                  ? "journal-body"
                  : `journal-${kind}`
    }
    return { omitted: [...omitted].sort(), active, forms }
}

/** v1 message IDs whose rows survive in the fake (a merged compaction row stands for its summary). */
export async function survivingV1Ids(
    fake: ReturnType<typeof createFake>,
    sessionID: any,
    packet: V1ImportPacket,
) {
    const ids = new Set(
        (await fake.domain.view(sessionID, { presented: false })).rows.map((row) => String(row.id)),
    )
    if (packet.compaction && ids.has(packet.compaction.userMessageID))
        ids.add(packet.compaction.summaryMessageID)
    return ids
}

/** v1's own presentation of `source` with only `keep` of its messages stored: the pin restores the
 *  saved sidecar over that history (v1's revert deletes messages; the sidecar stays as saved). */
export async function v1Presents(
    source: V1Source,
    keep?: ReadonlySet<string>,
    alias = new Map<string, string>(),
): Promise<Presented> {
    const raw = rebuildMessages(source.rows).filter(
        (message: any) => !keep || keep.has(message.info.id),
    )
    const present = new Set(raw.map((message: any) => message.info.id as string))
    setClock(Date.UTC(2026, 10, 1))
    let oracle: Oracle
    try {
        oracle = await computeOracle(
            await engineFor(source.pin),
            source.session,
            raw,
            source.sidecar,
        )
    } finally {
        releaseClock()
    }
    return {
        // The pin's omission set names floor IDs whether or not they are stored; only stored ones present.
        omitted: oracle.omittedMessageIds
            .filter((id) => present.has(id))
            .map((id) => alias.get(id) ?? id)
            .sort(),
        active: [...oracle.activeBlockIds].sort((a, b) => a - b),
        forms: Object.fromEntries(
            Object.entries(oracle.activeManagedOutputs).filter(([, form]) =>
                form.startsWith("journal-"),
            ),
        ),
    }
}
export const aliasOf = (packet: V1ImportPacket) =>
    new Map(
        packet.compaction
            ? [[packet.compaction.summaryMessageID, packet.compaction.userMessageID]]
            : [],
    )

export const seqOf = async (fake: ReturnType<typeof createFake>, sessionID: any, id: string) => {
    const row = (await fake.domain.view(sessionID, { presented: false })).rows.find(
        (item) => item.id === id,
    )
    assert.ok(row, `row ${id}`)
    return row.seq
}

// ---------------------------------------------------------------------------------------------
// A producer-faithful legacy session written by canonical v1 itself (pin 92e6c4f4): two CB-3
// degraded applications. v1's execute-management commits no exact record when its boundary
// cannot be resolved (two execute-management parts in the authoring message, and no invocation
// call ID): `buildDegradedCommitCandidate` writes one `legacy-compress` record per created block,
// extends the global legacy floor with the batch's direct message IDs, and gives a retained
// parent's unpreserved sibling a `compress-induced` prune, always `legacy-unanchored`
// (staged-queue.ts buildDegradedCommitCandidate; output-authority-graded-revisions.ts:20).
// ---------------------------------------------------------------------------------------------
const RAW = (name: string) =>
    Array.from(
        { length: 24 },
        (_, i) => `${name} line ${String(i + 1).padStart(2, "0")}: synthetic module content.`,
    ).join("\n")

/** Canonical v1 (pin 92e6c4f4) applying two queues from ONE assistant message: a prune executed,
 *  then another prune staged and executed in that same message. v1 records two `tool-call`
 *  boundaries on the same message, told apart only by their execute call IDs. */
export async function twoExecutesInOneRow() {
    const pin: Pin8 = "92e6c4f4"
    const v1 = await engineFor(pin)
    const session: FixtureSession = {
        id: "ses_v1fx_lt3",
        parentID: null,
        agent: "build",
        title: "Synthetic two-execute row",
    }
    const t = new Transcript("lt3", session, 41 * 3_600_000, GPT)
    const h = await Harness.start(v1, t)
    t.user([{ text: "Synthetic task: read two modules." }])
    const w = t.beginAssistant()
    await h.request(w)
    t.text(w, "Reading.")
    const [one, two] = ["one", "two"].map((name) =>
        t.tool(w, "read", { filePath: `/synthetic/${name}.ts` }, RAW(name), `${name}.ts`),
    )
    t.finish(w, 12_000)
    t.user([{ text: "Drop both reads." }])
    const m = t.beginAssistant()
    await h.request(m)
    h.openPhase()
    await h.manage(m, "prune", { ids: [h.outputRef(one.callID)] })
    t.finish(m, 13_000)
    const e = t.beginAssistant()
    await h.request(e)
    const first = await h.executeIn(e)
    await h.manage(e, "prune", { ids: [h.outputRef(two.callID)] })
    const second = await h.executeIn(e)
    t.finish(e, 12_500)
    h.closePhase()
    t.user([{ text: "Continue." }])
    const last = t.beginAssistant()
    await h.request(last)
    t.text(last, "Continuing.")
    t.finish(last, 9_000, "stop")
    const sidecar = await h.save()
    return {
        source: { name: "lt3", session, rows: t.rows(), sidecar, pin } as V1Source,
        execute: e,
        calls: { first: first.callID, second: second.callID },
        targets: { first: one.callID, second: two.callID },
    }
}

export interface DegradedSession {
    readonly source: V1Source
    readonly ids: Record<
        | "task"
        | "alpha"
        | "mixed"
        | "pair"
        | "notes"
        | "consolidate"
        | "stage1"
        | "execute1"
        | "next"
        | "epsilon"
        | "notes2"
        | "again"
        | "stage2"
        | "execute2",
        string
    >
    /** The retained parent's preserved output and its compress-induced sibling. */
    readonly keep: string
    readonly sibling: string
}

export async function degradedLegacySession(): Promise<DegradedSession> {
    const pin: Pin8 = "92e6c4f4"
    const v1 = await engineFor(pin)
    const session: FixtureSession = {
        id: "ses_v1fx_lt1",
        parentID: null,
        agent: "build",
        title: "Synthetic CB-3 legacy session",
    }
    const t = new Transcript("lt1", session, 40 * 3_600_000, GPT)
    const h = await Harness.start(v1, t)
    const work = async (text: string, reads: string[] = [], input = 12_000) => {
        const id = t.beginAssistant()
        await h.request(id)
        t.text(id, text)
        const calls = reads.map((name) =>
            t.tool(id, "read", { filePath: `/synthetic/${name}.ts` }, RAW(name), `${name}.ts`),
        )
        t.finish(id, input, reads.length ? "tool-calls" : "stop")
        return { id, calls }
    }
    /** v1's own staging tools in one message, then an execute whose boundary v1 cannot resolve. */
    const degraded = async (stage: (m: string) => Promise<void>) => {
        const m = t.beginAssistant()
        await h.request(m)
        h.openPhase()
        await stage(m)
        t.finish(m, 16_000)
        const e = t.beginAssistant()
        await h.request(e)
        const first = t.call(e, "execute-management", {})
        const second = t.call(e, "execute-management", {})
        h.refresh()
        const output = String(
            await v1.createExecuteTool(h.context).execute(
                {},
                {
                    sessionID: session.id,
                    messageID: e,
                    agent: session.agent,
                    directory: "",
                    worktree: "",
                    abort: new AbortController().signal,
                    metadata() {},
                    ask: async () => {},
                },
            ),
        )
        assert.equal(h.state.stagedOps.length, 0, `degraded execute applied: ${output}`)
        t.complete(first, output, "execute-management")
        t.complete(second, output, "execute-management")
        t.finish(e, 15_000)
        h.closePhase()
        return { m, e }
    }
    const task = t.user([{ text: "Synthetic task: survey the modules." }])
    const alpha = await work("Reading alpha.", ["alpha"])
    const mixed = t.user([
        { text: "Also weigh this listing." },
        { text: "Generated listing: alpha.ts, gamma.ts, delta.ts", synthetic: true },
    ])
    const pair = await work("Two more reads.", ["gamma", "delta"], 14_000)
    const notes = await work("Notes: gamma holds the parser.", [], 15_000)
    const consolidate = t.user([{ text: "Consolidate before continuing." }])
    const a1 = await degraded(async (m) => {
        await h.promote([h.ref(mixed)])
        await h.manage(m, "compress", {
            topic: "Survey",
            content: {
                startId: h.ref(alpha.id),
                endId: h.ref(notes.id),
                summary: "alpha and delta are helpers; gamma (kept) parses.",
            },
            preserve: [h.outputRef(pair.calls[0].callID)],
        })
    })
    const next = t.user([{ text: "Now the remaining module." }])
    const epsilon = await work("Reading epsilon.", ["epsilon"], 13_000)
    const notes2 = await work("Notes: epsilon formats output.", [], 14_000)
    const again = t.user([{ text: "Fold that too." }])
    const a2 = await degraded(async (m) => {
        await h.manage(m, "compress", {
            topic: "Epsilon",
            content: {
                startId: h.ref(epsilon.id),
                endId: h.ref(notes2.id),
                summary: "epsilon formats output.",
            },
        })
    })
    t.user([{ text: "Continue." }])
    await work("Continuing.", [], 9_000)
    const sidecar = await h.save()
    return {
        source: { name: "lt1", session, rows: t.rows(), sidecar, pin },
        ids: {
            task,
            alpha: alpha.id,
            mixed,
            pair: pair.id,
            notes: notes.id,
            consolidate,
            stage1: a1.m,
            execute1: a1.e,
            next,
            epsilon: epsilon.id,
            notes2: notes2.id,
            again,
            stage2: a2.m,
            execute2: a2.e,
        },
        keep: pair.calls[0].callID,
        sibling: pair.calls[1].callID,
    }
}
