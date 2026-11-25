import assert from "node:assert/strict"
import { test } from "node:test"
import { pathToFileURL } from "node:url"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import {
    SESSION,
    facts,
    decodeRow,
    fixtureRows,
    template,
} from "../.c0/packages/core/test/acf/context/suite"
import type {
    ContextRecord,
    ContextDomain,
    StoredRow as CoreRow,
} from "../.c0/packages/plugin/src/promise/acf-context"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createSessionState } from "../lib/state/state"
import { defaultConfig } from "../lib/config"
import type { Logger } from "../lib/logger"
import {
    readPolicyView,
    observePreparedPopulation,
    type RecordsSession,
} from "../lib/host/v2/policy-view"
import { mapRows, type StoredRow } from "../lib/host/v2/evidence"
import { isNativelyCompacted } from "../lib/shared-utils"
import { isStepProtected } from "../lib/state/utils"
import { extractToolContent } from "../lib/token-utils"
import { shellResultSpan } from "../lib/host/v2/shell-rows"
import { isUserAuthoredMessage } from "../lib/messages/utils"
import {
    buildRawMessageIndex,
    deriveAppliedCallIndex,
    appliedCallKey,
    applyAppliedCallPlaceholders,
} from "../lib/messages/active-representation"
import { readRecordGraph } from "./host-v2-record-oracle"
import type { CoreRecord, RecordCore, CoreView } from "../lib/host/v2/records/types"
import {
    compileRecordChange,
    commitFinishedGraph,
    type FinishedGraph,
} from "../lib/host/v2/records/compile"
import { authoredAt } from "../lib/host/v2/records/read"
import {
    computeCandidateRecordIntegrity,
    computeStoredSummaryFingerprint,
} from "../lib/state/fingerprints"
import { recomputeRecordIntegrity } from "../lib/state/migration"
import { configuredTool, setHostToolBinding, V2_HOST_BINDING } from "../lib/host/tool-binding"
import { getFilePathsFromParameters } from "../lib/protected-file-patterns"
import { decodeIcmV2State, encodeIcmV2State } from "../lib/host/v2/state"
import { CoreRecordReadRefusal, CorePreInstallRefusal } from "../lib/host/v2/records/errors"
import { recordsToolBridge } from "../lib/host/v2/records/tool-bridge"
import { recordTestPolicy } from "./host-v2-record-test-policy"
import { commitIcmV2State, icmApplication } from "../lib/host/v2/state-commit"
import {
    classifyAsyncCallbacks,
    callbackEnvelopePrefix,
    callbackEnvelopeSuffix,
    taskStartStubPrefix,
    asyncRegionKey,
} from "../lib/messages/async-task-return"
import { classifyV2Callbacks } from "../lib/host/v2/async"

import { v1PhaseOracle, v1OracleSkip, v1PresenterOracle, v1PresenterOracleSkip } from "./v1-phase-oracle"
// The director authorized the v0.14 optional unit fields before the replacement pin.
// Check the frozen common subset both ways, not false exact equality with v0.13.
function frozenRecord(record: CoreRecord): ContextRecord {
    return record
}
function documentedRecord(record: ContextRecord): CoreRecord {
    return record
}
function unitTypeControls() {
    const good: CoreRecord = { id: "effect", kind: "omit", intervals: [], unit: "carrier" }
    const badRecovery: CoreRecord = {
        id: "floor",
        kind: "replace",
        field: "text",
        target: { messageID: id("callback") },
        value: "notice",
        recoverable: true,
        // @ts-expect-error v0.18 forbids a recoverable replacement from joining a unit.
        unit: "carrier",
    }
    const badCarrier: CoreRecord = {
        id: "carrier",
        kind: "carrier",
        anchor: id("body"),
        text: "text",
        // @ts-expect-error A carrier itself cannot carry a unit link.
        unit: "carrier",
    }
    const badHide: CoreRecord = {
        id: "hide",
        kind: "hideCarrier",
        carrier: "carrier",
        // @ts-expect-error hideCarrier already names its target; it cannot carry unit.
        unit: "carrier",
    }
    void [good, badCarrier, badHide, badRecovery]
}
function contract(domain: ContextDomain): RecordCore {
    return domain
}
void [frozenRecord, documentedRecord, contract, unitTypeControls]
const logger = { info() {}, warn() {}, debug() {}, error() {} } as unknown as Logger
const config = () => {
    const value = structuredClone(defaultConfig)
    value.contextAwareness.stepProtection = 0
    return value
}
const id = (name: string) => `msg_${name}` as CoreRow["message"]["id"]
const row = (seq: number, name: string, type: string, extra = {}): CoreRow => ({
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
const tool = (
    callID: string,
    name = "read",
    input: Record<string, unknown> = { path: "a" },
    status = "completed",
    output = "raw output",
) => ({
    type: "tool",
    id: callID,
    name,
    state: {
        status,
        input,
        ...(status === "running" ? { metadata: {} } : {}),
        ...(status === "completed"
            ? { content: [{ type: "text", text: output }] }
            : status === "error"
              ? { error: { type: "tool.execution", message: output } }
              : {}),
    },
    time: { created: 2, ...(status === "completed" || status === "error" ? { completed: 3 } : {}) },
})
function slot(): RecordsSession {
    const value = createIcmV2SessionState<any, any>() as RecordsSession
    value.policy = createSessionState()
    value.policy.sessionId = SESSION
    value.policy.contextAwareness.managementPhaseActive = true
    return value
}
async function setup(rows: CoreRow[], labels = false) {
    const core = createFake(rows, { sessionID: SESSION })
    await core.domain.register({
        ...FOUNDATION_OWNER,
        labels: labels ? template : null,
        owns: async () => true,
    })
    await core.drive.enroll(facts())
    return core
}
test("M2b warm read: an overtaken policy read cannot lower the revision or install an older graph", async () => {
    const core = await setup(sourceRows())
    const entry = slot()
    entry.ownerState.writerSessionID = SESSION
    const graph = entry.policy!.outputAuthority
    const newer = { ...entry.ownerState, checkpointEpoch: 17, blockLabelHighWater: 43 }
    let revision = -1
    const wrapped: RecordCore = {
        ...core.domain,
        view: async (session, options) => {
            const view = await core.domain.view(session, options)
            revision = view.revision + 1
            entry.latestViewRevision = revision
            entry.ownerState = newer
            return view
        },
    }
    await assert.rejects(
        readPolicyView(wrapped, SESSION, entry, config(), logger),
        CorePreInstallRefusal,
    )
    assert.equal(entry.latestViewRevision, revision)
    assert.equal(entry.ownerState, newer)
    assert.equal(entry.policy!.outputAuthority, graph)
})
test("M2b warm read: an equal-revision policy read still publishes its fresh graph", async () => {
    const core = await setup(sourceRows())
    const entry = slot()
    entry.ownerState.writerSessionID = SESSION
    entry.latestViewRevision = (await core.domain.view(SESSION, { presented: false })).revision
    let read!: Awaited<ReturnType<typeof readPolicyView>>
    await assert.doesNotReject(async () => {
        read = await readPolicyView(core.domain, SESSION, entry, config(), logger)
    })
    assert.equal(entry.latestViewRevision, read.basis.revision)
    assert.ok(entry.policy!.messageRefs.byRawId.has(id("goal")))
    assert.ok(read.messages.some((message) => message.info.id === id("body")))
})
test("M2b warm read: installing K8 syncs unmoved kernel history while preserving unstored stats", async () => {
    const core = await setup(sourceRows())
    const entry = slot()
    entry.ownerState.writerSessionID = SESSION
    entry.policy!.stats = { manageTokenCounter: 3, totalManageTokens: 4 }
    const view = await core.domain.view(SESSION, { presented: false })
    const state = {
        ...entry.ownerState,
        checkpointEpoch: 9,
        resetCount: 5,
        stats: { manageTokenCounter: 33, totalManageTokens: 44 },
    }
    assert.equal(
        (
            await core.domain.commit(SESSION, {
                base: view.revision,
                author: { kind: "preparation" },
                records: [],
                state: encodeIcmV2State(state),
            })
        ).ok,
        true,
    )
    await readPolicyView(core.domain, SESSION, entry, config(), logger)
    assert.equal(entry.policy!.checkpointEpoch, 9)
    assert.equal(entry.policy!.resetCount, 5)
    assert.deepEqual(entry.policy!.stats, { manageTokenCounter: 3, totalManageTokens: 4 })
})
const sourceRows = () => [
    row(1, "goal", "user", { text: "goal" }),
    row(2, "body", "assistant", {
        content: [{ type: "text", text: "lead" }, tool("call_body_123")],
    }),
    row(5, "stage", "assistant", {
        content: [
            { type: "text", text: "lead" },
            { type: "reasoning", text: "plan" },
            tool("call_STAGE123", "extract-distill", {
                targets: [{ id: "msg0001-body12", distillation: "z".repeat(1000) }],
            }),
        ],
    }),
    row(8, "execute", "assistant", { content: [tool("call_EXECUTE", "execute-management")] }),
]
async function commit(core: Awaited<ReturnType<typeof setup>>, records: CoreRecord[], other = {}) {
    const view = await core.domain.view(SESSION, { presented: false })
    const result = await core.domain.commit(SESSION, {
        base: view.revision,
        author: { kind: "tool-call", messageID: id("execute"), callID: "call_EXECUTE" },
        records,
        ...other,
    })
    assert.equal(result.ok, true, JSON.stringify(result))
    return result
}
const outputRecord = (value: string): CoreRecord => ({
    id: "output1",
    kind: "replace",
    target: { messageID: id("body"), callID: "call_body_123" },
    field: "tool.output",
    value,
    meta: {
        v: 2,
        kind: "tool",
        source: "extract-distill",
        form: "extract-distill",
        authored: { seq: 5, callId: "call_STAGE123" },
    },
})

const NATIVE_CHILD = "ses_native_child"
const nativeEnvelope = (body: string) =>
    `<subagent sessionID="${NATIVE_CHILD}" state="completed" description="native work">\n${body}\n</subagent>`
function nativeLaunch(notificationID: string | undefined = id("callback")) {
    const launch = tool("call_NATIVE_START", "subagent") as any
    launch.state.metadata = {
        status: "running",
        sessionID: NATIVE_CHILD,
        ...(notificationID ? { notificationID } : {}),
    }
    return row(2, "launch", "assistant", { content: [launch] })
}
function nativeCallback(seq = 4, name = "callback", text = nativeEnvelope("native body")) {
    return row(seq, name, "synthetic", {
        text,
        description: "native work",
        metadata: { source: "subagent", childID: NATIVE_CHILD, state: "completed" },
    })
}
async function mappedCallbacks(rows: CoreRow[]) {
    const core = await setup(rows)
    const view = await core.domain.view(SESSION, { presented: false })
    return mapRows(SESSION, rows.map((row) => row.message) as unknown as StoredRow[], view.rows)
        .messages
}

test("T-PV-3/T-LIFE native hidden-start regions rebuild in a cold fork with unchanged metadata", async () => {
    const rows = sourceRows().filter((row) => row.seq !== 2)
    rows.push(nativeLaunch(), nativeCallback())
    const core = await setup(rows)
    await commit(core, [
        {
            id: "hidden-start",
            kind: "omit",
            intervals: [{ lo: 2, hi: 2 }],
            meta: { v: 2, kind: "floor" },
        },
        {
            id: "native-region",
            kind: "replace",
            target: { messageID: id("callback") },
            field: "text",
            value: nativeEnvelope("reduced callback"),
            meta: {
                v: 2,
                kind: "region",
                form: "extract-distill",
                source: "extract-distill",
                authored: { seq: 5, callId: "call_STAGE123" },
                executor: "call_EXECUTE",
                region: { seq: 4, tag: "task_result" },
            },
        },
    ])
    const parent = await equality(core)
    assert.equal(parent.classifications.get(id("callback"))?.kind, "classified")
    assert.equal(
        parent.messages.some((message) => message.info.id === id("launch")),
        false,
    )
    const CHILD = "ses_native_fork" as typeof SESSION
    const fork = core.drive.fork({ sessionID: CHILD, eventID: "evt_native_fork", through: 8 })
    const child = createFake([], { sessionID: CHILD, snapshot: fork.snapshot })
    const childSlot = slot()
    childSlot.policy!.sessionId = CHILD
    const rebuilt = await readPolicyView(child.domain, CHILD, childSlot, config(), logger).catch(
        (error) => assert.fail(String(error)),
    )
    const callbackID = fork.event.rows.find(([parent]) => parent === id("callback"))![1]
    const stageID = fork.event.rows.find(([parent]) => parent === id("stage"))![1]
    assert.notEqual(callbackID, id("callback"))
    assert.equal(rebuilt.classifications.get(callbackID)?.kind, "classified")
    assert.ok(
        rebuilt.messages
            .find((message) => message.info.id === callbackID)
            ?.parts.some(
                (part) => part.type === "text" && part.text === nativeEnvelope("reduced callback"),
            ),
    )
    const revisions = Object.values(rebuilt.basis.history.regions).flat()
    assert.equal(revisions.length, 1)
    assert.equal(revisions[0].authoredKey?.partId, `${stageID}#2`)
    assert.equal((await child.domain.view(CHILD, { presented: false })).fork?.through, 8)
})

test("C-6 native pairing reserves later exact callbacks, does not consume malformed bodies and rejects ambiguity", async () => {
    const reserved = await mappedCallbacks([
        nativeLaunch(),
        nativeCallback(3, "orphan"),
        nativeCallback(),
    ])
    const outcomes = classifyV2Callbacks(reserved)
    assert.equal(outcomes.get(id("orphan"))?.kind, "not-classified")
    assert.equal(outcomes.get(id("callback"))?.kind, "classified")
    const fallback = nativeLaunch()
    delete (fallback.message as any).content[0].state.metadata.notificationID
    const malformed = await mappedCallbacks([
        fallback,
        nativeCallback(3, "malformed", "not the envelope"),
        nativeCallback(),
    ])
    assert.equal(classifyV2Callbacks(malformed).get(id("malformed"))?.kind, "not-classified")
    assert.equal(classifyV2Callbacks(malformed).get(id("callback"))?.kind, "classified")
    const duplicate = tool("call_NATIVE_SECOND", "subagent") as any
    duplicate.state.metadata = { status: "running", sessionID: NATIVE_CHILD }
    const second = row(3, "launch2", "assistant", { content: [duplicate] })
    const ambiguous = await mappedCallbacks([fallback, second, nativeCallback()])
    assert.equal(classifyV2Callbacks(ambiguous).get(id("callback"))?.kind, "not-classified")
})

test("C-6 per-row merge keeps legacy SDK and native callback classifications", async () => {
    const child = "ses_legacy_child"
    const launch = tool(
        "call_LEGACY_START",
        "task",
        { description: "legacy work" },
        "completed",
        taskStartStubPrefix(child) + "</task>",
    ) as any
    launch.state.metadata = {
        background: true,
        sessionId: child,
        jobId: child,
        parentSessionId: SESSION,
    }
    const mapped = await mappedCallbacks([
        row(0, "legacy-launch", "assistant", { content: [launch] }),
        row(1, "legacy-callback", "synthetic", {
            text:
                callbackEnvelopePrefix(child, "completed") +
                "legacy body" +
                callbackEnvelopeSuffix("completed"),
        }),
        nativeLaunch(),
        nativeCallback(),
    ])
    // SDK-classifier control, not an assertion about M3's importer framing. Built on the test's own
    // copies: raw mapped rows are frozen in tests (cost fix S1), so dropping `host` copies them.
    const messages = mapped.map((message) => message.info.id.startsWith("msg_legacy-")
        ? { info: message.info, parts: message.parts.map((part) => ({ ...part })) } : message)
    messages.find((message) => message.info.id === id("legacy-callback"))!.parts[0].id =
        "prt_legacy_callback"
    const outcomes = classifyAsyncCallbacks(messages)
    assert.equal(outcomes.get(id("legacy-callback"))?.kind, "classified")
    assert.equal(outcomes.get(id("callback"))?.kind, "classified")
})

test("C-6 whole-graph corruption is a typed read refusal before policy installation", async () => {
    const core = await setup(sourceRows())
    await commit(core, [
        {
            id: "bad-graph",
            kind: "carrier",
            anchor: id("body"),
            text: "invalid owner graph",
            meta: {
                v: 2,
                kind: "exact-compress",
                blockId: 1,
                authored: { seq: 5, callId: "call_STAGE123" },
                range: { startSeq: 2, endSeq: 2 },
                direct: [],
                preserve: [{ callId: "call_body_123", parentSeq: 2, reason: "authored-preserve" }],
                effects: [
                    {
                        callId: "call_MISSING",
                        parentSeq: 2,
                        disposition: "surviving-revision",
                        parentBases: ["authored-retained"],
                    },
                ],
            },
        },
    ])
    const state = slot(),
        before = state.policy!.outputAuthority
    await assert.rejects(
        () => readPolicyView(core.domain, SESSION, state, config(), logger),
        (error: unknown) => error instanceof CoreRecordReadRefusal && error.recordID === "graph",
    )
    assert.equal(state.policy!.outputAuthority, before)
    assert.equal(state.latestViewRevision, null)
})

/** Presentation comparison is value-complete at ICM's mapped boundary, including files and errors. */
function canonical(
    messages: ReturnType<typeof mapRows>["messages"],
    basis?: Awaited<ReturnType<typeof readPolicyView>>["basis"],
) {
    return messages.map((message) => ({
        id: message.info.id.startsWith("msg_icm_summary_")
            ? `ctx_${[...(basis?.history.carriers ?? [])].find(([block]) => message.parts.some((part) => part.type === "text" && part.text.includes(`b${block}</icm-id>`)))?.[1]}`
            : message.info.id,
        role: message.info.role,
        parts: message.parts
            .filter(
                (part) =>
                    part.type !== "step-start" &&
                    part.type !== "step-finish" &&
                    part.type !== "compaction",
            )
            .map((part) =>
                part.type === "tool"
                    ? {
                          type: "tool",
                          callID: part.callID,
                          tool: part.tool,
                          state: { ...part.state, time: undefined },
                      }
                    : part.type === "text" || part.type === "reasoning"
                      ? { type: part.type, text: part.text }
                      : part.type === "file"
                        ? {
                              type: part.type,
                              url: part.url,
                              mime: part.mime,
                              filename: part.filename,
                          }
                        : part,
            ),
    }))
}
async function equality(
    core: Awaited<ReturnType<typeof setup>>,
    state = slot(),
    cfg = config(),
    boundary: any = "latest",
) {
    const policy = await readPolicyView(core.domain, SESSION, state, cfg, logger, boundary).catch(
        (error) => assert.fail(String(error)),
    )
    const presented = await core.domain.bodies(SESSION, undefined, { presented: true, boundary })
    const view = await core.domain.view(SESSION, { presented: true, boundary })
    const mapped = mapRows(SESSION, presented as unknown as StoredRow[], view.rows)
    assert.deepEqual(
        canonical(policy.messages, policy.basis),
        canonical(mapped.messages),
        "T-PV-1 Core presentation",
    )
    return policy
}

test("T-PV-1 raw view equals Core, raw inputs survive replacement; cold staging part ID is not call ID", async () => {
    const core = await setup(sourceRows())
    await commit(core, [outputRecord("reduced")])
    const policy = await equality(core)
    const raw = policy.rawMessages.find((message) => message.info.id === id("body"))!
    assert.equal((raw.parts[2] as any).state.input.path, "a")
    assert.equal((raw.parts[2] as any).state.output, "raw output")
    const revision = policy.basis.history.graph.outputs.revisions.call_body_123.revisions[0]
    assert.equal((revision as any).authoredKey.partId, `${id("stage")}#2`)
    const index = deriveAppliedCallIndex(policy.basis.history.graph, {}, () => true)
    assert.ok(index.has(appliedCallKey(id("stage"), `${id("stage")}#2`, "call_STAGE123")))
    const cold = createFake([], { sessionID: SESSION, snapshot: core.drive.snapshot() })
    assert.deepEqual(
        (await readPolicyView(cold.domain, SESSION, slot(), config(), logger)).basis.history.graph,
        policy.basis.history.graph,
    )
})

test("T-PV-8 imported ordinals, append stability, skill user hold and raw-only calls", async () => {
    const core = await setup(sourceRows())
    const snapshot = {
        ...core.drive.snapshot(),
        imported: [{ messageID: id("body"), ordinal: 321 }],
    }
    const fork = createFake([], { sessionID: SESSION, snapshot })
    const state = slot(),
        calls: unknown[] = []
    const domain: RecordCore = {
        ...fork.domain,
        view: async (session, options) => {
            calls.push(options)
            assert.equal(options.presented, false)
            if (options.boundary !== "latest") assert.equal(options.bodies, true)
            return fork.domain.view(session, options)
        },
        bodies: async (session, ids, options) => {
            calls.push(options)
            assert.deepEqual(options, { presented: false })
            return fork.domain.bodies(session, ids, options)
        },
    }
    await readPolicyView(domain, SESSION, state, config(), logger)
    assert.equal(state.policy!.messageRefs.byRawId.get(id("body")), "msg0321")
    fork.drive.append(
        row(12, "skill", "skill", { skill: "skill_fixture", name: "fixture", text: "skill" }),
    )
    const next = await readPolicyView(domain, SESSION, state, config(), logger)
    assert.equal(state.policy!.messageRefs.byRawId.get(id("body")), "msg0321")
    assert.ok(
        isUserAuthoredMessage(next.rawMessages.find((message) => message.info.id === id("skill"))!),
    )
    assert.equal(
        calls.length,
        5,
        "only the uninitialized entry additionally loads Core's latest normalization population",
    )
    assert.equal(calls.filter((call: any) => call.boundary === "latest").length, 1)
})

test("T-COMP-11 unknown meta and unresolved staging seq/call refuse visibly", async () => {
    const core = await setup(sourceRows())
    await commit(core, [outputRecord("reduced")])
    const view = await core.domain.view(SESSION, { presented: false, bodies: true })
    const bodies = await core.domain.bodies(SESSION, undefined, { presented: false })
    const mapped = mapRows(SESSION, bodies as unknown as StoredRow[], view.rows)
    for (const authored of [
        { seq: 999, callId: "call_STAGE123" },
        { seq: 5, callId: "not_the_call" },
    ]) {
        const corrupt: CoreView = {
            ...view,
            records: view.records.map((entry) => ({
                ...entry,
                meta: { ...(entry.meta as any), authored },
            })),
        }
        assert.throws(
            () => readRecordGraph(corrupt, mapped),
            (error: unknown) =>
                error instanceof CoreRecordReadRefusal && error.detail.includes("does not resolve"),
        )
    }
    assert.throws(() =>
        readRecordGraph(
            { ...view, records: view.records.map((entry) => ({ ...entry, meta: { v: 2 } })) },
            mapped,
        ),
    )
    assert.throws(
        () =>
            readRecordGraph(
                {
                    ...view,
                    records: view.records.map((entry) => ({ ...entry, record: undefined })),
                },
                mapped,
            ),
        (error: unknown) =>
            error instanceof CoreRecordReadRefusal && error.detail.includes("body missing"),
    )
})

test("T-PV-6 same-phase raw append and running→terminal refresh without ICM commit", async () => {
    const core = await setup([
        ...sourceRows(),
        row(10, "running", "assistant", {
            content: [tool("call_fresh123", "read", { path: "fresh" }, "running")],
        }),
    ])
    const state = slot(),
        first = await readPolicyView(core.domain, SESSION, state, config(), logger)
    const revision = first.basis.revision
    assert.equal(first.active.get("call_fresh123")?.kind, "nonterminal")
    const snap = core.drive.snapshot()
    snap.rows = snap.rows.map((entry) =>
        entry.seq === 10
            ? row(10, "running", "assistant", { content: [tool("call_fresh123")] })
            : entry,
    )
    const fresh = createFake([], { sessionID: SESSION, snapshot: snap })
    fresh.drive.append(row(12, "new", "assistant", { content: [tool("call_new12345")] }))
    const second = await readPolicyView(fresh.domain, SESSION, state, config(), logger)
    assert.equal(second.basis.revision, revision)
    assert.equal(second.active.get("call_fresh123")?.kind, "raw-terminal")
    assert.equal(state.policy!.toolParameters.get("call_fresh123")?.status, "completed")
    assert.ok([...state.policy!.manageableIdMap.values()].includes("call_new12345"))
    assert.equal(state.policy!.messageRefs.byRawId.get(id("body")), "msg0001")
})

test("T-PV-6 canonical admission honors re-refinement, file holds, and withheld absence", async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const core = await setup(sourceRows())
        await commit(core, [outputRecord("reduced")])
        const cfg = config()
        cfg.protectedDistilledOutputs = true
        let state = slot()
        await readPolicyView(core.domain, SESSION, state, cfg, logger)
        assert.equal(
            [...state.policy!.manageableIdMap.values()].includes("call_body_123"),
            false,
            "distilled hold is not bypassed by the v2 reader",
        )
        state.policy!.promotedCallIds.add("call_body_123")
        await readPolicyView(core.domain, SESSION, state, cfg, logger)
        assert.equal([...state.policy!.manageableIdMap.values()].includes("call_body_123"), true)
        state = slot()
        cfg.protectedFilePatterns = ["a"]
        await readPolicyView(core.domain, SESSION, state, cfg, logger)
        assert.equal(
            [...state.policy!.manageableIdMap.values()].includes("call_body_123"),
            false,
            "raw path survives replacement",
        )
        state = slot()
        cfg.protectedFilePatterns = []
        cfg.protectedDistilledOutputs = false
        const heldCore = await setup(sourceRows())
        await commit(heldCore, [
            {
                ...outputRecord("recoverable notice"),
                recoverable: true,
                meta: { v: 2, kind: "withholding" },
            } as CoreRecord,
        ])
        await equality(heldCore, state, cfg)
        assert.equal([...state.policy!.manageableIdMap.values()].includes("call_body_123"), false)
    } finally {
        restore()
    }
})

test("C-6 read refusal is atomic, identifies its record once, and preserves queue/basis", async () => {
    const core = await setup(sourceRows())
    await commit(core, [outputRecord("reduced")])
    const state = slot(),
        prior = await readPolicyView(core.domain, SESSION, state, config(), logger)
    const graph = state.policy!.outputAuthority,
        refs = state.policy!.messageRefs,
        ownerState = state.ownerState
    state.queueBasis = prior.basis
    const warnings: unknown[] = []
    const log = {
        info() {},
        debug() {},
        error() {},
        warn: (...args: unknown[]) => {
            warnings.push(args)
        },
    } as unknown as Logger
    const corrupt: RecordCore = {
        ...core.domain,
        view: async (session, options) => {
            const view = await core.domain.view(session, options)
            return { ...view, records: view.records.map((entry) => ({ ...entry, meta: { v: 2 } })) }
        },
    }
    for (let attempt = 0; attempt < 2; attempt++)
        await assert.rejects(
            readPolicyView(corrupt, SESSION, state, config(), log),
            (error: unknown) =>
                error instanceof CoreRecordReadRefusal &&
                error.recordID === "output1" &&
                /presented context is unchanged/.test(error.message),
        )
    assert.equal(warnings.length, 1)
    assert.equal(state.policy!.outputAuthority, graph)
    assert.equal(state.policy!.messageRefs, refs)
    assert.equal(state.ownerState, ownerState)
    assert.equal(state.queueBasis, prior.basis)
})

test("C-6 fallback boundary follows the next raw serving model; empty queues retain no body basis", async () => {
    const core = await setup(sourceRows()),
        state = slot()
    await readPolicyView(core.domain, SESSION, state, config(), logger)
    assert.equal(state.boundary, null)
    assert.equal(state.queueBasis, null)
    core.drive.append(
        row(20, "model2", "assistant", {
            model: { providerID: "test2", id: "model2" },
            content: [],
        }),
    )
    assert.deepEqual(
        (await readPolicyView(core.domain, SESSION, state, config(), logger)).basis.boundary,
        { providerID: "test2", id: "model2" },
    )
    await readPolicyView(core.domain, SESSION, state, config(), logger, "local")
    assert.equal(
        state.boundary,
        "local",
        "explicit serving boundary is retained, unlike a fallback",
    )
})

test("T-PV-10/11 compaction membership and one post-compaction step chronology", async () => {
    const rows = [
        ...Array.from({ length: 5 }, (_, n) =>
            row(n + 1, `before${n}`, "assistant", { content: [{ type: "text", text: "old" }] }),
        ),
        row(7, "compact", "compaction", {
            status: "completed",
            reason: "manual",
            summary: "checkpoint",
        }),
        row(8, "body", "assistant", { content: [tool("call_held123")] }),
        ...Array.from({ length: 4 }, (_, n) =>
            row(n + 9, `after${n}`, "assistant", { content: [{ type: "text", text: "new" }] }),
        ),
    ]
    const core = await setup(rows),
        state = slot(),
        cfg = config()
    cfg.contextAwareness.stepProtection = 4
    const policy = await readPolicyView(core.domain, SESSION, state, cfg, logger)
    assert.equal(state.policy!.currentStep, 5)
    assert.equal(
        policy.chronology.toolOccurrences.find(({ part }) => part.callID === "call_held123")?.step,
        1,
    )
    assert.equal(isStepProtected(state.policy!, cfg, 1), false)
    for (const message of policy.rawMessages)
        assert.equal(isNativelyCompacted(state.policy!, message), message.info.time.created < 7)
    state.policy!.icmPopulation = undefined
    state.policy!.lastCompaction = 7
    for (const message of policy.rawMessages)
        assert.equal(isNativelyCompacted(state.policy!, message), message.info.time.created < 7)
    observePreparedPopulation(state, {
        assistantMessageID: id("after3"),
        boundary: "latest",
        population: policy.basis.view.population!,
        intervals: [{ lo: 7, hi: 12 }],
    })
    await readPolicyView(core.domain, SESSION, state, cfg, logger)
    assert.equal(state.policy!.currentStep, 4, "clock excludes owning assistant's own step-start")
})

test("T-SHELL mapper exposes only ! shell bodies and prices their one real string", async () => {
    const rows = fixtureRows().filter(
        (entry) => entry.seq <= 7 || entry.message.id === "msg_shell_result",
    )
    const core = await setup(rows),
        policy = await readPolicyView(core.domain, SESSION, slot(), config(), logger)
    const shell = policy.rawMessages.find((message) => message.info.id === "msg_shell_result")!
    assert.equal(shell.info.role, "assistant")
    const part: any = shell.parts[0]
    assert.deepEqual(extractToolContent(part), [
        (rows.find((entry) => entry.message.id === "msg_shell_result")!.message as any).text,
    ])
    const raw = rows.find((entry) => entry.message.id === "msg_shell_result")!
        .message as unknown as StoredRow
    assert.ok(shellResultSpan(raw, rows.map((entry) => entry.message) as unknown as StoredRow[]))
    assert.equal(shellResultSpan({ ...raw, metadata: { source: "shell" } }, []), undefined)
    assert.equal(shellResultSpan({ ...raw, text: `${raw.text}bad` }, []), undefined)
    assert.equal(
        shellResultSpan({ ...raw, metadata: { ...raw.metadata, source: "subagent" } }, []),
        undefined,
    )
})

test("T-PV-10 prepared model-switch chronology retains steps excluded by the current model", async () => {
    const selected = fixtureRows()
        .filter((entry) => ["msg_summary", "msg_between", "msg_native"].includes(entry.message.id))
        .map((entry) =>
            entry.message.id === "msg_between"
                ? row(60, "between", "assistant", {
                      content: [{ type: "text", text: "a prior assistant step" }],
                  })
                : entry,
        )
    const native = selected.find((entry) => entry.message.id === "msg_native")!
    const core = await setup([
        ...selected,
        row(100, "stage", "assistant", { content: [tool("call_STAGE123", "compress")] }),
        row(110, "execute", "assistant", { content: [tool("call_EXECUTE", "execute-management")] }),
    ])
    const view = await core.domain.view(SESSION, { presented: false })
    const prepared = await core.drive.prepared({
        sessionID: SESSION,
        assistantMessageID: id("stage"),
        revision: view.revision,
        attempt: 1,
        boundary: { providerID: "other", id: "other" } as any,
        request: { system: [], messages: [], tools: [] } as any,
    })
    assert.ok(prepared)
    assert.equal(prepared.population.boundary, 40)
    const state = slot()
    observePreparedPopulation(state, prepared)
    const policy = await readPolicyView(
        core.domain,
        SESSION,
        state,
        config(),
        logger,
        (native.message as any).model,
    ).catch((error) => assert.fail(String(error)))
    assert.equal(policy.basis.view.population!.boundary, 90)
    assert.equal(state.preparedPopulation!.population.boundary, 40)
    assert.equal(
        state.policy!.currentStep,
        1,
        "the owning assistant's prior B-model request included the between step",
    )
    assert.equal(policy.chronology.stepAtMessage.get("msg_between"), 0)
    assert.equal(
        policy.chronology.toolOccurrences.find(({ part }) => part.callID === "call_STAGE123")?.step,
        2,
    )
})

test("merge state load: cold normalization uses latest, not the serving model's older population", async () => {
    const core = await setup(
        fixtureRows().filter((entry) =>
            ["msg_summary", "msg_between", "msg_native"].includes(entry.message.id),
        ),
    )
    const state = slot()
    const policy = await readPolicyView(core.domain, SESSION, state, config(), logger, {
        providerID: "other",
        id: "other",
    } as any).catch((error) => assert.fail(String(error)))
    assert.equal(policy.basis.view.population!.boundary, 40)
    assert.equal(
        state.ownerState.compactionProcessedSeq,
        90,
        "K-8 normalization uses Core's latest completed compaction even when this model falls back",
    )
    assert.equal(state.ownerState.writerSessionID, SESSION)
})

test("T-PV-1 straddle equality across native boundaries", {}, async () => {
    const fixtures = fixtureRows(),
        summary = fixtures.find((entry) => entry.message.id === "msg_summary")!,
        between = fixtures.find((entry) => entry.message.id === "msg_between")!,
        native = fixtures.find((entry) => entry.message.id === "msg_native")!
    const payload = row(96, "straddle_payload", "synthetic", {
        text: "payload after native boundary",
    })
    const core = await setup([
        summary,
        between,
        native,
        payload,
        row(100, "stage", "assistant", {
            content: [
                tool("call_STAGE123", "compress", { content: { summary: "whole straddle" } }),
            ],
        }),
        row(110, "execute", "assistant", {
            content: [tool("call_EXECUTE", "execute-management")],
        }),
    ])
    const records = unitRecords(between.message.id, between.seq, 100)
    records[0] = {
        ...records[0],
        intervals: [{ lo: between.seq, hi: payload.seq }],
        keep: [native.message.id],
    } as CoreRecord
    records[1] = {
        ...records[1],
        meta: {
            ...(records[1].meta as any),
            range: { startSeq: between.seq, endSeq: payload.seq },
            direct: [
                [between.seq, between.seq],
                [payload.seq, payload.seq],
            ],
        },
    }
    await commit(core, records)
    await equality(core, slot(), config(), { providerID: "other", id: "other" })
    const modelA = await equality(core, slot(), config(), (native.message as any).model)
    assert.ok(
        modelA.messages.some((message) => message.info.id === payload.message.id),
        "inactive carrier unit must restore post-boundary payload",
    )
    assert.equal(modelA.snapshot.view.activeBlocks.has(1), false)
})

function unitRecords(
    anchor: CoreRow["message"]["id"],
    anchorSeq: number,
    authoredSeq: number,
    block = 1,
): CoreRecord[] {
    const carrier = `unit${block}`
    return [
        {
            id: `${carrier}-omit`,
            kind: "omit",
            intervals: [{ lo: anchorSeq, hi: anchorSeq }],
            unit: carrier,
            meta: { v: 2, kind: "exact-compress" },
        },
        {
            id: carrier,
            kind: "carrier",
            anchor,
            text: `summary ${block}\n<icm-id>b${block}</icm-id>`,
            meta: {
                v: 2,
                kind: "exact-compress",
                blockId: block,
                authored: { seq: authoredSeq, callId: "call_STAGE123" },
                range: { startSeq: anchorSeq, endSeq: anchorSeq },
                direct: [[anchorSeq, anchorSeq]],
                effects: [],
                preserve: [],
            },
        },
    ]
}

test(
    "T-PV-4/9 omitted anchor, old units, fallback, kept slice and compaction revert",
    {},
    async () => {
        const fixtures = fixtureRows()
        const summary = fixtures.find((entry) => entry.message.id === "msg_summary")!
        const between = fixtures.find((entry) => entry.message.id === "msg_between")!
        const native = fixtures.find((entry) => entry.message.id === "msg_native")!
        assert.ok(summary && between && native)
        const stage = row(100, "stage", "assistant", {
            content: [tool("call_STAGE123", "compress", { content: { summary: "long enough" } })],
        })
        const execute = row(110, "execute", "assistant", {
            content: [tool("call_EXECUTE", "execute-management")],
        })
        const core = await setup([summary, between, native, stage, execute])
        await commit(core, unitRecords(between.message.id, between.seq, stage.seq))
        const model = (native.message as any).model
        const outside = await equality(core, slot(), config(), model)
        assert.equal(outside.basis.view.population!.boundary, native.seq)
        assert.equal(outside.basis.history.graph.records.length, 1)
        assert.equal(outside.snapshot.view.activeBlocks.size, 0)
        const inside = await equality(core, slot(), config(), { providerID: "other", id: "other" })
        assert.ok(inside.snapshot.view.activeBlocks.has(1))
        assert.ok(inside.snapshot.view.omittedMessageIds.has(between.message.id))
        assert.ok(inside.messages.some((message) => message.info.id.startsWith("msg_icm_summary_")))
        const snapshot = core.drive.snapshot()
        snapshot.rows = snapshot.rows.map((entry) =>
            entry.seq === native.seq
                ? {
                      ...entry,
                      message: {
                          ...entry.message,
                          metadata: { ...entry.message.metadata, keepID: between.message.id },
                      } as any,
                  }
                : entry,
        )
        const kept = createFake([], { sessionID: SESSION, snapshot })
        const keptPolicy = await equality(kept, slot(), config(), model)
        assert.equal(keptPolicy.basis.view.population!.kept!.from, between.seq)
        assert.equal(
            keptPolicy.snapshot.view.activeBlocks.size,
            0,
            "kept text belongs to Core's checkpoint, not block refs",
        )
        const old = await setup([
            row(1, "anchor", "synthetic", { text: "before checkpoint" }),
            stage,
            execute,
        ])
        await commit(old, unitRecords(id("anchor"), 1, stage.seq))
        old.drive.append(
            row(120, "newcheckpoint", "compaction", {
                status: "completed",
                reason: "manual",
                summary: "later checkpoint",
            }),
        )
        assert.equal((await equality(old)).snapshot.view.activeBlocks.size, 0)
        await old.drive.revert(120)
        assert.ok(
            (await equality(old)).snapshot.view.activeBlocks.has(1),
            "revert past compaction restores old unit",
        )
    },
)

test("A1 oracle is canonical v1 at 8881b75: mapped raw form matrix", { skip: v1OracleSkip() }, async () => {
    const oracle = await import(
        pathToFileURL(
            v1PhaseOracle().replaceAll("\\", "/").replace(/\/?$/, "/lib/") + "messages/active-representation.ts",
        ).href
    )
    const { classifyOperation, resolveTargetIdentity, materializeActiveOutput } =
        await import("../lib/messages/active-representation")
    const core = await setup(sourceRows()),
        policy = await readPolicyView(core.domain, SESSION, slot(), config(), logger)
    const raw = buildRawMessageIndex(policy.rawMessages),
        snapshot = {
            raw,
            compressionView: {
                omittedMessageIds: new Set<string>(),
                compressedParentCallIds: new Set<string>(),
                activeBlocks: new Map(),
            },
            withholdingView: {
                withheldCallIds: new Set<string>(),
                storageOnlyCallIds: new Set<string>(),
            },
            nativeCompactionView: { compactedCallIds: new Set<string>() },
        }
    const input = {
        identity: resolveTargetIdentity(raw, "call_body_123"),
        journal: undefined,
        snapshot,
        fingerprintOrderedPartIds: () => "unused",
    }
    for (const op of ["prune", "extract-distill"] as const)
        assert.deepEqual(
            classifyOperation(materializeActiveOutput(input), op),
            oracle.classifyOperation(oracle.materializeActiveOutput(input), op),
        )
})

const author = { kind: "tool-call" as const, messageID: id("execute"), callID: "call_EXECUTE" }
function finishedOutput(
    basis: Awaited<ReturnType<typeof readPolicyView>>["basis"],
    state: RecordsSession,
    representation: any,
    source: "prune" | "extract-distill" = "prune",
): FinishedGraph {
    const graph = structuredClone(basis.policyGraph.graph)
    ;(graph.outputs.revisions.call_body_123 ??= { renderFrom: 0, revisions: [] }).revisions.push({
        representation,
        source,
        commit: {
            kind: "tool-call",
            messageId: id("execute"),
            partId: `${id("execute")}#0`,
            callId: "call_EXECUTE",
        },
        authoredKey: authoredAt(basis.mapped, 5, "call_STAGE123"),
    })
    return {
        graph,
        regions: {},
        state: { ...state.ownerState, stats: { manageTokenCounter: 12, totalManageTokens: 34 } },
        delta: { total: 23, pre: 20, post: 3 },
    }
}
const noNormalization = async (): Promise<never> => {
    throw new Error("unexpected normalization")
}

async function canonicalModelParity(
    policy: Awaited<ReturnType<typeof readPolicyView>>,
    graph = policy.basis.policyGraph.graph,
) {
    const root = v1PresenterOracle().replaceAll("\\", "/").replace(/\/?$/, "/lib/")
    const oracle = await import(pathToFileURL(`${root}messages/apply-management.ts`).href)
    const factory = await import(pathToFileURL(`${root}state/state.ts`).href)
    const state = factory.createSessionState(),
        messages = structuredClone(policy.rawMessages),
        cfg = config()
    cfg.tools.settings.appliedCallPlaceholders = false
    state.outputAuthority = structuredClone(graph)
    oracle.applyManagement(state, logger, cfg, messages)
    assert.deepEqual(
        canonical(policy.messages, policy.basis),
        canonical(messages, policy.basis),
        "canonical A1 applyManagement at 8881b75",
    )
}

test("T-COMP-3/DS-6 stacked body revisions supersede siblings, retain historical products and undo independently", { skip: v1PresenterOracleSkip() }, async () => {
    for (const successor of [
        { kind: "prune" },
        { kind: "extract-distill", text: "second product" },
    ]) {
        const core = await setup(sourceRows())
        await commit(core, [outputRecord("first product")])
        core.drive.append(
            row(11, "stage2", "assistant", { content: [tool("call_STAGE2", "extract-distill")] }),
        )
        core.drive.append(
            row(12, "execute2", "assistant", {
                content: [tool("call_EXEC2", "execute-management")],
            }),
        )
        const state = slot(),
            before = await readPolicyView(core.domain, SESSION, state, config(), logger)
        const finished = finishedOutput(
            before.basis,
            state,
            successor,
            successor.kind === "prune" ? "prune" : "extract-distill",
        )
        const revision = finished.graph.outputs.revisions.call_body_123.revisions.at(-1)! as any
        revision.authoredKey = authoredAt(before.basis.mapped, 11, "call_STAGE2")
        revision.commit = {
            kind: "tool-call",
            messageId: id("execute2"),
            partId: `${id("execute2")}#0`,
            callId: "call_EXEC2",
        }
        const secondAuthor = {
            kind: "tool-call" as const,
            messageID: id("execute2"),
            callID: "call_EXEC2",
        }
        const compiled = compileRecordChange(before.basis, finished, secondAuthor)
        assert.deepEqual(compiled.supersede, [{ by: compiled.records[0].id, ids: ["output1"] }])
        assert.equal(
            (
                await commitFinishedGraph(
                    core.domain,
                    SESSION,
                    state,
                    before.basis,
                    finished,
                    secondAuthor,
                    { revalue: noNormalization },
                )
            ).result.ok,
            true,
        )
        const cold = await equality(
            createFake([], { sessionID: SESSION, snapshot: core.drive.snapshot() }),
        )
        assert.equal(cold.basis.view.records.find((entry) => entry.id === "output1")!.masked, true)
        assert.equal(cold.basis.history.graph.outputs.revisions.call_body_123.revisions.length, 2)
        await canonicalModelParity(cold, finished.graph)
        // The second commit consumed a revision, so "later than the commit" is the next clock value.
        const laterSeq = core.drive.snapshot().clock + 1
        core.drive.append(row(laterSeq, "later", "synthetic", { text: "later than the commit" }))
        await core.drive.revert(laterSeq)
        assert.equal(
            (await equality(core)).basis.history.graph.outputs.revisions.call_body_123.revisions
                .length,
            2,
        )
        await core.drive.revert(12)
        assert.equal(
            (await equality(core)).basis.history.graph.outputs.revisions.call_body_123.revisions
                .length,
            1,
        )
        await core.drive.revert(8)
        assert.equal(
            (await equality(core)).basis.history.graph.outputs.revisions.call_body_123,
            undefined,
        )
    }
})

test("C-7 CB-3 legacy carrier, floor and unanchored induced revisions remain independent", { skip: v1PresenterOracleSkip() }, async () => {
    const rows = [
        ...sourceRows(),
        row(3, "legacy_survivor", "assistant", { content: [tool("call_legacy_survivor")] }),
    ].sort((a, b) => a.seq - b.seq)
    const core = await setup(rows)
    await commit(core, [
        {
            id: "legacy",
            kind: "carrier",
            anchor: id("body"),
            text: "Legacy summary\n\n<icm-id>b1</icm-id>",
            meta: { v: 2, kind: "legacy-compress", blockId: 1 },
        },
        { id: "floor", kind: "omit", intervals: [{ lo: 2, hi: 2 }], meta: { v: 2, kind: "floor" } },
        {
            id: "induced",
            kind: "replace",
            field: "tool.output",
            target: { messageID: id("legacy_survivor"), callID: "call_legacy_survivor" },
            value: "[Output removed — information served its purpose]",
            meta: { v: 2, kind: "tool", form: "prune", source: "compress-induced" },
        },
    ])
    const read = await equality(core)
    assert.equal(read.basis.history.graph.records[0].kind, "legacy-compress")
    assert.equal(
        read.basis.history.graph.outputs.revisions.call_legacy_survivor.revisions[0].commit.kind,
        "legacy-unanchored",
    )
    await canonicalModelParity(read)
    const freshCore = await setup(rows),
        state = slot(),
        before = await readPolicyView(freshCore.domain, SESSION, state, config(), logger)
    const finished = { graph: read.basis.history.graph, regions: {}, state: state.ownerState }
    const compiled = compileRecordChange(before.basis, finished, author)
    assert.ok(compiled.records.some((record) => record.kind === "omit"))
    assert.ok(
        compiled.records.every((record) => !("unit" in record)),
        "legacy records never acquire an exact unit link",
    )
    assert.equal(
        (
            await commitFinishedGraph(
                freshCore.domain,
                SESSION,
                state,
                before.basis,
                finished,
                author,
                { revalue: noNormalization },
            )
        ).result.ok,
        true,
    )
    await canonicalModelParity(await equality(freshCore))
})

test("T-COMP-6/7 fresh state-only base and invocation-local basis; explicit refusal retains queue", async () => {
    const core = await setup(sourceRows()),
        state = slot()
    const before = await readPolicyView(core.domain, SESSION, state, config(), logger)
    const changed = { ...state.ownerState, checkpointEpoch: 2 }
    assert.equal(
        (
            await commitIcmV2State(core.domain, SESSION, {
                base: before.basis.revision,
                author: { kind: "operator" },
                state: changed,
            })
        ).ok,
        true,
    )
    const fresh = await readPolicyView(core.domain, SESSION, state, config(), logger)
    assert.ok(fresh.basis.revision > before.basis.revision)
    assert.equal(
        state.ownerState.checkpointEpoch,
        2,
        "fresh CAS must carry the state from that same read",
    )
    const finished = finishedOutput(fresh.basis, state, { kind: "prune" })
    const retained = [{ tool: "prune", marker: "queue fixture" }]
    state.policy!.stagedOps = retained as any
    const oldOwner = state.ownerState
    const refused: RecordCore = {
        ...core.domain,
        commit: async () => ({ ok: false, rejected: [{ code: "stale-base" }] }),
    }
    assert.equal(
        (
            await commitFinishedGraph(refused, SESSION, state, fresh.basis, finished, author, {
                revalue: noNormalization,
            })
        ).result.ok,
        false,
    )
    assert.equal(state.policy!.stagedOps, retained)
    assert.equal(state.ownerState, oldOwner)
    const bridge = recordsToolBridge(core.domain, () => state, config(), logger, {
        ...recordTestPolicy,
        revalue: noNormalization,
    })
    state.queueBasis = before.basis
    const projected = {
        ...state.policy!,
        outputAuthority: finished.graph,
        manage: { ...state.policy!.manage, regionRevisions: {} },
    }
    const outcome = await bridge.commitPolicyGraph({
        sessionID: SESSION,
        basis: fresh.basis,
        projected,
        authorMessageID: id("execute"),
        callID: "call_EXECUTE",
        effects: { totalDelta: 12, preAnchorDelta: 10, postAnchorDelta: 2 } as any,
    })
    assert.ok(outcome)
    assert.equal(typeof outcome.beforeInstall, "function")
    assert.equal(typeof outcome.installed, "function")
    outcome.beforeInstall!()
    const operation = icmApplication(state)
    assert.ok(operation)
    // This boundary consumer adopts real Core readback, not queue/HOLD effects;
    // the public execute tests exercise the retained accounting installer.
    await readPolicyView(core.domain, SESSION, state, config(), logger, undefined, undefined, operation)
    assert.equal(state.policy!.outputAuthority.outputs.revisions.call_body_123.revisions.at(-1)!.representation.kind, "prune")
    assert.equal(state.ownerState.checkpointEpoch, 2)
    assert.equal(state.policy!.stagedOps, retained)
    assert.equal(icmApplication(state), operation)
    outcome.beforeInstall!()
    outcome.installed!()
    assert.equal(icmApplication(state), undefined)
    assert.ok(
        (await core.domain.view(SESSION, { presented: false })).records.some(
            (entry) => entry.kind === "replace",
        ),
    )
    const saved = await core.domain.view(SESSION, { presented: false })
    assert.equal(
        decodeIcmV2State(saved.state!).checkpointEpoch,
        2,
        "a compiler batch must preserve the intervening state-only update",
    )
    await assert.rejects(
        bridge.commitPolicyGraph({
            sessionID: SESSION,
            projected,
            authorMessageID: id("execute"),
            callID: "call_EXECUTE",
            effects: {} as any,
        }),
        CorePreInstallRefusal,
    )
    assert.equal(state.policy!.stagedOps, retained)
    assert.equal((await core.domain.view(SESSION, { presented: false })).commits.length, saved.commits.length)
})

test("C-7 real normalization: correction identifies the applied revision; post-acceptance failures stay accepted", async () => {
    // Scalar fixture billing identifies its arithmetic; actual accounting is qualified separately.
    const price = (total: number) => ({ counter: "fixture-characters", total, pre: total, post: 0 })
    // Core's append-only clock cannot place a raw arrival BETWEEN existing rows, so the interior goal is part of
    // the initial history and the compiler's READ is the stale party: it goes through a domain that does not show
    // that row, which is what a read taken before an interior arrival would have returned. Core's validator then
    // finds a host-protected row (a goal's kickoff and newest) inside the omission that the compiler built
    // without a `keep` for it. That is the real Core normalization this test exists for.
    const lateGoal = () =>
        row(3, "late_goal", "user", { text: "new goal", metadata: { source: "goal", goalID: "g1" } })
    const compilerRead = (core: Awaited<ReturnType<typeof setup>>, hideGoal: boolean): RecordCore => ({
        ...core.domain,
        view: async (session, options) => {
            const view = await core.domain.view(session, options)
            return hideGoal ? { ...view, rows: view.rows.filter((item) => item.id !== id("late_goal")) } : view
        },
        bodies: async (session, ids, options) => {
            const bodies = await core.domain.bodies(session, ids, options)
            return hideGoal ? bodies.filter((item) => item.id !== id("late_goal")) : bodies
        },
    })
    const seedRows = () =>
        [...sourceRows(), row(4, "floor_tail", "synthetic", { text: "floor" }), lateGoal()].sort(
            (a, b) => a.seq - b.seq,
        )
    {
        // Control through the same path: a compiler that DOES see the protected interior row keeps it, so Core
        // has nothing to normalize and no correction follows. This is what the stale read changes.
        const core = await setup(seedRows()),
            state = slot()
        const current = await readPolicyView(compilerRead(core, false), SESSION, state, config(), logger)
        const finished: FinishedGraph = {
            graph: structuredClone(current.basis.policyGraph.graph),
            regions: {},
            state: state.ownerState,
            delta: { counter: "fixture-characters", total: 1, pre: 1, post: 0 },
        }
        finished.graph.legacyCompressedMessageIds = [id("body"), id("floor_tail")]
        const result = await commitFinishedGraph(core.domain, SESSION, state, current.basis, finished, author, {
            revalue: noNormalization,
        })
        assert.equal(result.result.ok, true)
        assert.equal(result.result.ok && (result.result.normalized?.length ?? 0), 0, "a seen protected row is kept, not normalized")
        assert.equal(result.correction, undefined)
    }
    for (const failure of ["none", "read", "revalue", "correction"] as const) {
        const core = await setup(seedRows()),
            state = slot()
        const current = await readPolicyView(compilerRead(core, true), SESSION, state, config(), logger)
        const finished: FinishedGraph = {
            graph: structuredClone(current.basis.policyGraph.graph),
            regions: {},
            state: state.ownerState,
            delta: price(1),
        }
        finished.graph.legacyCompressedMessageIds = [id("body"), id("floor_tail")]
        // The interior goal is Core's protected row, unknown to the compiler's read above.
        let commits = 0
        const domain: RecordCore = {
            ...core.domain,
            commit: async (session, input) => {
                commits++
                if (commits === 2 && failure === "correction") throw new Error("correction failed")
                return core.domain.commit(session, input)
            },
            view: async (session, options) => {
                if (failure === "read") throw new Error("post-acceptance view failed")
                return core.domain.view(session, options)
            },
        }
        const result = await commitFinishedGraph(
            domain,
            SESSION,
            state,
            current.basis,
            finished,
            author,
            {
                revalue: async () => {
                    if (failure === "revalue") throw new Error("post-acceptance counter failed")
                    return {
                        state: { ...state.ownerState, checkpointEpoch: 3 },
                        delta: price(2),
                    }
                },
            },
        )
        assert.equal(result.result.ok, true, failure)
        assert.ok(result.result.ok && result.result.normalized?.length)
        const saved = await core.domain.view(SESSION, { presented: false })
        if (failure === "none") {
            assert.equal(result.correction?.ok, true)
            assert.deepEqual(saved.commits.at(-1)!.delta, {
                correctsRevision: result.result.ok && result.result.revision,
                value: price(2),
            })
        } else {
            assert.ok(result.normalizationError, failure)
            assert.equal(saved.commits.length, 1, "the first batch applied exactly once")
        }
    }
})

test("T-LIFE cold fork reconstructs child staging keys and raw facts with no lifecycle callback", async () => {
    const core = await setup(sourceRows())
    await commit(core, [outputRecord("z".repeat(1000))])
    const childID = "ses_cold_child" as typeof SESSION
    const fork = core.drive.fork({
        sessionID: childID,
        eventID: "evt_cold_m1b",
        through: 8,
        failCallback: true,
    })
    const child = createFake([], { sessionID: childID, snapshot: fork.snapshot }),
        state = slot()
    state.policy!.sessionId = childID
    const read = await readPolicyView(child.domain, childID, state, config(), logger)
    const ids = new Map(fork.event.rows)
    const stage = ids.get(id("stage"))!
    const revision = read.basis.history.graph.outputs.revisions.call_body_123.revisions[0] as any
    assert.equal(revision.authoredKey.messageId, stage)
    assert.equal(revision.authoredKey.partId, `${stage}#2`)
    assert.notEqual(stage, id("stage"))
    assert.equal(revision.authoredKey.callId, "call_STAGE123")
    const index = deriveAppliedCallIndex(read.basis.history.graph, {}, () => true)
    assert.ok(index.has(appliedCallKey(stage, `${stage}#2`, "call_STAGE123")))
    assert.equal(index.has(appliedCallKey(stage, "call_STAGE123", "call_STAGE123")), false)
    const messages = structuredClone(read.rawMessages)
    const totals = applyAppliedCallPlaceholders(messages, index, new Set(), {
        counter: {
            id: "fixture",
            count: (text: string) => text.length,
            countBatch: (texts: readonly string[]) => texts.join("").length,
        } as any,
        scope: childID,
    })
    assert.equal(totals.calls, 1)
    assert.equal(totals.fields, 1)
    assert.equal(
        (
            messages
                .find((message) => message.info.id === stage)!
                .parts.find((part) => part.type === "tool") as any
        ).state.input.targets[0].distillation,
        "[this text is a placeholder stub; the distillation was applied to this target]",
    )
    assert.equal(
        (await core.domain.bodies(SESSION, undefined, { presented: false })).find(
            (row) => row.id === id("stage"),
        )!.id,
        id("stage"),
        "parent is untouched",
    )
})

test("T-COMP-14 frozen assistant text uses absolute content ordinal, not text ordinal", async () => {
    const core = await setup(sourceRows())
    await commit(core, [
        {
            id: "text",
            kind: "replace",
            field: "text",
            target: { messageID: id("stage"), ordinal: 0 },
            value: "changed text",
            meta: { v: 2, kind: "applied-call" },
        },
    ])
    const view = await equality(core)
    assert.equal(
        view.messages
            .find((message) => message.info.id === id("stage"))!
            .parts.find((part) => part.type === "text")?.text,
        "changed text",
    )
    const raw = view.rawMessages.find((message) => message.info.id === id("stage"))!
    assert.equal(raw.parts[1].type, "text")
    assert.equal((raw.parts[1] as any).text, "lead")
})

test("T-COMP-1/2 every supported v1 form compiles and round-trips through Core, rejections equal A1", { skip: v1OracleSkip() }, async () => {
    const oracle = await import(
        pathToFileURL(
            v1PhaseOracle().replaceAll("\\", "/").replace(/\/?$/, "/lib/") + "messages/active-representation.ts",
        ).href
    )
    for (const name of ["read", "question", "edit", "write"])
        for (const status of ["completed", "error"])
            for (const operation of ["prune", "extract-distill"] as const) {
                const rows = sourceRows()
                rows[1] = row(2, "body", "assistant", {
                    content: [
                        { type: "text", text: "unaffected sibling" },
                        tool(
                            "call_body_123",
                            name,
                            {
                                path: "secret/path",
                                questions: ["question"],
                                flag: true,
                                count: 7,
                                object: { keep: true },
                                string: "input",
                            },
                            status,
                        ),
                    ],
                })
                const core = await setup(rows),
                    state = slot(),
                    cfg = config()
                const current = await readPolicyView(core.domain, SESSION, state, cfg, logger)
                const active = current.active.get("call_body_123")!
                const allowed = oracle.classifyOperation(active, operation)
                const local = (
                    await import("../lib/messages/active-representation")
                ).classifyOperation(active, operation)
                assert.deepEqual(local, allowed, `${name}/${status}/${operation}`)
                if (allowed.kind !== "supported") continue
                const finished = finishedOutput(
                    current.basis,
                    state,
                    operation === "prune"
                        ? { kind: "prune" }
                        : { kind: "extract-distill", text: "product" },
                    operation,
                )
                const compiled = compileRecordChange(current.basis, finished, author)
                const expectedKind =
                    name === "edit" || name === "write"
                        ? "dropItem"
                        : status === "error" || name === "question"
                          ? "tool.input"
                          : "tool.output"
                assert.equal(
                    compiled.records[0].kind === "replace"
                        ? compiled.records[0].field
                        : compiled.records[0].kind,
                    expectedKind,
                )
                const result = await commitFinishedGraph(
                    core.domain,
                    SESSION,
                    state,
                    current.basis,
                    finished,
                    author,
                    { revalue: noNormalization },
                )
                assert.equal(
                    result.result.ok,
                    true,
                    `${name}/${status}/${operation}: ${JSON.stringify(result.result)}`,
                )
                const round = await equality(core, state, cfg)
                assert.equal(
                    round.messages
                        .find((message) => message.info.id === id("body"))!
                        .parts.some(
                            (part) => part.type === "text" && part.text === "unaffected sibling",
                        ),
                    true,
                )
                const reconstructed =
                    round.basis.history.graph.outputs.revisions.call_body_123.revisions.at(-1)!
                assert.deepEqual(
                    reconstructed.representation,
                    finished.graph.outputs.revisions.call_body_123.revisions.at(-1)!.representation,
                )
                const saved = await core.domain.view(SESSION, { presented: false })
                assert.deepEqual(saved.state, encodeIcmV2State(finished.state))
                assert.deepEqual(saved.commits.at(-1)!.delta, finished.delta)
                assert.equal(
                    JSON.stringify(compiled.records.map((record) => record.meta)).includes(
                        "secret/path",
                    ),
                    false,
                    "metadata cannot duplicate inputs",
                )
            }
})

for (const labels of [false, true])
    test(`T-COMP-2 dropItem ${labels ? "keeps a label-only" : "drops an empty"} row, not its neighbor`, async () => {
        const rows = sourceRows()
        rows[1] = row(2, "body", "assistant", { content: [tool("call_body_123", "edit")] })
        const core = await setup(rows, labels),
            state = slot(),
            current = await readPolicyView(core.domain, SESSION, state, config(), logger)
        const finished = finishedOutput(current.basis, state, { kind: "prune" })
        assert.equal(
            (
                await commitFinishedGraph(
                    core.domain,
                    SESSION,
                    state,
                    current.basis,
                    finished,
                    author,
                    { revalue: noNormalization },
                )
            ).result.ok,
            true,
        )
        const round = await equality(core, state)
        assert.equal(
            round.messages.some((message) => message.info.id === id("body")),
            labels,
        )
        assert.equal(
            round.messages.some((message) => message.info.id === id("stage")),
            true,
        )
        assert.deepEqual(
            round.basis.view.rows.map((row) => [row.id, row.ordinal]),
            current.basis.view.rows.map((row) => [row.id, row.ordinal]),
            "dropItem never shifts the row's or its neighbors' ordinals",
        )
    })

test(
    "T-PV-1 tool output with file attachment preserves v1's complete presentation",
    { skip: v1OracleSkip() },
    async () => {
        const image =
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMuoAAAAASUVORK5CYII="
        const rows = sourceRows(),
            content = tool("call_body_123")
        ;((content.state as any).content as any[]).push({
            type: "file",
            uri: image,
            mime: "image/png",
        })
        rows[1] = row(2, "body", "assistant", { content: [content] })
        const core = await setup(rows),
            state = slot(),
            before = await readPolicyView(core.domain, SESSION, state, config(), logger)
        const finished = finishedOutput(
            before.basis,
            state,
            { kind: "extract-distill", text: "reduced" },
            "extract-distill",
        )
        const oracle = await import(
            pathToFileURL(
                v1PhaseOracle().replaceAll("\\", "/").replace(/\/?$/, "/lib/") + "messages/active-representation.ts",
            ).href
        )
        const raw = oracle.buildRawMessageIndex(before.rawMessages)
        const expected = oracle.materializeActiveOutput({
            identity: oracle.resolveTargetIdentity(raw, "call_body_123"),
            journal: finished.graph.outputs.revisions.call_body_123.revisions,
            snapshot: {
                raw,
                compressionView: {
                    omittedMessageIds: new Set(),
                    compressedParentCallIds: new Set(),
                    activeBlocks: new Map(),
                },
                withholdingView: { withheldCallIds: new Set(), storageOnlyCallIds: new Set() },
                nativeCompactionView: { compactedCallIds: new Set() },
            },
            fingerprintOrderedPartIds: () => "unused",
        })
        assert.equal(expected.kind, "journal-body")
        assert.equal(expected.canonicalPart.state.output, "reduced")
        assert.equal(
            expected.canonicalPart.state.attachments[0].url,
            image,
            "canonical A1 retains data-URI attachment",
        )
        const result = await commitFinishedGraph(
            core.domain,
            SESSION,
            state,
            before.basis,
            finished,
            author,
            { revalue: noNormalization },
        )
        assert.equal(result.result.ok, true)
        await equality(core, state)
    },
)

function addExact(
    basis: Awaited<ReturnType<typeof readPolicyView>>["basis"],
    state: RecordsSession,
    block = 1,
    target = id("body"),
): FinishedGraph {
    const graph = structuredClone(basis.policyGraph.graph)
    const authoredKey = authoredAt(basis.mapped, 5, "call_STAGE123")
    const toolIDs = basis.mapped.messages
        .find((message) => message.info.id === target)!
        .parts.flatMap((part) => (part.type === "tool" ? [part.callID] : []))
    const record: any = {
        kind: "exact-compress",
        createdBlockId: block,
        authoredKey,
        selectedSourceMessageIds: [target],
        removableMessageIds: [target],
        retainedMessageIds: [],
        omittedMessageIds: [target],
        marginallyNewlyOmittedMessageIds: [target],
        outputEffects: toolIDs.map((callId) => ({
            callId,
            parentMessageId: target,
            disposition: "subsumed-by-parent-removal",
        })),
        anchorMessageId: target,
        storedSummary: `summary ${block}\n<icm-id>b${block}</icm-id>`,
        consumedBlocks: [],
        preserveEvidence: [],
        commit: {
            kind: "tool-call",
            messageId: id("execute"),
            partId: `${id("execute")}#0`,
            callId: "call_EXECUTE",
        },
        originProof: { kind: "bound-candidate", originBoundFingerprint: "sealed-fixture" },
        forkLineage: [],
        recordIntegrityFingerprint: "",
    }
    record.recordIntegrityFingerprint = computeCandidateRecordIntegrity(record)
    graph.records.push(record)
    graph.nextCompressBlockId = block + 1
    return { graph, regions: {}, state: { ...state.ownerState, blockLabelHighWater: block } }
}

test(
    "T-COMP-3/4 exact units, masked consumed evidence, prune bN and revert restore",
    {},
    async () => {
        const core = await setup(sourceRows()),
            state = slot(),
            first = await readPolicyView(core.domain, SESSION, state, config(), logger)
        const finished = addExact(first.basis, state)
        const written = await commitFinishedGraph(
            core.domain,
            SESSION,
            state,
            first.basis,
            finished,
            author,
            { revalue: noNormalization },
        )
        assert.equal(written.result.ok, true)
        assert.equal(written.compiled.units.length, 1)
        const second = await equality(core, state)
        assert.ok(second.snapshot.view.activeBlocks.has(1))
        assert.ok(second.snapshot.view.omittedMessageIds.has(id("body")))
        core.drive.append(
            row(15, "stage2", "assistant", {
                content: [tool("call_STAGE2", "compress", { content: { summary: "text" } })],
            }),
        )
        core.drive.append(
            row(18, "execute2", "assistant", {
                content: [tool("call_EXEC2", "execute-management")],
            }),
        )
        const fresh = await readPolicyView(core.domain, SESSION, state, config(), logger)
        const after = structuredClone(fresh.basis.policyGraph.graph)
        const previous: any = after.records[0]
        const replacement: any = {
            ...previous,
            createdBlockId: 2,
            selectedSourceMessageIds: [],
            removableMessageIds: [],
            marginallyNewlyOmittedMessageIds: [],
            outputEffects: [],
            storedSummary: "replacement\n<icm-id>b2</icm-id>",
            authoredKey: authoredAt(fresh.basis.mapped, 15, "call_STAGE2"),
            commit: {
                kind: "tool-call",
                messageId: id("execute2"),
                partId: `${id("execute2")}#0`,
                callId: "call_EXEC2",
            },
            consumedBlocks: [
                {
                    blockId: 1,
                    producerKind: "exact-compress",
                    anchorMessageId: id("body"),
                    storedSummaryFingerprint: computeStoredSummaryFingerprint(
                        previous.storedSummary,
                    ),
                },
            ],
        }
        replacement.storedSummary += "<icm-id>b2</icm-id>"
        replacement.recordIntegrityFingerprint = computeCandidateRecordIntegrity(replacement)
        after.records.push(replacement)
        after.nextCompressBlockId = 3
        const next = await commitFinishedGraph(
            core.domain,
            SESSION,
            state,
            fresh.basis,
            { graph: after, regions: {}, state: { ...state.ownerState, blockLabelHighWater: 2 } },
            { kind: "tool-call", messageID: id("execute2"), callID: "call_EXEC2" },
            { revalue: noNormalization },
        )
        assert.equal(next.result.ok, true, JSON.stringify(next.result))
        const cold = createFake([], { sessionID: SESSION, snapshot: core.drive.snapshot() })
        const rebuilt = await equality(cold, slot())
        assert.equal(rebuilt.basis.history.graph.records.length, 2)
        assert.equal(
            (rebuilt.basis.history.graph.records[1] as any).consumedBlocks[0]
                .storedSummaryFingerprint,
            computeStoredSummaryFingerprint(previous.storedSummary),
        )
        assert.equal(rebuilt.snapshot.view.activeBlocks.has(1), false)
        assert.equal(rebuilt.snapshot.view.activeBlocks.has(2), true)
        core.drive.append(
            row(25, "stage3", "assistant", {
                content: [tool("call_STAGE3", "prune", { ids: ["b2"] })],
            }),
        )
        core.drive.append(
            row(28, "execute3", "assistant", {
                content: [tool("call_EXEC3", "execute-management")],
            }),
        )
        const pruneBasis = await readPolicyView(core.domain, SESSION, state, config(), logger)
        const pruned = structuredClone(pruneBasis.basis.policyGraph.graph)
        const removal: any = {
            kind: "block-removal",
            createdBlockId: 3,
            authoredKey: authoredAt(pruneBasis.basis.mapped, 25, "call_STAGE3"),
            consumedBlocks: [
                {
                    blockId: 2,
                    producerKind: "exact-compress",
                    anchorMessageId: id("body"),
                    storedSummaryFingerprint: computeStoredSummaryFingerprint(
                        replacement.storedSummary,
                    ),
                },
            ],
            commit: {
                kind: "tool-call",
                messageId: id("execute3"),
                partId: `${id("execute3")}#0`,
                callId: "call_EXEC3",
            },
            originProof: { kind: "bound-candidate", originBoundFingerprint: "sealed-removal" },
            forkLineage: [],
            recordIntegrityFingerprint: "",
        }
        removal.recordIntegrityFingerprint = recomputeRecordIntegrity(removal)
        pruned.records.push(removal)
        pruned.nextCompressBlockId = 4
        assert.equal(
            (
                await commitFinishedGraph(
                    core.domain,
                    SESSION,
                    state,
                    pruneBasis.basis,
                    {
                        graph: pruned,
                        regions: {},
                        state: { ...state.ownerState, blockLabelHighWater: 3 },
                    },
                    { kind: "tool-call", messageID: id("execute3"), callID: "call_EXEC3" },
                    { revalue: noNormalization },
                )
            ).result.ok,
            true,
        )
        assert.equal((await equality(core, state)).snapshot.view.activeBlocks.size, 0)
        assert.ok((await equality(core, state)).snapshot.view.omittedMessageIds.has(id("body")))
        await core.drive.revert(28)
        assert.ok((await equality(core, state)).snapshot.view.activeBlocks.has(2))
        await core.drive.revert(18)
        assert.ok((await equality(core, state)).snapshot.view.activeBlocks.has(1))
        await core.drive.revert(8)
        assert.equal((await equality(core, state)).snapshot.view.activeBlocks.size, 0)
        assert.equal((await equality(core, state)).snapshot.view.omittedMessageIds.size, 0)
    },
)

test("C-6 withholding decodes ordinary, synthetic-shell and native-region targets in cold forks", async () => {
    const shellID = "sh_withholding_fixture"
    const shellHead = `The following shell command was executed by the user:\n<shell id="${shellID}" state="completed" command="echo hi">\n`
    const shellTail = "\n</shell>"
    const rows = [
        sourceRows()[0],
        sourceRows()[1],
        { ...nativeLaunch(), seq: 3 },
        nativeCallback(),
        row(6, "hold_shell", "shell", {
            shellID,
            command: "echo hi",
            status: "exited",
            exit: 0,
            metadata: { background: true },
            time: { created: 6, completed: 7 },
            output: { output: "shell raw", cursor: 9, size: 9, truncated: false },
        }),
        row(7, "hold_result", "synthetic", {
            text: shellHead + "shell raw" + shellTail,
            metadata: { source: "shell", shellID, state: "completed" },
        }),
        { ...sourceRows()[2], seq: 10 },
        { ...sourceRows()[3], seq: 12 },
    ]
    const core = await setup(rows)
    const before = await readPolicyView(core.domain, SESSION, slot(), config(), logger)
    const shellCall = before.basis.mapped.shells.get(id("hold_result"))!.callID
    await commit(core, [
        {
            id: "withhold-tool",
            kind: "replace",
            field: "tool.output",
            target: { messageID: id("body"), callID: "call_body_123" },
            value: "tool notice",
            recoverable: true,
            meta: { v: 2, kind: "withholding", tier: "rerun-safe", withheldTokens: 1 },
        },
        {
            id: "withhold-shell",
            kind: "replace",
            field: "text",
            target: { messageID: id("hold_result") },
            value: shellHead + "shell notice" + shellTail,
            recoverable: true,
            meta: {
                v: 2,
                kind: "withholding",
                origin: "shell-result",
                tier: "caution",
                withheldTokens: 1,
            },
        },
        {
            id: "withhold-region",
            kind: "replace",
            field: "text",
            target: { messageID: id("callback") },
            value: nativeEnvelope("region notice"),
            recoverable: true,
            meta: {
                v: 2,
                kind: "withholding",
                region: { seq: 4, tag: "task_result" },
                withheldTokens: 1,
            },
        },
    ])
    const withheldSnapshot = core.drive.snapshot()
    for (const child of [false, true]) {
        const source = createFake([], { sessionID: SESSION, snapshot: withheldSnapshot })
        const childID = "ses_withheld_child" as typeof SESSION
        const fork = child
            ? source.drive.fork({
                  sessionID: childID,
                  eventID: "evt_withheld",
                  through: 12,
                  failCallback: true,
              })
            : undefined
        const target = fork
            ? createFake([], { sessionID: childID, snapshot: fork.snapshot })
            : source
        const state = slot(),
            sessionID = fork ? childID : SESSION
        state.policy!.sessionId = sessionID
        const read = await readPolicyView(target.domain, sessionID, state, config(), logger)
        assert.deepEqual(
            [...state.policy!.overflowWithheldCallIds].sort(),
            ["call_body_123", shellCall].sort(),
        )
        const callbackID = fork ? new Map(fork.event.rows).get(id("callback"))! : id("callback")
        const regionKey = asyncRegionKey({
            kind: "async-task-return-region",
            parentMessageId: callbackID,
            partId: `${callbackID}#0`,
            region: "task_result",
        })
        assert.deepEqual([...state.policy!.overflowWithheldRegionKeys], [regionKey])
        assert.equal([...state.policy!.manageableIdMap.values()].includes(shellCall), false)
        assert.equal([...state.policy!.manageableIdMap.values()].includes("call_body_123"), false)
        assert.equal(
            [...state.policy!.manageableIdMap.keys()].some((key) => key.endsWith("task_result")),
            false,
        )
        assert.equal(
            read.rawMessages
                .flatMap((message) => message.parts)
                .some((part) => part.type === "text" && part.text.includes("native body")),
            true,
        )
        const view = await target.domain.view(sessionID, { presented: false })
        assert.equal(
            (
                await target.domain.commit(sessionID, {
                    base: view.revision,
                    author: { kind: "operator" },
                    records: [],
                    retire: ["withhold-tool", "withhold-shell", "withhold-region"],
                })
            ).ok,
            true,
        )
        await readPolicyView(target.domain, sessionID, state, config(), logger)
        assert.equal(state.policy!.overflowWithheldCallIds.size, 0)
        assert.equal(state.policy!.overflowWithheldRegionKeys.size, 0)
    }
})
