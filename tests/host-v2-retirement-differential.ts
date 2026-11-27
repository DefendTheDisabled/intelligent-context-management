// Author: Assistant-Sonnet 2026-10-31T23:25-05:00
// Edited by: Associate-GPT 2026-11-04T15:56-06:00 — allocate the retirement/revert witness above the durable sequence clock.
// R74 owner-retirement semantics as a permanent semantic differential. The test that runs these
// subcases is appended to host-v2-lineage-differential.test.ts; this module is not a *.test.ts.
//
// R74: Core's SDK applies a linked record by its STORED anchor, not by carrier liveness (`applies`:
// lineage.get(unit) ?? own anchorSeq in the population), so a unit member whose carrier was
// owner-retired keeps presenting. The 1004 comparisons in the lineage differential compare only
// selected record IDs against the SDK; they cannot see what readRecordGraph/readPolicyView build
// from those records. This file compares what is PRESENTED.
//
// Per state, three renderings, each also held to literal expected shapes and graph facts:
//   1. Core: the fake's presentation (`bodies/view presented:true`, or `drive.present({population})`).
//   2. ICM: the actual `readPolicyView` (readRecordGraph + retained v1 applyManagement). The reader
//      call alone sits inside `assert.doesNotReject`; imports and fixture setup stay outside it.
//   3. Retained v1: the PINNED 92e6c4f `applyManagement` over native messages and a FLOOR +
//      legacy-unanchored state written here from literals; it never reads the reader under test.
//
// LIMITS (a pass proves no more than this):
//   - Initial states are direct Core packets that pass the fake's real `validate`; R79 then runs
//     actual compress/execute handlers on both current and independently seeded native views. Raw
//     owner retirement (`commit({author:{kind:"preparation"}, retire:[ids]})`) is NOT a v1 tool
//     operation. Real-tool prune bN + raw retire is covered by the parent's summary tests.
//   - `lo` populations use A1's documented `view.population` override with the fake's test-only
//     `drive.present({population})`. They are NOT a real kept-cut; nothing here is a converter claim.
//   - Retained-v1 equality is by presented shape (v1's Uc+As pair stands for Core's one compaction
//     row). A block returned by a retired consumer is modelled in v1 as a legacy block plus the
//     floor, which renders identically; it is not an exact-compress record.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import * as runtime from "@opencode/plugin/promise/acf-context"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import {
    SESSION,
    decodeRow,
    facts as preRenderFacts,
} from "../.c0/packages/core/test/acf/context/suite"
import type { StoredRow as CoreRow } from "../.c0/packages/plugin/src/promise/acf-context"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createSessionState } from "../lib/state/state"
import { defaultConfig } from "../lib/config"
import { readPolicyView, type RecordsSession } from "../lib/host/v2/policy-view"
import { mapRows, type StoredRow } from "../lib/host/v2/evidence"
import { CoreRecordReadRefusal } from "../lib/host/v2/records/errors"
import type { CoreRecord, RecordCore } from "../lib/host/v2/records/types"
import { REMOVED_TOOL_OUTPUT_REPLACEMENT } from "../lib/messages/active-representation"
import { V1_PIN } from "./host-v2-m1f-v1"
import { v1PhaseOracle } from "./v1-phase-oracle"
import { setHostToolBinding, V2_HOST_BINDING } from "../lib/host/tool-binding"
import { policyRecords, readAppliedCallEvidence } from "../lib/host/v2/records/read"
import { readRecordGraph } from "./host-v2-record-oracle"
import { recordsToolBridge } from "../lib/host/v2/records/tool-bridge"
import { planApplicationAppliedCalls } from "../lib/host/v2/applied-calls"
import { createCompressTool } from "../lib/tools/compress"
import { createExecuteTool } from "../lib/tools/execute"
import { recordTestPolicy } from "./host-v2-record-test-policy"
import {
    establishExactAcceptedReading,
    establishExactOwningCurrency,
} from "./ordinary-epoch-fixture"
import { nativeV1Harness, nativeIdentity, nativeUsage } from "./host-v2-m1g-native"
import { stageOperation, resolveAuthoredKey } from "../lib/state/staged-queue"
import { recomposeStagedPlan } from "../lib/state/bind"
import { resolveQueueCurrencyIdentity } from "../lib/messages/overflow-protection"
import { formatMessageRef, mintCallIdFragment, parseCompoundRef } from "../lib/ref-grammar"

type Fake = ReturnType<typeof createFake>
type Id = CoreRow["message"]["id"]
const MAX = Number.MAX_SAFE_INTEGER
const logger: any = { info() {}, warn() {}, debug() {}, error() {}, forSession: () => logger }
const id = (name: string) => `msg_${name}` as Id
const short = (value: string) => value.replace(/^msg_/, "")

// ---------------------------------------------------------------------------------------------
// Rows. A staging call sits at 8+2n and its execute call at 9+2n, as the compiler binds them.
// ---------------------------------------------------------------------------------------------
const row = (seq: number, name: string, type: string, extra: object = {}): CoreRow => ({
    seq,
    message: decodeRow({
        id: id(name),
        type,
        time: { created: seq, ...(type === "assistant" ? { completed: seq + 1 } : {}) },
        ...(type === "assistant"
            ? { agent: "build", model: { providerID: "test", id: "model" }, content: [] }
            : {}),
        ...extra,
    }),
})
const call = (callID: string, name: string, input: object, output: string) => ({
    type: "tool",
    id: callID,
    name,
    state: { status: "completed", input, content: [{ type: "text", text: output }] },
    time: { created: 2, completed: 3 },
})
const text = (value: string) => ({ type: "text", text: value })
const READ_RAW = "READ-RAW output of the first file. ".repeat(20)
const EDIT_RAW = "EDIT-RAW result of the applied change. ".repeat(10)
const HOLD_RAW = "HOLD-RAW output of the preserved file. ".repeat(20)
const SUMMARY_RAW = "Prior checkpoint summary text. ".repeat(30)
const stageSeq = (n: number) => 8 + 2 * n
const stage = (n: number) =>
    row(stageSeq(n), `stage${n}`, "assistant", {
        content: [call(`call_STAGE${n}`, "compress", { topic: "consolidate" }, "staged")],
    })
const exec = (n: number) =>
    row(stageSeq(n) + 1, `exec${n}`, "assistant", {
        content: [call(`call_EXEC${n}`, "execute-management", {}, "Executed.")],
    })
/** goal, a..e (omittable), parent (three tool calls), n management batches, tail. */
function historyRows(batches: 1 | 2 | 3): CoreRow[] {
    return [
        row(1, "goal", "user", { text: "Goal: settle the retirement semantics." }),
        row(2, "a", "user", { text: "Alpha: the first request. ".repeat(20) }),
        row(3, "b", "assistant", { content: [text("Bravo: the first findings. ".repeat(20))] }),
        row(4, "c", "user", { text: "Charlie: the follow-up. ".repeat(20) }),
        row(5, "d", "assistant", { content: [text("Delta: the second findings. ".repeat(20))] }),
        row(6, "e", "user", { text: "Echo: more context. ".repeat(20) }),
        row(7, "parent", "assistant", {
            content: [
                text("Reading three files. "),
                call("call_read", "read", { path: "src/read.ts" }, READ_RAW),
                call(
                    "call_edit",
                    "edit",
                    { filePath: "src/edit.ts", oldString: "a", newString: "b" },
                    EDIT_RAW,
                ),
                call("call_hold", "read", { path: "src/hold.ts" }, HOLD_RAW),
            ],
        }),
        ...[1, 2, 3].slice(0, batches).flatMap((n) => [stage(n), exec(n)]),
        row(batches === 3 ? 18 : 14, "tail", "user", { text: "Latest instruction remains." }),
    ]
}
/** A completed ordinary checkpoint (the Q-AF "As") with a later row to anchor on. */
const summaryRows = (): CoreRow[] => [
    row(0, "goal", "user", { text: "Goal: settle the retirement semantics." }),
    row(1, "checkpoint", "compaction", {
        status: "completed",
        reason: "manual",
        summary: SUMMARY_RAW,
    }),
    row(2, "r", "user", { text: "Continue with the later findings." }),
    row(3, "body", "assistant", { content: [text("Later findings. ".repeat(20))] }),
    stage(1),
    exec(1),
    row(14, "tail", "user", { text: "Latest instruction remains." }),
]

// ---------------------------------------------------------------------------------------------
// Raw Core packets, with ICM metadata in the shapes compile.ts emits and the proven fixtures use
// (host-v2-records `unitRecords`, the consumed-effect checkpoint).
// ---------------------------------------------------------------------------------------------
const author = (n: number) =>
    ({ kind: "tool-call", messageID: id(`exec${n}`), callID: `call_EXEC${n}` }) as const
const executor = (n: number) => ({ executor: `call_EXEC${n}` })
const staged = (n: number) => ({ seq: stageSeq(n), callId: `call_STAGE${n}` })
const omit = (rid: string, unit: string, lo: number, hi: number, keep: string[], n = 1) =>
    ({
        id: rid,
        kind: "omit",
        intervals: [{ lo, hi }],
        keep: keep.map(id),
        unit,
        meta: { v: 2, kind: "exact-compress", ...executor(n) },
    }) satisfies CoreRecord
const carrier = (
    rid: string,
    anchor: string,
    summary: string,
    block: number,
    n: number,
    range: readonly [number, number],
    direct: readonly (readonly [number, number])[],
    extra: object = {},
) =>
    ({
        id: rid,
        kind: "carrier",
        anchor: id(anchor),
        text: `${summary}\n<icm-id>b${block}</icm-id>`,
        meta: {
            v: 2,
            kind: "exact-compress",
            blockId: block,
            authored: staged(n),
            range: { startSeq: range[0], endSeq: range[1] },
            direct,
            preserve: [],
            effects: [],
            ...executor(n),
            ...extra,
        },
    }) satisfies CoreRecord
const inducedMeta = {
    v: 2,
    kind: "tool",
    source: "compress-induced",
    form: "prune",
    authored: staged(1),
    ...executor(1),
}
const inducedPrune = (rid: string, unit: string, parent: string, callID: string) =>
    ({
        id: rid,
        kind: "replace",
        field: "tool.output",
        target: { messageID: id(parent), callID },
        value: REMOVED_TOOL_OUTPUT_REPLACEMENT,
        unit,
        meta: inducedMeta,
    }) satisfies CoreRecord
const inducedDrop = (rid: string, unit: string, parent: string, callID: string) =>
    ({
        id: rid,
        kind: "dropItem",
        target: { messageID: id(parent), callID },
        unit,
        meta: inducedMeta,
    }) satisfies CoreRecord

/** Case 1. An ICM omit-only unit: one omission and its carrier. */
const omitOnlyUnit = (): CoreRecord[] => [
    omit("u1-omit", "u1", 2, 4, []),
    carrier("u1", "a", "Summary of the first exchange.", 1, 1, [2, 4], [[2, 4]]),
]
/** Case 2. A Q-AF As-only unit: the mandatory linked blank on the checkpoint, no omission. */
const asOnlyUnit = (): CoreRecord[] => [
    {
        id: "qaf-hide",
        kind: "replace",
        field: "text",
        target: { messageID: id("checkpoint") },
        value: "",
        unit: "qaf",
        meta: { v: 2, kind: "exact-compress", ...executor(1) },
    },
    carrier("qaf", "r", "Summary replacing the checkpoint.", 1, 1, [1, 1], [[1, 1]]),
]
/** Case 3. P compresses around a parent it holds (call_hold preserved): read pruned, edit dropped. */
const survivingRevisionUnit = (): CoreRecord[] => {
    const effect = (callId: string) => ({
        callId,
        parentSeq: 7,
        disposition: "surviving-revision",
        parentBases: ["authored-retained"],
    })
    return [
        omit("p-omit", "p", 2, 7, ["parent"]),
        inducedPrune("p-read", "p", "parent", "call_read"),
        inducedDrop("p-edit", "p", "parent", "call_edit"),
        carrier("p", "a", "Summary of the consolidated turns.", 1, 1, [2, 7], [[2, 6]], {
            preserve: [{ callId: "call_hold", parentSeq: 7, reason: "authored-preserve" }],
            effects: [effect("call_read"), effect("call_edit")],
        }),
    ]
}
/** Cases 4, 5. B (b1) omits b..c; A (b2) consumes B and omits a..e from an earlier anchor. */
const consumedUnitB = (): CoreRecord[] => [
    omit("b-omit", "B", 3, 4, []),
    carrier("B", "b", "Summary of the second exchange.", 1, 1, [3, 4], [[3, 4]]),
]
const consumingUnitA = (): CoreRecord[] => [
    omit("a-omit", "A", 2, 6, [], 2),
    // A directly selects b/c again. D is [2,6], NOT O minus B's [3,4].
    carrier("A", "a", "Summary of everything so far.", 2, 2, [2, 6], [[2, 6]]),
]
const consumes = [
    { by: "a-omit", ids: ["b-omit"] },
    { by: "A", ids: ["B"] },
]

// ---------------------------------------------------------------------------------------------
// Core fake driving.
// ---------------------------------------------------------------------------------------------
async function setup(rows: CoreRow[]): Promise<Fake> {
    const core = createFake(rows, { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, labels: null, owns: async () => true })
    assert.equal(await core.drive.enroll(preRenderFacts()), true, "the fixture session enrolls")
    return core
}
const coldCopy = (core: Fake): Fake =>
    createFake([], { sessionID: SESSION, snapshot: core.drive.snapshot() })
const records = async (core: Fake) =>
    (await core.domain.view(SESSION, { presented: false })).records
async function commit(
    core: Fake,
    who: ReturnType<typeof author>,
    batch: CoreRecord[],
    supersede: readonly { by: string; ids: string[] }[] = [],
) {
    const { revision } = await core.domain.view(SESSION, { presented: false })
    const result = await core.domain.commit(SESSION, {
        base: revision,
        author: who,
        records: batch,
        ...(supersede.length ? { supersede } : {}),
    })
    assert.equal(result.ok, true, JSON.stringify(result))
}
/** RAW OWNER RETIREMENT. Not a v1 tool operation: no records, only the retire stamp. */
async function ownerRetire(core: Fake, ids: string[]) {
    const { revision } = await core.domain.view(SESSION, { presented: false })
    const result = await core.domain.commit(SESSION, {
        base: revision,
        author: { kind: "preparation" },
        records: [],
        retire: ids,
    })
    assert.equal(result.ok, true, JSON.stringify(result))
    return result.ok ? (result.closure ?? []) : []
}
/**
 * Orphans from Core's own data: an unretired member whose carrier is ACTUALLY retired. A carrier
 * merely absent from some population projection is not retired. `lineage` and `applies` are the
 * SDK's own exports, evaluated for the stated population.
 */
async function orphans(core: Fake, lo = 0) {
    const all = await records(core)
    const carriers = new Map(all.filter((r) => r.kind === "carrier").map((r) => [r.id, r]))
    const population = { lo, hi: MAX }
    const index = runtime.lineage(
        all.filter((r) => !r.retired),
        population,
    )
    return all
        .filter((r) => !r.retired && r.unit !== undefined && carriers.get(r.unit)?.retired)
        .map((r) => ({
            id: r.id,
            carrier: r.unit,
            masked: r.masked,
            applies: runtime.applies(r, population, index),
        }))
}
const stamp = async (core: Fake, rid: string) =>
    (await records(core)).find((r) => r.id === rid)!.retired?.reason

// ---------------------------------------------------------------------------------------------
// ICM side: the actual reader/renderer, and the Core presentation it must equal.
// ---------------------------------------------------------------------------------------------
function config() {
    const value = structuredClone(defaultConfig)
    value.manageNotification = "off"
    value.contextAwareness.stepProtection = 0
    value.stepProtection.enabled = false
    value.compactionAuto = false
    value.tools.settings.appliedCallPlaceholders = false
    return value
}
function slot(): RecordsSession {
    const value = createIcmV2SessionState() as RecordsSession
    value.policy = createSessionState()
    value.policy.sessionId = SESSION
    value.policy.agentName = "build"
    value.policy.contextAwareness.managementPhaseActive = true
    return value
}
interface Look {
    /** A1's documented view.population override: the shown population starts at this seq. */
    lo?: number
    slot?: RecordsSession
    config?: ReturnType<typeof config>
}
async function observe(core: Fake, label: string, options: Look = {}) {
    const domain: RecordCore =
        options.lo === undefined
            ? core.domain
            : {
                  ...core.domain,
                  view: async (session, settings) => ({
                      ...(await core.domain.view(session, settings)),
                      population: { boundary: options.lo!, skipped: [] },
                  }),
              }
    let read!: Awaited<ReturnType<typeof readPolicyView>>
    // The no-refusal contract is asserted around the actual reader call and nothing else. Imports
    // and fixture setup are outside it, so a refusal is an assertion failure of this contract.
    await assert.doesNotReject(
        () =>
            readPolicyView(
                domain,
                SESSION,
                options.slot ?? slot(),
                options.config ?? config(),
                logger,
                "latest",
            ).then(
                (value) => {
                    read = value
                },
                (error) => {
                    throw error instanceof CoreRecordReadRefusal
                        ? new Error(
                              `ICM record ${error.recordID} (${error.recordKind}): ${error.detail}`,
                          )
                        : error
                },
            ),
        `${label}: ICM must read the state without refusing`,
    )
    let shown
    if (options.lo === undefined) {
        const bodies = await core.domain.bodies(SESSION, undefined, {
            presented: true,
            boundary: "latest",
        })
        const view = await core.domain.view(SESSION, { presented: true, boundary: "latest" })
        shown = mapRows(SESSION, bodies as unknown as StoredRow[], view.rows).messages
    } else {
        const presented = core.drive.present({ population: { lo: options.lo, hi: MAX } })
        shown = mapRows(
            SESSION,
            presented.rows.map((r) => r.message) as unknown as StoredRow[],
            presented.rows.map((r) => ({
                seq: r.seq,
                id: r.message.id,
                type: r.message.type,
                keepOnly: false,
            })),
        ).messages
    }
    return { read, core: shown as readonly any[] }
}
const synthetic = (messageID: string) => /^(ctx_|msg_icm_summary_)/.test(messageID)
const toolOutput = (output: string) =>
    [READ_RAW, EDIT_RAW, HOLD_RAW].includes(output)
        ? "raw"
        : output === REMOVED_TOOL_OUTPUT_REPLACEMENT
          ? "stub"
          : `other(${output.slice(0, 24)})`
/** Value-complete enough to expose any text or tool-output difference; block IDs are not comparable. */
const signature = (messages: readonly any[]) =>
    messages.map((m) => ({
        id: synthetic(m.info.id) ? "block" : m.info.id,
        role: m.info.role,
        parts: m.parts.flatMap((p: any) =>
            p.type === "text" || p.type === "reasoning"
                ? [{ type: p.type, text: p.text }]
                : p.type === "tool"
                  ? [{ type: p.type, call: p.callID, input: p.state.input, output: p.state.output }]
                  : [],
        ),
    }))
/** One line per visible message. `native` is v1's own checkpoint: Uc (wrapper) then As (summary). */
function shape(messages: readonly any[], native: boolean): string[] {
    return messages.flatMap((m): string[] => {
        const body = m.parts
            .filter((p: any) => p.type === "text")
            .map((p: any) => p.text)
            .join("")
        if (native && m.parts.some((p: any) => p.type === "compaction")) return ["wrapper"]
        if (m.info.summary === true)
            return native ? (body ? ["summary"] : []) : ["wrapper", ...(body ? ["summary"] : [])]
        if (synthetic(m.info.id)) return [`block:${body.match(/<icm-id>(b\d+)<\/icm-id>/)?.[1]}`]
        const name = short(m.info.id)
        if (name !== "parent") return [name]
        const calls = m.parts
            .filter((p: any) => p.type === "tool")
            .map((p: any) => `${p.callID}=${toolOutput(p.state.output)}`)
        return [`${name}{${calls.join(",")}}`]
    })
}
interface Graph {
    blocks: { block: number; kind: string; omitted: string[]; consumed: number[] }[]
    floor: string[]
    revisions: Record<string, string[]>
}
function graphFacts(graph: any): Graph {
    return {
        blocks: graph.records.map((r: any) => ({
            block: r.createdBlockId,
            kind: r.kind,
            omitted: (r.omittedMessageIds ?? []).map(short),
            consumed: (r.consumedBlocks ?? []).map((edge: any) => edge.blockId),
        })),
        floor: graph.legacyCompressedMessageIds.map(short),
        revisions: Object.fromEntries(
            Object.entries(graph.outputs.revisions).map(([callId, stream]: [string, any]) => [
                callId,
                stream.revisions.map(
                    (r: any) => `${r.source}/${r.commit.kind}/${r.representation.kind}`,
                ),
            ]),
        ),
    }
}
const NOTHING: Graph = { blocks: [], floor: [], revisions: {} }
const parent = (read: "raw" | "stub" = "raw", edit = true) =>
    `parent{call_read=${read}${edit ? ",call_edit=raw" : ""},call_hold=raw}`

// ---------------------------------------------------------------------------------------------
// Retained v1: the pinned canonical applyManagement, fed independently constructed state.
// ---------------------------------------------------------------------------------------------
interface V1Spec {
    floor: string[]
    /** Calls carrying a compress-induced prune revision at a legacy-unanchored boundary. */
    pruned?: string[]
    /** A live block modelled as a legacy block; its omitted rows are carried by the floor. */
    block?: { id: number; anchor: string; summary: string }
}
let v1Loaded: ReturnType<typeof loadV1> | undefined
async function loadV1() {
    // The tracked canonical source must equal the real pin BEFORE anything is imported from it.
    const V1_ICM = v1PhaseOracle()
    execFileSync(
        "git",
        ["diff", "--exit-code", V1_PIN, "--", "lib", "package.json", "package-lock.json"],
        { cwd: V1_ICM, stdio: "pipe" },
    )
    const load = (file: string) => import(pathToFileURL(`${V1_ICM}/${file}`).href)
    const [stateModule, configModule, render, fingerprints, migration] = await Promise.all([
        load("lib/state/state.ts"),
        load("lib/config.ts"),
        load("lib/messages/apply-management.ts"),
        load("lib/state/fingerprints.ts"),
        load("lib/state/migration.ts"),
    ])
    const cfg = structuredClone(configModule.defaultConfig)
    cfg.manageNotification = "off"
    cfg.contextAwareness.stepProtection = 0
    cfg.stepProtection.enabled = false
    cfg.compactionAuto = false
    cfg.tools.settings.appliedCallPlaceholders = false
    return {
        render(rows: readonly CoreRow[], spec: V1Spec): readonly any[] {
            const state = stateModule.createSessionState()
            Object.assign(state, { sessionId: SESSION, agentName: "build" })
            const blocks: any[] = []
            if (spec.block) {
                const anchorMessageId = id(spec.block.anchor)
                const storedSummary = `${spec.block.summary}\n<icm-id>b${spec.block.id}</icm-id>`
                const record: any = {
                    kind: "legacy-compress",
                    createdBlockId: spec.block.id,
                    anchorMessageId,
                    storedSummary,
                    consumedBlocks: [],
                    commit: { kind: "legacy-unanchored" },
                    forkLineage: [],
                    originProof: {
                        kind: "legacy-migration",
                        originMigrationFingerprint: fingerprints.computeOriginMigrationFingerprint({
                            legacyBlockId: spec.block.id,
                            anchorMessageId,
                            storedSummary,
                            legacyFloorEvidence: [],
                        }),
                    },
                    recordIntegrityFingerprint: "",
                }
                record.recordIntegrityFingerprint = migration.recomputeRecordIntegrity(record)
                blocks.push(record)
            }
            state.outputAuthority = {
                records: blocks,
                outputs: {
                    outputRepresentationAuthority: "journal",
                    revisions: Object.fromEntries(
                        (spec.pruned ?? []).map((callId) => [
                            callId,
                            {
                                renderFrom: 0,
                                revisions: [
                                    {
                                        representation: { kind: "prune" },
                                        commit: { kind: "legacy-unanchored" },
                                        source: "compress-induced",
                                    },
                                ],
                            },
                        ]),
                    ),
                    unresolvedLegacyOutputBaselines: [],
                },
                legacyCompressedMessageIds: spec.floor.map(id),
                nextCompressBlockId: (spec.block?.id ?? 0) + 1,
            }
            const messages = nativeMessages(rows)
            render.applyManagement(state, logger, cfg, messages)
            return messages
        },
    }
}
/** Native v1 messages written by hand from the stored rows: no mapRows, no reader. */
function nativeMessages(rows: readonly CoreRow[]): any[] {
    const out: any[] = []
    const part = (messageID: string, key: string | number, body: object) => ({
        id: `prt_${messageID}_${key}`,
        sessionID: SESSION,
        messageID,
        ...body,
    })
    let lastUser = ""
    for (const { seq, message } of rows) {
        const m: any = message
        const common = { id: m.id, sessionID: SESSION, time: { created: seq } }
        const user = {
            ...common,
            role: "user",
            agent: "build",
            model: { providerID: "test", modelID: "model" },
        }
        const assistant = (extra: object) => ({
            ...common,
            role: "assistant",
            parentID: lastUser,
            agent: "build",
            mode: "build",
            modelID: "model",
            providerID: "test",
            path: { cwd: "", root: "" },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: seq, completed: seq + 1 },
            ...extra,
        })
        if (m.type === "user" || m.type === "synthetic") {
            lastUser = m.id
            out.push({
                info: user,
                parts: [
                    part(m.id, 0, {
                        type: "text",
                        text: m.text,
                        ...(m.type === "synthetic" ? { synthetic: true } : {}),
                    }),
                ],
            })
        } else if (m.type === "compaction") {
            const uc = `msg_uc_${m.id}`
            out.push({
                info: { ...user, id: uc },
                parts: [part(uc, 0, { type: "compaction", auto: false })],
            })
            lastUser = uc
            out.push({
                info: assistant({
                    summary: true,
                    finish: "stop",
                    agent: "compaction",
                    mode: "compaction",
                }),
                parts: [
                    part(m.id, "step", { type: "step-start" }),
                    part(m.id, 0, { type: "text", text: m.summary }),
                    part(m.id, "finish", {
                        type: "step-finish",
                        reason: "stop",
                        cost: 0,
                        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                    }),
                ],
            })
        } else {
            out.push({
                info: assistant({}),
                parts: [
                    part(m.id, "step", { type: "step-start" }),
                    ...m.content.map((item: any, n: number) =>
                        item.type === "tool"
                            ? part(m.id, n, {
                                  type: "tool",
                                  callID: item.id,
                                  tool: item.name,
                                  state: {
                                      status: "completed",
                                      input: item.state.input,
                                      title: item.name,
                                      metadata: {},
                                      output: item.state.content[0].text,
                                      time: { start: seq, end: seq + 1 },
                                  },
                              })
                            : part(m.id, n, { type: item.type, text: item.text }),
                    ),
                ],
            })
        }
    }
    return out
}

// ---------------------------------------------------------------------------------------------
// The per-state comparison. Disagreements are collected so one run names every layer that
// differs. Fixture-protocol facts (Core's own data) and the no-refusal contract are hard asserts.
// ---------------------------------------------------------------------------------------------
class Ledger {
    readonly problems: string[] = []
    comparisons = 0
    states = 0
    constructor(readonly name: string) {}
    same(label: string, actual: unknown, expected: unknown) {
        this.comparisons++
        try {
            assert.deepEqual(actual, expected)
        } catch {
            this.problems.push(
                `${label}\n      actual:   ${JSON.stringify(actual)}\n      expected: ${JSON.stringify(expected)}`,
            )
        }
    }
    /** Instrument calibration: renderings of different states must NOT agree. */
    differs(label: string, actual: unknown, other: unknown) {
        this.comparisons++
        try {
            assert.notDeepEqual(actual, other)
        } catch {
            this.problems.push(
                `${label}: the instrument is blind, both are ${JSON.stringify(actual)}`,
            )
        }
    }
    finish(): RetirementEvidence {
        assert.equal(
            this.problems.length,
            0,
            `${this.name}: ${this.problems.length} disagreement(s)\n  - ${this.problems.join("\n  - ")}`,
        )
        return { name: this.name, comparisons: this.comparisons, states: this.states }
    }
}
interface Expected {
    /** Literal: what Core presents, and so what ICM and retained v1 must present. */
    shape: string[]
    /** Literal: what ICM's population graph must hold (floor, blocks, revision streams). */
    graph: Graph
    /** Independently constructed retained-v1 state; omitted where none is built from literals. */
    v1?: V1Spec
    /** Independently authored operation membership; O alone cannot determine these fields. */
    selections?: Selection[]
}
interface Selection {
    block: number
    direct: string[]
    selected: string[]
    retained: string[]
    effects: { call: string; parent: string; disposition: string; bases?: string[] }[]
}
const selection = (
    block: number,
    direct: string[],
    retained: string[] = [],
    effects: Selection["effects"] = [],
): Selection => ({ block, direct, selected: [...direct, ...retained], retained, effects })
const selectionFacts = (graph: any): Selection[] =>
    graph.records
        .filter((record: any) => record.kind === "exact-compress")
        .map((record: any) => ({
            block: record.createdBlockId,
            direct: record.removableMessageIds.map(short),
            selected: record.selectedSourceMessageIds.map(short),
            retained: record.retainedMessageIds.map(short),
            effects: record.outputEffects.map((effect: any) => ({
                call: effect.callId,
                parent: short(effect.parentMessageId),
                disposition: effect.disposition,
                ...(effect.parentBases ? { bases: effect.parentBases } : {}),
            })),
        }))
async function verify(
    core: Fake,
    ledger: Ledger,
    label: string,
    expected: Expected,
    options: Look = {},
) {
    ledger.states++
    const seen = await observe(core, label, options)
    ledger.same(`${label}: Core presents`, shape(seen.core, false), expected.shape)
    ledger.same(`${label}: ICM presents`, shape(seen.read.messages, false), expected.shape)
    ledger.same(
        `${label}: ICM population graph`,
        graphFacts(seen.read.basis.policyGraph.graph),
        expected.graph,
    )
    ledger.same(
        `${label}: ICM equals Core, value-complete`,
        signature(seen.read.messages),
        signature(seen.core),
    )
    if (expected.selections)
        ledger.same(
            `${label}: literal direct/selected/retained/effect membership`,
            selectionFacts(seen.read.basis.policyGraph.graph),
            expected.selections,
        )
    if (expected.v1) {
        v1Loaded ??= loadV1()
        const v1 = await v1Loaded
        const start =
            options.lo ??
            (await core.domain.view(SESSION, { presented: false, boundary: "latest" })).population!
                .boundary
        const stored = core.drive.snapshot().rows.filter((r) => r.seq >= start)
        ledger.same(
            `${label}: retained v1 (pinned ${V1_PIN.slice(0, 7)}) presents`,
            shape(v1.render(stored, expected.v1), true),
            expected.shape,
        )
        // Calibration: the oracle must depend on what it is given, or agreement proves nothing.
        if (expected.v1.floor.length)
            ledger.differs(
                `${label}: v1 given no floor`,
                shape(v1.render(stored, { ...expected.v1, floor: [] }), true),
                expected.shape,
            )
        if (expected.v1.pruned?.length)
            ledger.differs(
                `${label}: v1 given no induced revisions`,
                shape(v1.render(stored, { ...expected.v1, pruned: [] }), true),
                expected.shape,
            )
    }
    return seen
}

// ---------------------------------------------------------------------------------------------
// The subcases.
// ---------------------------------------------------------------------------------------------
export interface Diagnostic {
    diagnostic(message: string): void
}
export interface RetirementEvidence {
    name: string
    comparisons: number
    states: number
}
export interface RetirementSubcase {
    name: string
    run(t: Diagnostic): Promise<RetirementEvidence>
}
const FIRST_BLOCK: Expected = {
    shape: ["goal", "block:b1", "d", "e", parent(), "stage1", "exec1", "tail"],
    graph: {
        blocks: [{ block: 1, kind: "exact-compress", omitted: ["a", "b", "c"], consumed: [] }],
        floor: [],
        revisions: {},
    },
    selections: [selection(1, ["a", "b", "c"])],
}

async function omitOnly(t: Diagnostic) {
    const ledger = new Ledger("1. omit-only ICM unit: body stays hidden, no bN, floor holds it")
    const core = await setup(historyRows(1))
    await commit(core, author(1), omitOnlyUnit())
    // Positive control: before retirement this is an ordinary, valid ICM state.
    const warm = slot()
    await verify(core, ledger, "live unit", FIRST_BLOCK, { slot: warm })

    assert.deepEqual(await ownerRetire(core, ["u1"]), [], "owner retirement does not expand")
    assert.equal(await stamp(core, "u1"), "owner")
    assert.equal(await stamp(core, "u1-omit"), undefined, "the member is still live")
    assert.deepEqual(await orphans(core), [
        { id: "u1-omit", carrier: "u1", masked: false, applies: true },
    ])
    const retired: Expected = {
        shape: ["goal", "d", "e", parent(), "stage1", "exec1", "tail"],
        graph: { blocks: [], floor: ["a", "b", "c"], revisions: {} },
        v1: { floor: ["a", "b", "c"] },
    }
    // Reused slot (the live process), fresh slot, and cold restart (a snapshot-restored fake).
    const seen = await verify(core, ledger, "owner-retired, reused slot", retired, { slot: warm })
    await verify(core, ledger, "owner-retired, fresh slot", retired)
    await verify(coldCopy(core), ledger, "owner-retired, cold restart", retired)
    ledger.same("owner-retired: no addressable block", seen.read.basis.policyGraph.carriers.size, 0)
    ledger.same("owner-retired: no active bN", seen.read.snapshot.view.activeBlocks.size, 0)

    // Population from seq 3, after the orphan's stored anchor (seq 2): Core resolves against THIS
    // population, so the omission must not apply, and neither may ICM's floor.
    assert.deepEqual(await orphans(core, 3), [
        { id: "u1-omit", carrier: "u1", masked: false, applies: false },
    ])
    await verify(
        core,
        ledger,
        "owner-retired, population from seq 3",
        {
            shape: ["b", "c", "d", "e", parent(), "stage1", "exec1", "tail"],
            graph: NOTHING,
            v1: { floor: [] },
        },
        { lo: 3 },
    )
    t.diagnostic("population override is A1's view.population wrapper, not a real kept-cut")
    return ledger.finish()
}

async function asOnly() {
    const ledger = new Ledger(
        "2. Q-AF As-only unit: raw summary stays hidden, blank wrapper matches Core",
    )
    const core = await setup(summaryRows())
    await commit(core, author(1), asOnlyUnit())
    await verify(core, ledger, "live unit", {
        shape: ["wrapper", "block:b1", "r", "body", "stage1", "exec1", "tail"],
        graph: {
            blocks: [{ block: 1, kind: "exact-compress", omitted: ["checkpoint"], consumed: [] }],
            floor: [],
            revisions: {},
        },
        selections: [selection(1, ["checkpoint"])],
    })

    assert.deepEqual(await ownerRetire(core, ["qaf"]), [])
    assert.deepEqual(await orphans(core), [
        { id: "qaf-hide", carrier: "qaf", masked: false, applies: true },
    ])
    const seen = await verify(core, ledger, "owner-retired", {
        shape: ["wrapper", "r", "body", "stage1", "exec1", "tail"],
        graph: { blocks: [], floor: ["checkpoint"], revisions: {} },
        v1: { floor: ["checkpoint"] },
    })
    const summaryOf = (messages: readonly any[]) =>
        messages
            .find((m) => m.info.id === id("checkpoint"))
            ?.parts.find((p: any) => p.type === "text")?.text
    // The stored summary is untouched; only the presented copy is blank, in ICM and in Core.
    ledger.same(
        "owner-retired: raw checkpoint keeps its summary",
        summaryOf(seen.read.rawMessages),
        SUMMARY_RAW,
    )
    ledger.same("owner-retired: ICM's physical wrapper is blank", summaryOf(seen.read.messages), "")
    ledger.same("owner-retired: Core's wrapper is blank", summaryOf(seen.core), "")
    return ledger.finish()
}

async function survivingRevision() {
    const ledger = new Ledger(
        "3. surviving-revision compress-induced unit: effects present, no refusal",
    )
    const core = await setup(historyRows(1))
    await commit(core, author(1), survivingRevisionUnit())
    await verify(core, ledger, "live unit", {
        shape: ["goal", "block:b1", parent("stub", false), "stage1", "exec1", "tail"],
        graph: {
            blocks: [
                {
                    block: 1,
                    kind: "exact-compress",
                    omitted: ["a", "b", "c", "d", "e"],
                    consumed: [],
                },
            ],
            floor: [],
            revisions: {
                call_read: ["compress-induced/tool-call/prune"],
                call_edit: ["compress-induced/tool-call/prune"],
            },
        },
        selections: [
            selection(
                1,
                ["a", "b", "c", "d", "e"],
                ["parent"],
                [
                    {
                        call: "call_read",
                        parent: "parent",
                        disposition: "surviving-revision",
                        bases: ["authored-retained"],
                    },
                    {
                        call: "call_edit",
                        parent: "parent",
                        disposition: "surviving-revision",
                        bases: ["authored-retained"],
                    },
                ],
            ),
        ],
    })

    assert.deepEqual(await ownerRetire(core, ["p"]), [])
    assert.deepEqual(
        (await orphans(core)).map((o) => [o.id, o.masked, o.applies]),
        [
            ["p-omit", false, true],
            ["p-read", false, true],
            ["p-edit", false, true],
        ],
    )
    await verify(core, ledger, "owner-retired", {
        shape: ["goal", parent("stub", false), "stage1", "exec1", "tail"],
        graph: {
            blocks: [],
            floor: ["a", "b", "c", "d", "e"],
            revisions: {
                call_read: ["compress-induced/legacy-unanchored/prune"],
                call_edit: ["compress-induced/legacy-unanchored/prune"],
            },
        },
        v1: { floor: ["a", "b", "c", "d", "e"], pruned: ["call_read", "call_edit"] },
    })
    return ledger.finish()
}

/** A consumes B: batch 1 is B, batch 2 is A. */
async function consumption() {
    const core = await setup(historyRows(2))
    await commit(core, author(1), consumedUnitB())
    await commit(core, author(2), consumingUnitA(), consumes)
    return core
}
const ALL_FIVE = ["a", "b", "c", "d", "e"]
const TWO_BATCHES = ["stage1", "exec1", "stage2", "exec2", "tail"]
const LIVE_CONSUMER: Expected = {
    shape: ["goal", "block:b2", parent(), ...TWO_BATCHES],
    graph: {
        blocks: [
            { block: 1, kind: "exact-compress", omitted: ["b", "c"], consumed: [] },
            { block: 2, kind: "exact-compress", omitted: ALL_FIVE, consumed: [1] },
        ],
        floor: [],
        revisions: {},
    },
    selections: [selection(1, ["b", "c"]), selection(2, ALL_FIVE)],
}

async function retireConsumer(t: Diagnostic) {
    const ledger = new Ledger(
        "4. A consumes B, retire A: B's block returns, A's omission keeps applying",
    )
    const core = await consumption()
    await verify(core, ledger, "live A over consumed B", LIVE_CONSUMER)

    assert.deepEqual(
        await ownerRetire(core, ["A"]),
        [],
        "nothing consumes A, so nothing else closes",
    )
    assert.equal(await stamp(core, "A"), "owner")
    assert.equal(await stamp(core, "B"), undefined, "B is live again")
    assert.equal(
        (await records(core)).find((r) => r.id === "b-omit")!.masked,
        true,
        "A's live omission still masks B's",
    )
    assert.deepEqual(await orphans(core), [
        { id: "a-omit", carrier: "A", masked: false, applies: true },
    ])
    const seen = await verify(core, ledger, "A retired", {
        shape: ["goal", "block:b1", parent(), ...TWO_BATCHES],
        graph: {
            blocks: [{ block: 1, kind: "exact-compress", omitted: ["b", "c"], consumed: [] }],
            floor: ALL_FIVE,
            revisions: {},
        },
        v1: {
            floor: ALL_FIVE,
            block: { id: 1, anchor: "b", summary: "Summary of the second exchange." },
        },
        selections: [selection(1, ["b", "c"])],
    })
    // priorOmitted: rows already in the floor are not newly omitted by the returned block.
    const floor = seen.read.basis.policyGraph.graph.legacyCompressedMessageIds
    for (const outer of seen.read.basis.policyGraph.graph.records) {
        const record = outer.kind === "recorded-v6-exact-compress" ? outer.record : outer
        const marginal =
            "marginallyNewlyOmittedMessageIds" in record
                ? record.marginallyNewlyOmittedMessageIds
                : []
        ledger.same(
            `A retired: b${record.createdBlockId} marginally omits nothing already in the floor`,
            marginal.filter((rowID) => floor.includes(rowID)),
            [],
        )
    }
    // A's orphan omit has anchor 2 and is out of this population. Its structural mask
    // still covers B's omit, so Core presents BOTH B's product and the raw b/c rows.
    await verify(
        core,
        ledger,
        "A retired, population between A and B anchors",
        {
            shape: ["block:b1", "b", "c", "d", "e", parent(), ...TWO_BATCHES],
            graph: {
                blocks: [{ block: 1, kind: "legacy-compress", omitted: [], consumed: [] }],
                floor: [],
                revisions: {},
            },
            v1: {
                floor: [],
                block: { id: 1, anchor: "b", summary: "Summary of the second exchange." },
            },
        },
        { lo: 3 },
    )
    t.diagnostic("v1 models the returned B as a legacy block plus the floor, not as exact-compress")
    return ledger.finish()
}

async function retireConsumed() {
    const ledger = new Ledger(
        "5. A consumes B, retire B: Core closes both carriers, both members stay",
    )
    const core = await consumption()
    await verify(core, ledger, "live A over consumed B", LIVE_CONSUMER)

    assert.deepEqual(await ownerRetire(core, ["B"]), ["A"], "retiring B closes its consumer A")
    assert.equal(await stamp(core, "B"), "owner")
    assert.equal(await stamp(core, "A"), "closure")
    assert.equal(await stamp(core, "a-omit"), undefined)
    assert.equal(await stamp(core, "b-omit"), undefined, "closure does not expand to unit members")
    assert.deepEqual(
        (await orphans(core)).map((o) => [o.id, o.carrier, o.masked, o.applies]),
        [
            ["b-omit", "B", true, true],
            ["a-omit", "A", false, true],
        ],
        "both members are orphans; only the unmasked one presents",
    )
    await verify(core, ledger, "both retired", {
        shape: ["goal", parent(), ...TWO_BATCHES],
        graph: { blocks: [], floor: ALL_FIVE, revisions: {} },
        v1: { floor: ALL_FIVE },
    })
    return ledger.finish()
}

async function revertAndContrast() {
    const ledger = new Ledger(
        "6. reverting the retiring commit restores the carrier; content-change restores raw bodies",
    )
    const core = await setup(historyRows(1))
    await commit(core, author(1), omitOnlyUnit())
    const before = await verify(core, ledger, "live unit", FIRST_BLOCK)

    // The bound row is appended AFTER the management authors, so the preparation commit is
    // attributed to it and reverting it cannot delete the original authors' records.
    const boundSeq = core.drive.snapshot().clock + 1
    core.drive.append(row(boundSeq, "bound", "user", { text: "Row the retiring commit binds to." }))
    await ownerRetire(core, ["u1"])
    const commits = (await core.domain.view(SESSION, { presented: false })).commits
    assert.equal(commits.at(-1)!.authorKind, "preparation")
    assert.equal(commits.at(-1)!.authorMessageID, id("bound"))
    assert.equal(await stamp(core, "u1"), "owner")
    assert.deepEqual(
        (await orphans(core)).map((o) => o.id),
        ["u1-omit"],
    )

    await core.drive.revert(boundSeq)
    assert.equal(await stamp(core, "u1"), undefined, "Core un-retires the carrier")
    assert.deepEqual(await orphans(core), [], "no orphan remains")
    const restored = await verify(core, ledger, "after reverting the retiring commit", FIRST_BLOCK)
    ledger.same(
        "restored presentation equals the pre-retirement presentation, value-complete",
        signature(restored.read.messages),
        signature(before.read.messages),
    )

    // Contrast: content-change retirement closes the WHOLE unit, so no member is left to apply.
    await core.drive.retire(["u1-omit"])
    assert.deepEqual(
        (await records(core)).map((r) => [r.id, r.retired?.reason]),
        [
            ["u1-omit", "content-changed"],
            ["u1", "content-changed"],
        ],
    )
    assert.deepEqual(await orphans(core), [], "no live member survives content-change retirement")
    const raw = await verify(core, ledger, "after content-change retirement of the whole unit", {
        shape: ["goal", "a", "b", "c", "d", "e", parent(), "stage1", "exec1", "tail"],
        graph: NOTHING,
    })
    ledger.differs(
        "content-change retirement shows the bodies that owner retirement hides",
        shape(raw.core, false),
        ["goal", "d", "e", parent(), "stage1", "exec1", "tail"],
    )
    return ledger.finish()
}

/** Negative control for the orphan definition: a live, masked carrier is not an orphan. */
async function maskedCarrierOutsidePopulation() {
    const ledger = new Ledger(
        "N1. a live masked carrier whose consumer is outside the population is no orphan",
    )
    const core = await consumption()
    // Population from seq 3: A (stored anchor 2) is out; B (anchor 3) is in but masked by A. No
    // carrier is retired, so no member is an orphan; Core follows A's lineage and applies nothing.
    assert.deepEqual(await orphans(core, 3), [], "no carrier is retired")
    const index = runtime.lineage(
        (await records(core)).filter((r) => !r.retired),
        { lo: 3, hi: MAX },
    )
    assert.equal(index.get("B"), false, "B is reached through A and is not presenting")
    await verify(
        core,
        ledger,
        "live A over B, population from seq 3",
        {
            shape: ["b", "c", "d", "e", parent(), ...TWO_BATCHES],
            graph: NOTHING,
            v1: { floor: [] },
        },
        { lo: 3 },
    )
    return ledger.finish()
}

/** These are Core-record reconstruction contracts, not native-v1 operations. The new M1g
 * direct-selection test separately executes DS02/03 through actual native-v1 handlers. */
async function threeCarrierChain() {
    const ledger = new Ledger(
        "7. three chained carriers: direct overlap, genuine product-only D=[], retire consumer",
    )
    const core = await setup(historyRows(3))
    await commit(core, author(1), consumedUnitB())
    await verify(core, ledger, "chain: first carrier", {
        shape: [
            "goal",
            "a",
            "block:b1",
            "d",
            "e",
            parent(),
            "stage1",
            "exec1",
            "stage2",
            "exec2",
            "stage3",
            "exec3",
            "tail",
        ],
        graph: {
            blocks: [{ block: 1, kind: "exact-compress", omitted: ["b", "c"], consumed: [] }],
            floor: [],
            revisions: {},
        },
        selections: [selection(1, ["b", "c"])],
    })
    await commit(core, author(2), consumingUnitA(), consumes)
    const tail = ["stage1", "exec1", "stage2", "exec2", "stage3", "exec3", "tail"]
    await verify(core, ledger, "chain: overlapping second carrier, before third commit", {
        ...LIVE_CONSUMER,
        shape: ["goal", "block:b2", parent(), ...tail],
    })
    await commit(
        core,
        author(3),
        [
            omit("c-omit", "C", 2, 6, [], 3),
            // This packet selects ONLY A's product. Its inherited O is not direct selection.
            carrier("C", "a", "Product-only rewrite of the prior summary.", 3, 3, [2, 6], []),
        ],
        [
            { by: "c-omit", ids: ["a-omit"] },
            { by: "C", ids: ["A"] },
        ],
    )
    await verify(core, ledger, "chain: product-only third carrier", {
        shape: ["goal", "block:b3", parent(), ...tail],
        graph: {
            blocks: [
                ...LIVE_CONSUMER.graph.blocks,
                { block: 3, kind: "exact-compress", omitted: ALL_FIVE, consumed: [2] },
            ],
            floor: [],
            revisions: {},
        },
        selections: [...LIVE_CONSUMER.selections!, selection(3, [])],
        v1: {
            floor: ALL_FIVE,
            block: { id: 3, anchor: "a", summary: "Product-only rewrite of the prior summary." },
        },
    })
    assert.deepEqual(await ownerRetire(core, ["C"]), [])
    const retired: Expected = {
        ...LIVE_CONSUMER,
        shape: ["goal", "block:b2", parent(), ...tail],
        graph: { ...LIVE_CONSUMER.graph, floor: ALL_FIVE },
        v1: {
            floor: ALL_FIVE,
            block: { id: 2, anchor: "a", summary: "Summary of everything so far." },
        },
    }
    await verify(core, ledger, "chain: C retired, A returns", retired)
    await verify(coldCopy(core), ledger, "chain: C retired, cold reconstruction", retired)
    ledger.same(
        "chain: stored D intervals survive retirement/cold storage",
        (await records(coldCopy(core)))
            .filter((record) => record.kind === "carrier")
            .map((record) => (record.meta as any).direct),
        [[[3, 4]], [[2, 6]], []],
    )
    return ledger.finish()
}

async function overlappingHolds(hold: "user" | "task") {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const ledger = new Ledger(`8-${hold}. equal inherited O with ${hold}-held direct selection`)
        const rows = historyRows(2)
        rows[3] = row(4, "c", "synthetic", {
            description: "Completed fixture callback",
            text: "Synthetic callback C. ".repeat(20),
            metadata: { source: "subagent", childID: "ses_retirement_child", state: "completed" },
        })
        const core = await setup(rows)
        const all = ["a", "b", "c", "d"],
            direct = hold === "user" ? ["b", "c", "d"] : ["a", "b", "d"]
        const tuples =
            hold === "user"
                ? ([[3, 5]] as const)
                : ([
                      [2, 3],
                      [5, 5],
                  ] as const)
        const cfg = config()
        cfg.protectedUserMessages = true
        cfg.tools.settings.protectedTools = ["task"]
        cfg.tools.compress.protectedTools = ["task"]
        await commit(core, author(1), [
            omit("holds1-omit", "holds1", 2, 5, []),
            carrier("holds1", "a", "First full selection.", 1, 1, [2, 5], [[2, 5]]),
        ])
        const shape1 = ["goal", "block:b1", "e", parent(), ...TWO_BATCHES]
        await verify(
            core,
            ledger,
            "holds: first full selection",
            {
                shape: shape1,
                graph: {
                    blocks: [{ block: 1, kind: "exact-compress", omitted: all, consumed: [] }],
                    floor: [],
                    revisions: {},
                },
                selections: [selection(1, all)],
            },
            { config: cfg },
        )
        await commit(
            core,
            author(2),
            [
                omit("holds2-omit", "holds2", 2, 5, [], 2),
                carrier(
                    "holds2",
                    "a",
                    "Replacement selection with inherited omissions.",
                    2,
                    2,
                    [2, 5],
                    tuples,
                ),
            ],
            [
                { by: "holds2-omit", ids: ["holds1-omit"] },
                { by: "holds2", ids: ["holds1"] },
            ],
        )
        const live: Expected = {
            shape: ["goal", "block:b2", "e", parent(), ...TWO_BATCHES],
            graph: {
                blocks: [
                    { block: 1, kind: "exact-compress", omitted: all, consumed: [] },
                    { block: 2, kind: "exact-compress", omitted: all, consumed: [1] },
                ],
                floor: [],
                revisions: {},
            },
            selections: [selection(1, all), selection(2, direct)],
            v1: {
                floor: all,
                block: {
                    id: 2,
                    anchor: "a",
                    summary: "Replacement selection with inherited omissions.",
                },
            },
        }
        await verify(core, ledger, "holds: second selection, both holds now enabled", live, {
            config: cfg,
        })
        await verify(coldCopy(core), ledger, "holds: second selection, cold", live, { config: cfg })
        ledger.same(
            "holds: O cannot substitute for D even without output effects",
            (await records(core)).find((record) => record.id === "holds2")!.meta,
            carrier(
                "holds2",
                "a",
                "Replacement selection with inherited omissions.",
                2,
                2,
                [2, 5],
                tuples,
            ).meta,
        )
        await ownerRetire(core, ["holds2"])
        await verify(
            core,
            ledger,
            "holds: retiring replacement returns b1 with independent floor",
            {
                shape: shape1,
                graph: {
                    blocks: [{ block: 1, kind: "exact-compress", omitted: all, consumed: [] }],
                    floor: all,
                    revisions: {},
                },
                selections: [selection(1, all)],
                v1: { floor: all, block: { id: 1, anchor: "a", summary: "First full selection." } },
            },
            { config: cfg },
        )
        return ledger.finish()
    } finally {
        restore()
    }
}

/** R79's composed management witness, shared with the named physical-control tests. */
export async function returnedBConsumption(
    kind: "product-only" | "raw-range" | "anchor-only" | "partial-floor" | "partial-induced",
) {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const ledger = new Ledger(
            `R79 returned B ${kind}: native bind, compiler and population replay`,
        )
        const partial = kind === "partial-floor" || kind === "partial-induced"
        const induced = kind === "partial-induced"
        const source = historyRows(3)
        if (partial) {
            // This row is OUTSIDE A's old omission [2,6]. C's own applied omit is its only
            // authority after a full-population downgrade, so A's floor cannot mask a loss.
            source.push(
                row(8, "later", "assistant", {
                    content: [text("Later new findings. ".repeat(20))],
                }),
            )
            source.sort((a, b) => a.seq - b.seq)
        }
        const parentRow = source.find((entry) => entry.message.id === id("parent"))!.message as any
        const holdID = "call_holdR79"
        if (induced) parentRow.content.find((part: any) => part.id === "call_hold").id = holdID
        const parentRef = formatMessageRef(
            source.findIndex((entry) => entry.message.id === id("parent")),
        )
        const preserveRef = `${parentRef}-${mintCallIdFragment(
            holdID,
            parentRow.content
                .filter((part: any) => part.type === "tool")
                .map((part: any) => part.id),
        )}`
        if (induced) assert.ok(parseCompoundRef(preserveRef), "mint a real compound preserve ref")
        const args = {
            topic: `returned B ${kind}`,
            content: {
                startId: "b1",
                endId: partial
                    ? formatMessageRef(
                          source.findIndex((entry) => entry.message.id === id("later")),
                      )
                    : kind === "raw-range"
                      ? "msg0003"
                      : "b1",
                summary:
                    "The new conclusion preserves the established reasoning and remaining questions. ".repeat(
                        4,
                    ),
            },
            replace: ["b1"],
            ...(induced ? { preserve: [preserveRef] } : {}),
        }
        if (kind === "product-only") {
            // v1's b1..b1 range also encounters its visible raw anchor. Holding it proves
            // unchanged PUBLIC refusal parity. The conditional product-only bind is then
            // exercised through real queue staging + execute, not a fabricated public result.
            const index = source.findIndex((row) => row.message.id === id("b"))
            source[index] = {
                ...source[index],
                message: decodeRow({
                    id: id("b"),
                    type: "user",
                    time: { created: 3 },
                    text: "Bravo: the first findings. ".repeat(20),
                }),
            }
        }
        for (const row of source)
            if (row.message.type === "assistant")
                (row.message as any).tokens = structuredClone(nativeUsage)
        const oldSummary = "Summary of the second exchange and its retained reasoning. ".repeat(20)
        const storedB = `${oldSummary}\n\u003cicm-id\u003eb1\u003c/icm-id\u003e`
        const stage1 = source.find((r) => r.message.id === id("stage1"))!.message as any
        stage1.content[0].state.input = {
            topic: "old B",
            content: { startId: "msg0002", endId: "msg0003", summary: oldSummary },
        }
        const stage3 = source.find((r) => r.message.id === id("stage3"))!.message as any
        stage3.content[0].state.input = structuredClone(args)
        if (kind === "product-only")
            stage3.content[0].state.content = [
                text("Internal queue contract fixture; no public compress result"),
            ]
        const core = await setup(source)
        const b = consumedUnitB()
        ;(b.find((entry) => entry.kind === "carrier") as any).text = storedB
        await commit(core, author(1), b)
        await commit(core, author(2), consumingUnitA(), consumes)
        await ownerRetire(core, ["A"])
        const originalB = structuredClone(
            core.drive.snapshot().entries.find((e) => e.record.id === "B")!.record,
        )
        const cfg = config()
        cfg.protectedUserMessages = kind === "product-only" || partial
        const owner = slot()
        const domain: RecordCore = {
            ...core.domain,
            view: async (session, settings) => ({
                ...(await core.domain.view(session, settings)),
                population: { boundary: 3, skipped: [] },
            }),
        }
        const before = await observe(core, "R79 returned B", { lo: 3, slot: owner, config: cfg })
        ledger.states++
        ledger.same(
            "returned B equals Core before management",
            signature(before.read.messages),
            signature(before.core),
        )
        ledger.same(
            "returned B is a legacy application projection",
            before.read.basis.policyGraph.graph.records[0].kind,
            "legacy-compress",
        )
        ledger.same(
            "returned B has no applicable floor",
            before.read.basis.policyGraph.graph.legacyCompressedMessageIds,
            [],
        )
        const historicalB = before.read.basis.history.graph.records[0] as any
        ledger.same("historical B keeps its genuine D", historicalB.removableMessageIds, [
            id("b"),
            id("c"),
        ])
        ledger.same("historical B keeps its genuine O", historicalB.omittedMessageIds, [
            id("b"),
            id("c"),
        ])
        // Same source metadata, strict v1 destination: exact B with empty O is STILL refused.
        assert.throws(
            () =>
                readRecordGraph(
                    before.read.basis.view,
                    before.read.basis.mapped,
                    2,
                    policyRecords(before.read.basis.view, runtime),
                ),
            (error: unknown) =>
                error instanceof CoreRecordReadRefusal &&
                /missing from omittedMessageIds/.test(error.detail),
        )

        // Native rows are hand-shaped by this module, not mapRows/readRecordGraph. The only
        // seeded policy fact is the literal legacy B + empty floor that R79 specifies.
        const nativeRows = nativeMessages(source)
        for (const message of nativeRows) {
            message.info.sessionID = `ses_r79_${kind}`
            for (const part of message.parts) part.sessionID = `ses_r79_${kind}`
            if (message.info.role === "assistant")
                message.info.tokens = structuredClone(nativeUsage)
        }
        const native = await nativeV1Harness(nativeRows)
        native.config.protectedUserMessages = cfg.protectedUserMessages
        native.seedLegacyBlock({ id: 1, anchorMessageId: id("b"), storedSummary: storedB }, [], 2)
        if (induced) {
            assert.equal(owner.policy!.messageRefs.byRawId.get(id("parent")), parentRef)
            assert.equal(native.state.messageRefs.byRawId.get(id("parent")), parentRef)
            assert.ok(native.state.toolIdList.includes(holdID))
        }
        const populationSignature = (messages: readonly any[], lo: number) =>
            signature(messages.filter((message) => message.info.time.created >= lo)).map(
                (message) => ({
                    ...message,
                    parts: message.parts.map((part: any) =>
                        part.type === "tool" && /^call_(STAGE|EXEC)\d+$/.test((part as any).call)
                            ? { ...part, output: "actual management replies asserted separately" }
                            : part,
                    ),
                }),
            )
        ledger.same(
            "independent native legacy B matches the current population",
            populationSignature(native.render(), 3),
            populationSignature(before.read.messages, 3),
        )
        // Stop a presentation-changing physical mutant BEFORE any subsequent handler runs.
        ledger.finish()

        const state = owner.policy!
        Object.assign(state, {
            sessionId: SESSION,
            agentName: "build",
            modelContextLimit: 20_000,
            modelInputLimit: 20_000,
        })
        Object.assign(state.contextAwareness, {
            activated: true,
            managementPhaseActive: true,
            lastTokenCount: 10_000,
            usableCapacity: 20_000,
        })
        await establishExactOwningCurrency(
            state,
            before.read.rawMessages
                .filter((m) => m.info.role === "assistant")
                .map((m) => m.info.id),
            nativeIdentity,
        )
        establishExactAcceptedReading(
            state,
            before.read.rawMessages.find((m) => m.info.id === id("exec3"))!,
            nativeIdentity,
        )
        const nope = async (): Promise<never> => {
            throw new Error("R79 fixture attempted a host/model call")
        }
        let finished: any
        const writes: any[] = []
        const writing: RecordCore = {
            ...domain,
            commit: async (session, input) => {
                writes.push(structuredClone(input))
                return domain.commit(session, input)
            },
        }
        const captured = recordsToolBridge(writing, () => owner, cfg, logger, {
            ...recordTestPolicy,
            revalue: nope,
        })
        const context: any = {
            client: { session: { messages: nope, prompt: nope }, tui: { showToast: nope } },
            getState: () => state,
            config: cfg,
            logger,
            workingDirectory: "",
            ...captured,
            commitPolicyGraph: async (input: any) => {
                finished = structuredClone(input.projected.outputAuthority)
                return captured.commitPolicyGraph(input)
            },
        }
        const at = (executing: boolean) => ({
            sessionID: SESSION,
            messageID: id(executing ? "exec3" : "stage3"),
            callID: executing ? "call_EXEC3" : "call_STAGE3",
            agent: "build",
            directory: "",
            worktree: "",
            abort: new AbortController().signal,
            metadata() {},
            ask: nope,
        })
        const settle = async (callID: string, value: unknown) => {
            assert.equal(typeof value, "string")
            const bodies = await core.domain.bodies(SESSION, undefined, { presented: false })
            const part = (bodies as any[])
                .flatMap((m) => m.content ?? [])
                .find((p) => p.id === callID)
            assert.ok(part)
            part.state.content = [text(value as string)]
            return value as string
        }
        let staged: string
        let nativeReplies: { staged: string; executed: string } | undefined
        if (kind === "product-only") {
            const refusal = /Nothing to compress in range/
            await assert.rejects(
                () => createCompressTool(context).execute(args, at(false)),
                refusal,
            )
            await assert.rejects(
                () =>
                    native.batch(
                        args,
                        { messageID: id("stage3"), callID: "call_STAGE3" },
                        { messageID: id("exec3"), callID: "call_EXEC3" },
                    ),
                refusal,
            )
            assert.equal(state.stagedOps.length, 0)
            assert.equal(native.state.stagedOps.length, 0)
            assert.equal(writes.length, 0)
            const view = await captured.readPolicyView(SESSION)
            const authoredKey = resolveAuthoredKey(
                view.rawMessages,
                id("stage3"),
                "compress",
                "call_STAGE3",
            )
            assert.ok(authoredKey)
            stageOperation(state, {
                tool: "compress",
                anchorMessageId: id("b"),
                expandedSummary: args.content.summary,
                consumedBlockIds: [1],
                manageableToolIds: [],
                manageableMessageIds: [],
                preserveCallIds: [],
                outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] },
                authoredKey,
                newSummaryTokens: 0,
                liveRemoved: null,
                plannedDelta: 0,
                guardCurrentTurn: cfg.protectedUserMessages,
                semanticGuard: {
                    inRangeBlockCount: 1,
                    carriedBlockCount: 0,
                    replacedAny: true,
                    inRangeBlockAnchors: [id("b")],
                    authoredBodyEmpty: false,
                },
                origins: new Map(),
            })
            view.retainQueueBasis?.()
            recomposeStagedPlan(
                state,
                view.rawMessages,
                resolveQueueCurrencyIdentity(state, cfg, view.rawMessages),
            )
            staged = "internal queue contract; no public compress result"
            nativeReplies = await native.productIntent(
                id("b"),
                args.content.summary,
                { messageID: id("stage3"), callID: "call_STAGE3" },
                { messageID: id("exec3"), callID: "call_EXEC3" },
            )
        } else
            staged = await settle(
                "call_STAGE3",
                await createCompressTool(context).execute(args, at(false)),
            )
        assert.equal(state.stagedOps.length, 1, staged)
        assert.equal(writes.length, 0, "stage cannot write a projection")
        const executed = await settle(
            "call_EXEC3",
            await createExecuteTool(context).execute({}, at(true)),
        )
        assert.equal(state.stagedOps.length, 0, executed)
        assert.equal(writes.length, 1, executed)
        nativeReplies ??= await native.batch(
            args,
            { messageID: id("stage3"), callID: "call_STAGE3" },
            { messageID: id("exec3"), callID: "call_EXEC3" },
        )
        assert.ok(nativeReplies.staged && nativeReplies.executed)
        const expectedDirect = partial
            ? [id("b"), id("d"), ...(induced ? [] : [id("parent")]), id("later")]
            : kind === "product-only"
              ? []
              : kind === "raw-range"
                ? [id("b"), id("c")]
                : [id("b")]
        const nativeC = native
            .graph()
            .records.find((record: any) => record.createdBlockId === 3) as any
        ledger.same(
            "native v1 actually made the required direct selection",
            nativeC.removableMessageIds,
            expectedDirect,
        )
        ledger.same(
            "native v1 inherits no rows from legacy B",
            [...nativeC.omittedMessageIds].sort(),
            [...expectedDirect].sort(),
        )
        const c = writes[0].records.find((entry: any) => entry.kind === "carrier")
        ledger.same(
            "C stores its own D only",
            c.meta.direct,
            partial
                ? [[3, 3], [5, 5], ...(induced ? [[8, 8]] : [[7, 8]])]
                : kind === "product-only"
                  ? []
                  : [[3, kind === "raw-range" ? 4 : 3]],
        )
        ledger.same("C stays exact in durable storage", c.meta.kind, "exact-compress")
        ledger.same(
            "new C supersedes the existing B carrier ID",
            writes[0].supersede.find((edge: any) => edge.by === c.id)?.ids,
            ["B"],
        )
        ledger.same(
            "no new legacy carrier or projection floor is persisted",
            writes[0].records.filter(
                (entry: any) =>
                    entry.meta.kind === "legacy-compress" || entry.meta.kind === "floor",
            ),
            [],
        )
        ledger.same(
            "B's stored body and D metadata never change",
            core.drive.snapshot().entries.find((e) => e.record.id === "B")!.record,
            originalB,
        )
        if (kind === "product-only")
            ledger.same(
                "product-only C writes no omit",
                writes[0].records.filter((entry: any) => entry.kind === "omit"),
                [],
            )
        if (partial) {
            ledger.same(
                "held c is NOT inherited through legacy B",
                nativeC.omittedMessageIds.includes(id("c")),
                false,
            )
            ledger.same(
                "the outside-A later row is genuinely removed by native C",
                nativeC.removableMessageIds.includes(id("later")),
                true,
            )
        }
        if (induced) {
            ledger.same("native C retains the authored tool parent", nativeC.retainedMessageIds, [
                id("parent"),
            ])
            ledger.same(
                "native C's two sibling effects really survive",
                nativeC.outputEffects
                    .map((effect: any) => [effect.callId, effect.disposition])
                    .sort(),
                [
                    ["call_edit", "surviving-revision"],
                    ["call_read", "surviving-revision"],
                ],
            )
            ledger.same(
                "C stores both sibling revision records in its own unit",
                writes[0].records
                    .filter((entry: any) => entry.meta.source === "compress-induced")
                    .map((entry: any) => [entry.target.callID, entry.kind, entry.unit === c.id])
                    .sort(),
                [
                    ["call_edit", "dropItem", true],
                    ["call_read", "replace", true],
                ],
            )
        }
        const durableAfterApplication = structuredClone(core.drive.snapshot().entries)

        // Product evidence is historical, even when the finished graph contains legacy B.
        const featureOn = structuredClone(cfg)
        featureOn.tools.settings.appliedCallPlaceholders = true
        const plan = planApplicationAppliedCalls(
            before.read.basis,
            { graph: finished, regions: {}, state: owner.ownerState },
            featureOn,
            {
                kind: "test-characters",
                count: (value) => value.length,
                countBatch: (values) => values.join(" ").length,
            },
            author(3),
        )
        const placeholder = plan.records.find((entry) => entry.target.callID === "call_STAGE1")
        assert.ok(
            placeholder,
            "historical B must win over the legacy projection for applied-call evidence",
        )
        // CP-ctx-090 C1/C2: the applied compress call shows `{}` beside a result note naming block b1 and the call's own
        // topic and range, written as one pair. The expected note is CP-090 C2's template filled by hand from stage1's
        // stored input above, not the product encoder; a CP-088 `applied_as` or CP-083 stub head would fail it.
        const pair = plan.records.filter((entry) => entry.target.callID === "call_STAGE1")
        ledger.same(
            "B's historical application remains b1",
            {
                fields: pair.map((entry) => entry.field).sort(),
                input: JSON.stringify(pair.find((entry) => entry.field === "tool.input")?.value),
                note: pair.find((entry) => entry.field === "tool.output")?.value,
                oneKind: new Set(pair.map((entry) => JSON.stringify((entry as any).meta))).size === 1,
            },
            {
                fields: ["tool.input", "tool.output"],
                input: "{}",
                note: "ICM \u00b7 This call's summary became block b1, after which ICM pruned this call's arguments (topic \"old B\", range msg0002 to msg0003).",
                oneKind: true,
            },
        )

        const compare = async (host: Fake, label: string, lo?: number) => {
            const seen = await observe(host, label, {
                ...(lo === undefined ? {} : { lo }),
                config: cfg,
                slot: host === core ? owner : slot(),
            })
            ledger.states++
            ledger.same(
                `${label}: ICM equals Core`,
                signature(seen.read.messages),
                signature(seen.core),
            )
            ledger.same(
                `${label}: independent native-v1 presentation`,
                populationSignature(seen.read.messages, lo ?? 0),
                populationSignature(native.render(), lo ?? 0),
            )
            const own = seen.read.basis.history.graph.records.find(
                (record) =>
                    record.kind !== "recorded-v6-exact-compress" && record.createdBlockId === 3,
            ) as any
            ledger.same(
                `${label}: historical C D matches native`,
                own.removableMessageIds,
                nativeC.removableMessageIds,
            )
            ledger.same(
                `${label}: historical C O matches native`,
                [...own.omittedMessageIds].sort(),
                [...nativeC.omittedMessageIds].sort(),
            )
            const index = readAppliedCallEvidence(
                seen.read.basis.view,
                seen.read.basis.mapped,
                new Map(),
            )
            const authorKey = historicalB.authoredKey
            ledger.same(
                `${label}: historical B application index survives`,
                index.get(`${authorKey.messageId}\0${authorKey.partId}\0${authorKey.callId}`)
                    ?.compressBlockId,
                1,
            )
            if (partial) {
                const activeC = seen.read.basis.policyGraph.graph.records.find(
                    (record: any) => record.createdBlockId === 3,
                )!
                ledger.same(
                    `${label}: C re-projects without rewriting its historical identity`,
                    activeC.kind,
                    lo === undefined ? "legacy-compress" : "exact-compress",
                )
                ledger.same(
                    `${label}: C's outside-A row stays hidden`,
                    seen.read.messages.some((message) => message.info.id === id("later")),
                    false,
                )
                if (lo === undefined)
                    ledger.same(
                        `${label}: projection-only floor retains C's unique outside-A omission`,
                        seen.read.basis.policyGraph.graph.legacyCompressedMessageIds.includes(
                            id("later"),
                        ),
                        true,
                    )
                if (induced)
                    ledger.same(
                        `${label}: surviving revisions follow the current owner projection`,
                        ["call_read", "call_edit"].map((callID) =>
                            seen.read.basis.policyGraph.graph.outputs.revisions[
                                callID
                            ].revisions.map((revision) => revision.commit.kind),
                        ),
                        [
                            [lo === undefined ? "legacy-unanchored" : "tool-call"],
                            [lo === undefined ? "legacy-unanchored" : "tool-call"],
                        ],
                    )
            }
            return seen
        }
        await compare(core, "C in returned-B population", 3)
        await compare(coldCopy(core), "C cold in returned-B population", 3)
        native.state.outputAuthority.legacyCompressedMessageIds = ALL_FIVE.map(id)
        await compare(core, "C after returning to full population")
        await compare(coldCopy(core), "C cold in full population")
        native.state.outputAuthority.legacyCompressedMessageIds = []
        await compare(core, "C after re-entering returned-B population", 3)
        if (partial)
            ledger.same(
                "population changes never persist a projection or rewrite historical evidence",
                core.drive.snapshot().entries,
                durableAfterApplication,
            )
        return ledger.finish()
    } finally {
        restore()
    }
}

export const retirementSubcases: RetirementSubcase[] = [
    { name: "1. omit-only ICM unit", run: omitOnly },
    { name: "2. Q-AF As-only unit", run: asOnly },
    { name: "3. surviving-revision compress-induced unit", run: survivingRevision },
    { name: "4. A consumes B, retire A", run: retireConsumer },
    { name: "5. A consumes B, retire B", run: retireConsumed },
    {
        name: "6. revert of the retiring commit, and the content-change contrast",
        run: revertAndContrast,
    },
    { name: "N1. live masked carrier outside the population", run: maskedCarrierOutsidePopulation },
    { name: "7. chained direct overlap and product-only third selection", run: threeCarrierChain },
    {
        name: "8-user. inherited omissions overlap a user-held direct selection",
        run: () => overlappingHolds("user"),
    },
    {
        name: "8-task. inherited omissions overlap a Task-held direct selection",
        run: () => overlappingHolds("task"),
    },
    {
        name: "R79 returned B conditional product-only queue consumption",
        run: () => returnedBConsumption("product-only"),
    },
    { name: "R79 returned B raw-range consumption", run: () => returnedBConsumption("raw-range") },
    {
        name: "R79 returned B anchor-only public consumption",
        run: () => returnedBConsumption("anchor-only"),
    },
    {
        name: "R79 partial-unit C keeps an outside-A omission in its projection floor",
        run: () => returnedBConsumption("partial-floor"),
    },
    {
        name: "R79 partial-unit C retains induced sibling revisions after legacy downgrade",
        run: () => returnedBConsumption("partial-induced"),
    },
]
