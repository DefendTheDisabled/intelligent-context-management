// Owner: Partner-GPT ses_e6e34f7a8ffeOEXm47JkuIUb3u; purpose: M1b compiler QA.
import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow, fixtureRows } from "../.c0/packages/core/test/acf/context/suite"
import type {
    StoredRow as CoreRow,
    RejectionCode,
} from "../.c0/packages/plugin/src/promise/acf-context"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createSessionState } from "../lib/state/state"
import { defaultConfig } from "../lib/config"
import { encodeIcmV2State } from "../lib/host/v2/state"
import { readPolicyView, type PolicyBasis, type RecordsSession } from "../lib/host/v2/policy-view"
import { mapRows, type StoredRow } from "../lib/host/v2/evidence"
import {
    compileRecordChange,
    commitFinishedGraph,
    type FinishedGraph,
} from "../lib/host/v2/records/compile"
import { authoredAt } from "../lib/host/v2/records/read"
import { readRecordGraph } from "./host-v2-record-oracle"
import { recordsToolBridge } from "../lib/host/v2/records/tool-bridge"
import { recordTestPolicy } from "./host-v2-record-test-policy"
import { CorePreInstallRefusal } from "../lib/host/v2/records/errors"
import type {
    CoreAuthor,
    CoreCommit,
    CoreRecord,
    CoreResult,
    RecordCore,
} from "../lib/host/v2/records/types"
import { createCompressTool } from "../lib/tools/compress"
import { createDistillTool } from "../lib/tools/distill"
import { createExecuteTool } from "../lib/tools/execute"
import type { ManageToolContext } from "../lib/tools/types"
import {
    establishExactAcceptedReading,
    establishExactOwningCurrency,
} from "./ordinary-epoch-fixture"
import {
    appliedCallKey,
    applyAppliedCallPlaceholders,
    deriveAppliedCallIndex,
} from "../lib/messages/active-representation"
import { asyncRegionKey } from "../lib/messages/async-task-return"
import {
    computeCandidateRecordIntegrity,
    computeStoredSummaryFingerprint,
} from "../lib/state/fingerprints"
import { recomputeRecordIntegrity } from "../lib/state/migration"
import { mintCallIdFragment } from "../lib/ref-grammar"
import { holdFakeFloorWindow } from "./host-v2-floor-window-fixture"

// These are in-memory Core-fake tests. The manual preparation commit below is NOT M2 integration.
// No helpers import another node:test entry point or depend on a scratch asset.
type Fake = ReturnType<typeof createFake>
const mid = (name: string) => `msg_${name}` as CoreRow["message"]["id"]
const logger: any = { info() {}, debug() {}, error() {}, warn() {}, forSession: () => logger }
const usage = { tokens: { input: 10000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }
const author = { kind: "tool-call", messageID: mid("execute"), callID: "call_EXECUTE" } as const
const nope = async (): Promise<never> => {
    throw new Error("Unexpected SDK, model, notification, or normalization call")
}
function config() {
    const cfg = structuredClone(defaultConfig)
    cfg.manageNotification = "off"
    cfg.contextAwareness.stepProtection = 0
    cfg.stepProtection.enabled = false
    cfg.compactionAuto = false
    return cfg
}
function slot() {
    const value = createIcmV2SessionState() as RecordsSession
    value.policy = createSessionState()
    value.policy.sessionId = SESSION
    value.policy.agentName = "build"
    value.policy.contextAwareness.managementPhaseActive = true
    return value
}
const row = (seq: number, name: string, type: string, extra: object = {}): CoreRow => ({
    seq,
    message: decodeRow({
        id: mid(name),
        type,
        time: { created: seq, ...(type === "assistant" ? { completed: seq + 1 } : {}) },
        ...(type === "assistant"
            ? { agent: "build", model: { providerID: "test", id: "model" }, content: [] }
            : {}),
        ...extra,
    }),
})
const tool = (id: string, name = "read", input: object = {}, output = "body ".repeat(600)) => ({
    type: "tool",
    id,
    name,
    state: { status: "completed", input, content: [{ type: "text", text: output }] },
    time: { created: 2, completed: 3 },
})
async function setup(rows: CoreRow[]) {
    const core = createFake(rows, { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true, labels: null })
    await core.drive.enroll(facts())
    return core
}
function at(messageID: string, callID: string): any {
    return {
        sessionID: SESSION,
        messageID,
        callID,
        agent: "build",
        directory: "",
        worktree: "",
        abort: new AbortController().signal,
        metadata() {},
        ask: nope,
    }
}
const summary = "Consolidated findings, rationale, and open questions. ".repeat(8)
const compressArgs = (startId = "msg0001", endId = "msg0002", preserve: string[] = []) => ({
    topic: "consolidate",
    content: { startId, endId, summary },
    preserve,
})
function ordinaryRows(sameRow = false) {
    const args = compressArgs()
    const prefix = [
        row(1, "goal", "user", { text: "Goal", metadata: { source: "goal", goalID: "g1" } }),
        row(2, "body", "assistant", { content: [tool("call_body123", "read", { path: "a" })] }),
        row(3, "findings", "assistant", {
            content: [{ type: "text", text: "Findings. ".repeat(300) }],
        }),
        row(4, "instruction", "user", { text: "Please consolidate the findings." }),
    ]
    const stage = tool("call_STAGE123", "compress", args)
    const execute = tool("call_EXECUTE", "execute-management")
    return sameRow
        ? [
              ...prefix,
              row(8, "execute", "assistant", {
                  content: [
                      { type: "reasoning", text: "plan" },
                      { type: "text", text: "lead" },
                      stage,
                      execute,
                  ],
                  ...usage,
              }),
          ]
        : [
              ...prefix,
              row(5, "stage", "assistant", { content: [stage] }),
              row(8, "execute", "assistant", { content: [execute], ...usage }),
          ]
}

/** Real staging/execution handlers; commit interception is explicit test instrumentation. */
async function handlers(rows: CoreRow[], stages: string[], executeID = mid("execute")) {
    const core = await setup(rows)
    const session = slot()
    const state = session.policy!
    const cfg = config()
    state.contextAwareness.lastTokenCount = 10000
    state.contextAwareness.usableCapacity = 20000
    state.modelContextLimit = state.modelInputLimit = 20000
    const identity = { providerId: "test", modelId: "model", apiModelId: "test-api" }
    await establishExactOwningCurrency(state, [...stages, executeID], identity)
    const first = await readPolicyView(core.domain, SESSION, session, cfg, logger)
    establishExactAcceptedReading(
        state,
        first.rawMessages.find((message) => message.info.id === executeID)!,
        identity,
    )
    const calls: { input: CoreCommit; result: CoreResult }[] = []
    const control: {
        commit?: (input: CoreCommit) => Promise<CoreResult>
        before?: { graph: unknown; owner: unknown; queue: unknown; saved: unknown }
        projected?: FinishedGraph["graph"]
    } = {}
    const domain: RecordCore = {
        ...core.domain,
        async commit(sid, input) {
            control.before = {
                graph: structuredClone(state.outputAuthority),
                owner: structuredClone(session.ownerState),
                queue: structuredClone(state.stagedOps),
                saved: await core.domain.view(SESSION, { presented: false, bodies: true }),
            }
            const result = control.commit
                ? await control.commit(input)
                : await core.domain.commit(sid, input)
            calls.push({ input, result })
            return result
        },
    }
    const bridge = recordsToolBridge(domain, () => session, cfg, logger, {
        ...recordTestPolicy,
        revalue: nope,
    })
    const ctx: ManageToolContext = {
        client: { session: { messages: nope, prompt: nope }, tui: { showToast: nope } } as any,
        getState: () => state,
        logger,
        config: cfg,
        workingDirectory: "",
        readPolicyView: bridge.readPolicyView,
        async commitPolicyGraph(input) {
            control.projected = structuredClone(input.projected.outputAuthority)
            await bridge.commitPolicyGraph(input)
        },
    }
    return { core, session, state, cfg, ctx, calls, control }
}

/** Ignore mapper-only bookkeeping, not content or tool state. */
function canonical(messages: ReturnType<typeof mapRows>["messages"], basis?: PolicyBasis) {
    return messages.map((message) => ({
        id: message.info.id.startsWith("msg_icm_summary_")
            ? `ctx_${[...(basis?.history.carriers ?? [])].find(([block]) => message.parts.some((p) => p.type === "text" && p.text.includes(`b${block}</icm-id>`)))?.[1]}`
            : message.info.id,
        role: message.info.role,
        parts: message.parts
            .filter((p) => !["step-start", "step-finish", "compaction"].includes(p.type))
            .map((p: any) =>
                p.type === "tool"
                    ? {
                          type: p.type,
                          callID: p.callID,
                          tool: p.tool,
                          state: { ...p.state, time: undefined },
                      }
                    : { type: p.type, text: p.text },
            ),
    }))
}
async function cold(core: Fake) {
    const restarted = createFake([], { sessionID: SESSION, snapshot: core.drive.snapshot() })
    const read = await readPolicyView(restarted.domain, SESSION, slot(), config(), logger).catch(
        (error) => assert.fail(String(error)),
    )
    const view = await restarted.domain.view(SESSION, { presented: true, boundary: "latest" })
    const bodies = await restarted.domain.bodies(SESSION, undefined, {
        presented: true,
        boundary: "latest",
    })
    assert.deepEqual(
        canonical(read.messages, read.basis),
        canonical(mapRows(SESSION, bodies as unknown as StoredRow[], view.rows).messages),
        "cold policy presentation equals actual Core presentation",
    )
    return read
}
async function accepted(core: Fake, records: CoreRecord[], by: CoreAuthor = author, other = {}) {
    const view = await core.domain.view(SESSION, { presented: false })
    const result = await core.domain.commit(SESSION, {
        base: view.revision,
        author: by,
        records,
        ...other,
    })
    assert.equal(result.ok, true, JSON.stringify(result))
    return result
}
function rejected(result: CoreResult, code: string) {
    assert.equal(result.ok, false, JSON.stringify(result))
    if (!result.ok) assert.deepEqual([...new Set(result.rejected.map((r) => r.code))], [code])
}

test("T-COMP-12 real same-row stage/execute, cold key, manual preparation placeholder and after-author control", async () => {
    const h = await handlers(ordinaryRows(true), [mid("execute")])
    const original = h.core.drive.snapshot()
    await createCompressTool(h.ctx).execute(compressArgs(), at(mid("execute"), "call_STAGE123"))
    assert.equal(h.calls.length, 0, "staging is not a Core write")
    assert.equal(h.state.stagedOps.length, 1)
    assert.ok(h.session.queueBasis, "successful staging retains its basis")
    await createExecuteTool(h.ctx).execute({}, at(mid("execute"), "call_EXECUTE"))
    assert.equal(h.state.stagedOps.length, 0)
    assert.equal(h.calls.length, 1)
    assert.equal(h.calls[0].result.ok, true)
    assert.equal(
        h.calls[0].input.records.some(
            (r) =>
                r.kind === "replace" &&
                r.field === "tool.input" &&
                r.target.messageID === mid("execute"),
        ),
        false,
        "execute must not target a same-row staging input",
    )
    const read = await cold(h.core)
    const record: any = read.basis.history.graph.records[0]
    assert.equal(record.authoredKey.partId, `${mid("execute")}#2`)
    assert.equal(record.authoredKey.callId, "call_STAGE123")
    assert.equal(record.authoredKey.partIndex, 3, "mapped step-start is not a raw content index")
    const index = deriveAppliedCallIndex(read.basis.history.graph, {}, () => true)
    assert.ok(index.has(appliedCallKey(mid("execute"), `${mid("execute")}#2`, "call_STAGE123")))
    assert.equal(index.has(appliedCallKey(mid("execute"), "call_STAGE123", "call_STAGE123")), false)
    const messages = structuredClone(read.rawMessages)
    const counts = applyAppliedCallPlaceholders(messages, index, new Set(), {
        counter: { kind: "c7-character-test", count: (text: string) => text.length } as any,
        scope: "c7-same-row",
    })
    assert.equal(counts.calls, 1)
    const staged: any = messages
        .find((m) => m.info.id === mid("execute"))!
        .parts.find((p) => p.type === "tool" && p.callID === "call_STAGE123")
    const placeholder: CoreRecord = {
        id: "manual-next-preparation",
        kind: "replace",
        field: "tool.input",
        target: { messageID: mid("execute"), callID: "call_STAGE123" },
        value: staged.state.input,
        meta: { v: 2, kind: "applied-call", counter: "c7-character-test", basis: "token" },
    }
    const control = createFake([], { sessionID: SESSION, snapshot: original })
    const badBatch = await control.domain.commit(SESSION, {
        ...h.calls[0].input,
        records: [...h.calls[0].input.records, placeholder],
    })
    rejected(badBatch, "after-author")
    assert.deepEqual(control.drive.snapshot(), original, "Core rejected the entire execute batch")
    // A manually bound, settled next-preparation author, not an implementation of preRender.
    h.core.drive.bound(mid("execute"))
    await accepted(h.core, [placeholder], { kind: "preparation" })
    h.core.drive.bound(undefined)
    const next = await cold(h.core)
    const nextCall: any = next.messages
        .find((m) => m.info.id === mid("execute"))!
        .parts.find((p) => p.type === "tool" && p.callID === "call_STAGE123")
    // CP-ctx-088 C1: Core accepted, persisted and presents the whole value: the stored keys in order, the
    // `content` object without its summary, and `applied_as` naming the real block, last (code review S1).
    const expected = JSON.stringify({ topic: "consolidate", content: { startId: "msg0001", endId: "msg0002" }, preserve: [], applied_as: "b1" })
    assert.equal(JSON.stringify(placeholder.value), expected, "the persisted record value")
    const persisted: any = (await h.core.domain.view(SESSION, { presented: false, bodies: true })).records
        .find((entry: any) => entry.id === "manual-next-preparation")
    assert.equal(JSON.stringify(persisted?.record?.value), expected, "the value Core stored")
    assert.equal(JSON.stringify(nextCall.state.input), expected, "the presented input")
    const rawCall: any = next.rawMessages
        .find((m) => m.info.id === mid("execute"))!
        .parts.find((p) => p.type === "tool" && p.callID === "call_STAGE123")
    assert.equal(rawCall.state.input.content.summary, summary, "raw authored text is unchanged")
})

/** Minimal validated finished exact result; deliberately no queue/floor/lifecycle reimplementation. */
function exact(basis: PolicyBasis, session: RecordsSession, target: string): FinishedGraph {
    const graph = structuredClone(basis.policyGraph.graph)
    const selected = basis.mapped.messages.find((message) => message.info.id === target)!
    const record: any = {
        kind: "exact-compress",
        createdBlockId: 1,
        authoredKey: authoredAt(basis.mapped, 5, "call_STAGE123"),
        selectedSourceMessageIds: [target],
        removableMessageIds: [target],
        retainedMessageIds: [],
        omittedMessageIds: [target],
        marginallyNewlyOmittedMessageIds: [target],
        outputEffects: selected.parts.flatMap((p) =>
            p.type === "tool"
                ? [
                      {
                          callId: p.callID,
                          parentMessageId: target,
                          disposition: "subsumed-by-parent-removal",
                      },
                  ]
                : [],
        ),
        anchorMessageId: target,
        storedSummary: "summary 1\n<icm-id>b1</icm-id>",
        consumedBlocks: [],
        preserveEvidence: [],
        commit: {
            kind: "tool-call",
            messageId: mid("execute"),
            partId: `${mid("execute")}#0`,
            callId: "call_EXECUTE",
        },
        originProof: { kind: "bound-candidate", originBoundFingerprint: "c7-boundary-fixture" },
        forkLineage: [],
        recordIntegrityFingerprint: "",
    }
    record.recordIntegrityFingerprint = computeCandidateRecordIntegrity(record)
    graph.records.push(record)
    graph.nextCompressBlockId = 2
    return { graph, regions: {}, state: { ...session.ownerState, blockLabelHighWater: 1 } }
}

test("T-COMP-13 compiler execute bounds are strict; preparation/operator bounds include their settled row", async () => {
    const rows = [
        ...ordinaryRows(),
        row(7, "bound", "synthetic", { text: "settled tail" }),
        row(9, "inflight", "assistant", { time: { created: 9 }, content: [] }),
    ]
    const core = await setup(rows)
    const session = slot()
    const { basis } = await readPolicyView(core.domain, SESSION, session, config(), logger)
    const good = compileRecordChange(basis, exact(basis, session, mid("bound")), author)
    assert.deepEqual(good.records.find((r) => r.kind === "omit")?.intervals, [{ lo: 7, hi: 7 }])
    await accepted(
        createFake([], { sessionID: SESSION, snapshot: core.drive.snapshot() }),
        [...good.records],
        author,
        { supersede: good.supersede },
    )
    assert.throws(
        () => compileRecordChange(basis, exact(basis, session, mid("execute")), author),
        /omit reaches its author/,
    )
    for (const kind of ["preparation", "operator"] as const) {
        const compiled = compileRecordChange(basis, exact(basis, session, mid("execute")), { kind })
        assert.deepEqual(compiled.records.find((r) => r.kind === "omit")?.intervals, [
            { lo: 8, hi: 8 },
        ])
        assert.throws(
            () => compileRecordChange(basis, exact(basis, session, mid("inflight")), { kind }),
            /omit reaches its author/,
        )
        const bounded = createFake([], { sessionID: SESSION, snapshot: core.drive.snapshot() })
        bounded.drive.bound(mid("execute"))
        await accepted(bounded, [...compiled.records], { kind }, { supersede: compiled.supersede })
        bounded.drive.bound(undefined)
    }
})

test("T-COMP-13 newest ordinary row veto is distinct from the inclusive preparation bound", async () => {
    const core = await setup(ordinaryRows())
    const session = slot()
    const { basis } = await readPolicyView(core.domain, SESSION, session, config(), logger)
    assert.throws(
        () =>
            compileRecordChange(basis, exact(basis, session, mid("execute")), {
                kind: "preparation",
            }),
        /ordinary omit reaches newest row/,
    )
})

test("T-COMP-13 Core's operator-own-row, operator-after-row and tool-own-row fixtures", async () => {
    const fixtures = fixtureRows()
    for (const [kind, bound, expected] of [
        ["operator", undefined, undefined],
        ["operator", "msg_text", "after-author"],
        ["tool-call", undefined, "after-author"],
    ] as const) {
        const rows = fixtures.filter(
            (r) => r.message.id === "msg_tools" || r.message.id === "msg_text",
        )
        const core = await setup(rows)
        if (bound) core.drive.bound(bound as CoreRow["message"]["id"])
        const view = await core.domain.view(SESSION, { presented: false })
        const result = await core.domain.commit(SESSION, {
            base: view.revision,
            author:
                kind === "tool-call"
                    ? { kind, messageID: "msg_tools" as CoreRow["message"]["id"], callID: "c1" }
                    : { kind },
            records: [
                {
                    id: "position",
                    kind: "replace",
                    field: "tool.output",
                    target: { messageID: "msg_tools" as CoreRow["message"]["id"], callID: "c1" },
                    value: "position witness",
                },
            ],
        })
        if (expected) rejected(result, expected)
        else assert.equal(result.ok, true)
    }
})

test("T-COMP-14 absolute text slot 2 survives a prior tool drop; single-text rows have no ordinal", async () => {
    // Direct Core frozen-text guard: no current v1 operation compiles an assistant-text replacement.
    const rows = ordinaryRows()
    rows[1] = row(2, "body", "assistant", {
        content: [
            { type: "reasoning", text: "private plan" },
            tool("call_drop123", "edit"),
            { type: "text", text: "target text" },
            { type: "text", text: "unaffected later text" },
        ],
    })
    rows.push(row(6, "single", "synthetic", { text: "single raw text" }))
    const core = await setup(rows)
    const change: CoreRecord = {
        id: "absolute",
        kind: "replace",
        field: "text",
        target: { messageID: mid("body"), ordinal: 2 },
        value: "absolute replacement",
        meta: { v: 2, kind: "applied-call" },
    }
    const single: CoreRecord = {
        id: "single",
        kind: "replace",
        field: "text",
        target: { messageID: mid("single") },
        value: "single replacement",
        meta: { v: 2, kind: "applied-call" },
    }
    const before = await core.domain.view(SESSION, { presented: false })
    for (const [target, code] of [
        [{ messageID: mid("body") }, "schema"],
        [{ messageID: mid("body"), ordinal: 0 }, "unknown-target"],
        [{ messageID: mid("body"), ordinal: 1 }, "unknown-target"],
        [{ messageID: mid("single"), ordinal: 0 }, "schema"],
    ] as const) {
        const result = await core.domain.commit(SESSION, {
            base: before.revision,
            author,
            records: [
                { ...(target.messageID === mid("single") ? single : change), target } as CoreRecord,
            ],
        })
        rejected(result, code)
    }
    await accepted(core, [
        {
            id: "drop-before-text",
            kind: "dropItem",
            target: { messageID: mid("body"), callID: "call_drop123" },
            meta: {
                v: 2,
                kind: "tool",
                source: "prune",
                form: "prune",
                authored: { seq: 5, callId: "call_STAGE123" },
                executor: "call_EXECUTE",
            },
        },
        change,
        single,
    ])
    const read = await cold(core)
    const body = read.messages.find((m) => m.info.id === mid("body"))!
    assert.deepEqual(
        body.parts.filter((p) => p.type === "text").map((p: any) => p.text),
        ["absolute replacement", "unaffected later text"],
    )
    assert.equal(
        body.parts.some((p) => p.type === "tool"),
        false,
    )
    assert.equal(body.parts.find((p) => p.type === "reasoning")?.text, "private plan")
    assert.equal(read.messages.find((m) => m.info.id === mid("single"))!.parts[0].type, "text")
    const rawText: any = read.rawMessages
        .find((m) => m.info.id === mid("body"))!
        .parts.find((p) => p.id === `${mid("body")}#2`)
    assert.equal(rawText.text, "target text")
    assert.equal((change as any).target.ordinal, 2)
    assert.equal("ordinal" in single.target, false)
})

/** The two units deliberately share a Core commit, but no authored identity or parent. */
async function twoUnits() {
    const hold1 = `msg0002-${mintCallIdFragment("call_hold01", ["call_effect01", "call_hold01"])}`
    const hold2 = `msg0005-${mintCallIdFragment("call_hold02", ["call_effect02", "call_hold02"])}`
    const c1 = compressArgs("msg0001", "msg0003", [hold1])
    const c2 = compressArgs("msg0004", "msg0006", [hold2])
    const distill = {
        targets: [
            {
                id: `msg0007-${mintCallIdFragment("call_standalone", ["call_standalone"])}`,
                distillation: "Standalone reduced result",
            },
        ],
    }
    const h = await handlers(
        [
            row(1, "goal", "user", { text: "goal" }),
            row(2, "x1", "synthetic", { text: "x1 ".repeat(100) }),
            row(3, "parent1", "assistant", {
                content: [tool("call_effect01"), tool("call_hold01")],
            }),
            row(4, "p1", "synthetic", { text: "p1 ".repeat(100) }),
            row(5, "x2", "synthetic", { text: "x2 ".repeat(100) }),
            row(6, "parent2", "assistant", {
                content: [tool("call_effect02", "edit"), tool("call_hold02")],
            }),
            row(7, "p2", "synthetic", { text: "p2 ".repeat(100) }),
            row(8, "standalone", "assistant", { content: [tool("call_standalone")] }),
            row(9, "instruction", "user", { text: "Consolidate both arcs." }),
            row(10, "stage", "assistant", {
                content: [
                    { type: "reasoning", text: "plan" },
                    tool("call_COMPRESS1", "compress", c1),
                    tool("call_COMPRESS2", "compress", c2),
                    tool("call_DISTILL3", "extract-distill", distill),
                ],
            }),
            row(11, "execute", "assistant", {
                content: [tool("call_EXECUTE", "execute-management")],
                ...usage,
            }),
        ],
        [mid("stage")],
    )
    await createCompressTool(h.ctx).execute(c1, at(mid("stage"), "call_COMPRESS1"))
    await createCompressTool(h.ctx).execute(c2, at(mid("stage"), "call_COMPRESS2"))
    await createDistillTool(h.ctx).execute(distill, at(mid("stage"), "call_DISTILL3"))
    assert.equal(h.state.stagedOps.length, 3)
    await createExecuteTool(h.ctx).execute({}, at(mid("execute"), "call_EXECUTE"))
    assert.equal(h.calls.length, 1)
    assert.equal(h.calls[0].result.ok, true)
    return h
}
function topology(graph: FinishedGraph["graph"]) {
    return graph.records.map((r: any) => ({
        block: r.createdBlockId,
        kind: r.kind,
        authoredKey: r.authoredKey,
        anchor: r.anchorMessageId,
        omitted: r.omittedMessageIds,
        effects: r.outputEffects,
        preserve: r.preserveEvidence,
        consumed: r.consumedBlocks,
    }))
}

test("T-COMP-15/4 two exact units and an unrelated body revision in ONE real execute commit", async () => {
    const h = await twoUnits()
    const records = h.calls[0].input.records
    const carriers = records.filter((r) => r.kind === "carrier")
    assert.equal(carriers.length, 2)
    for (const [index, anchor, effect, kind] of [
        [0, "x1", "call_effect01", "replace"],
        [1, "x2", "call_effect02", "dropItem"],
    ] as const) {
        const carrier = carriers.find((r) => r.anchor === mid(anchor))!
        const members = records.filter((r) => "unit" in r && r.unit === carrier.id)
        assert.deepEqual(members.map((r) => r.kind).sort(), ["omit", kind].sort())
        const induced = members.find((r) => r.kind !== "omit")
        assert.ok(induced && (induced.kind === "replace" || induced.kind === "dropItem"))
        assert.equal(induced.target.callID, effect)
        const omit = members.find((r) => r.kind === "omit")!
        assert.deepEqual(omit.intervals, [{ lo: index ? 5 : 2, hi: index ? 7 : 4 }])
        assert.deepEqual(omit.keep, [mid(index ? "parent2" : "parent1")])
    }
    const standalone = records.filter(
        (r) => r.kind === "replace" && r.target.callID === "call_standalone",
    )
    assert.equal(standalone.length, 1)
    assert.equal("unit" in standalone[0], false, "sharing a commit does not imply unit membership")
    const rebuilt = await cold(h.core)
    assert.deepEqual(topology(rebuilt.basis.history.graph), topology(h.control.projected!))
    assert.deepEqual([...rebuilt.snapshot.view.activeBlocks.keys()], [1, 2])
    assert.deepEqual(
        Object.keys(rebuilt.basis.history.graph.outputs.revisions).sort(),
        ["call_effect01", "call_effect02", "call_standalone"].sort(),
    )
})

test("T-COMP-4 multiple hideCarriers rebuild ONE removal in consumed-edge order, then revert", async () => {
    const h = await twoUnits()
    h.core.drive.append(
        row(15, "remove-stage", "assistant", {
            content: [tool("call_REMOVE", "prune", { ids: ["b2", "b1"] })],
        }),
    )
    h.core.drive.append(
        row(18, "remove-execute", "assistant", {
            content: [tool("call_REMOVE_EXEC", "execute-management")],
        }),
    )
    const session = slot()
    const { basis } = await readPolicyView(h.core.domain, SESSION, session, config(), logger)
    const graph = structuredClone(basis.policyGraph.graph)
    const removal: any = {
        kind: "block-removal",
        createdBlockId: 3,
        authoredKey: authoredAt(basis.mapped, 15, "call_REMOVE"),
        consumedBlocks: [2, 1].map((blockId) => {
            const block: any = graph.records.find((r: any) => r.createdBlockId === blockId)!
            return {
                blockId,
                producerKind: block.kind,
                anchorMessageId: block.anchorMessageId,
                storedSummaryFingerprint: computeStoredSummaryFingerprint(block.storedSummary),
            }
        }),
        commit: {
            kind: "tool-call",
            messageId: mid("remove-execute"),
            partId: `${mid("remove-execute")}#0`,
            callId: "call_REMOVE_EXEC",
        },
        originProof: { kind: "bound-candidate", originBoundFingerprint: "c7-multiple-removal" },
        forkLineage: [],
        recordIntegrityFingerprint: "",
    }
    removal.recordIntegrityFingerprint = recomputeRecordIntegrity(removal)
    graph.records.push(removal)
    graph.nextCompressBlockId = 4
    const written = await commitFinishedGraph(
        h.core.domain,
        SESSION,
        session,
        basis,
        { graph, regions: {}, state: { ...session.ownerState, blockLabelHighWater: 3 } },
        { kind: "tool-call", messageID: mid("remove-execute"), callID: "call_REMOVE_EXEC" },
        { revalue: nope },
    )
    assert.equal(written.result.ok, true, JSON.stringify(written.result))
    assert.equal(written.compiled.records.length, 2)
    assert.deepEqual(
        written.compiled.records.map((r) => r.kind),
        ["hideCarrier", "hideCarrier"],
    )
    assert.deepEqual(
        written.compiled.records.map((r) => (r.meta as any).edgeOrder),
        [0, 1],
    )
    const rebuilt = await cold(h.core)
    const removals: any[] = rebuilt.basis.history.graph.records.filter(
        (r) => r.kind === "block-removal",
    )
    assert.equal(removals.length, 1)
    assert.deepEqual(removals[0].consumedBlocks, removal.consumedBlocks)
    // Readback order is not the per-removal edge order. Reverse only the hide
    // entries so that stable insertion order cannot accidentally prove the sort.
    const readback = await h.core.domain.view(SESSION, { presented: false, bodies: true })
    const scrambled = {
        ...readback,
        records: [
            ...readback.records.filter((entry) => entry.kind !== "hideCarrier"),
            ...readback.records.filter((entry) => entry.kind === "hideCarrier").reverse(),
        ],
    }
    let reordered!: ReturnType<typeof readRecordGraph>
    assert.doesNotThrow(() => {
        reordered = readRecordGraph(scrambled, basis.mapped)
    })
    assert.deepEqual(
        (reordered.graph.records.find((record) => record.kind === "block-removal") as any)
            .consumedBlocks,
        removal.consumedBlocks,
    )
    assert.equal(rebuilt.snapshot.view.activeBlocks.size, 0)
    await h.core.drive.revert(18)
    assert.deepEqual([...(await cold(h.core)).snapshot.view.activeBlocks.keys()], [1, 2])
})

test("T-COMP-3/4 stacked region revisions retain masked bodies across cold read and revert", async () => {
    const child = "ses_c7_region"
    const launch = tool("call_LAUNCH", "subagent") as any
    launch.state.metadata = { status: "running", sessionID: child, notificationID: mid("callback") }
    const envelope = (body: string) =>
        `<subagent sessionID="${child}" state="completed" description="work">\n${body}\n</subagent>`
    const rows = ordinaryRows()
    rows[1] = row(2, "launch", "assistant", { content: [launch] })
    rows[2] = row(3, "callback", "synthetic", {
        text: envelope("raw region"),
        description: "work",
        metadata: { source: "subagent", childID: child, state: "completed" },
    })
    const core = await setup(rows)
    const session = slot()
    let basis = (await readPolicyView(core.domain, SESSION, session, config(), logger)).basis
    const callback = basis.mapped.messages.find((m) => m.info.id === mid("callback"))!
    const key = asyncRegionKey({
        kind: "async-task-return-region",
        parentMessageId: mid("callback"),
        partId: callback.parts[0].id,
        region: "task_result",
    })
    const first: any = {
        authoredKey: authoredAt(basis.mapped, 5, "call_STAGE123"),
        commit: {
            kind: "tool-call",
            messageId: mid("execute"),
            partId: `${mid("execute")}#0`,
            callId: "call_EXECUTE",
        },
        source: "extract-distill",
        representation: { kind: "extract-distill", text: "first region product" },
    }
    const result = await commitFinishedGraph(
        core.domain,
        SESSION,
        session,
        basis,
        { graph: basis.policyGraph.graph, regions: { [key]: [first] }, state: session.ownerState },
        author,
        { revalue: nope },
    )
    assert.equal(result.result.ok, true)
    core.drive.append(
        row(11, "region-stage2", "assistant", {
            content: [tool("call_REGION2", "extract-distill")],
        }),
    )
    core.drive.append(
        row(12, "region-execute2", "assistant", {
            content: [tool("call_REGION_EXEC2", "execute-management")],
        }),
    )
    basis = (await readPolicyView(core.domain, SESSION, session, config(), logger)).basis
    const second: any = {
        authoredKey: authoredAt(basis.mapped, 11, "call_REGION2"),
        commit: {
            kind: "tool-call",
            messageId: mid("region-execute2"),
            partId: `${mid("region-execute2")}#0`,
            callId: "call_REGION_EXEC2",
        },
        source: "extract-distill",
        representation: { kind: "extract-distill", text: "second region product" },
    }
    const written = await commitFinishedGraph(
        core.domain,
        SESSION,
        session,
        basis,
        {
            graph: basis.policyGraph.graph,
            regions: { [key]: [...basis.policyGraph.regions[key], second] },
            state: session.ownerState,
        },
        { kind: "tool-call", messageID: mid("region-execute2"), callID: "call_REGION_EXEC2" },
        { revalue: nope },
    )
    assert.equal(written.result.ok, true)
    assert.deepEqual(written.compiled.supersede, [
        { by: written.compiled.records[0].id, ids: [result.compiled.records[0].id] },
    ])
    const rebuilt = await cold(core)
    assert.deepEqual(
        rebuilt.basis.history.regions[key].map((r) => r.representation),
        [first.representation, second.representation],
    )
    assert.equal(
        rebuilt.basis.view.records.find((r) => r.id === result.compiled.records[0].id)!.masked,
        true,
    )
    assert.equal(
        (rebuilt.messages.find((m) => m.info.id === mid("callback"))!.parts[0] as any).text,
        envelope("second region product"),
    )
    await core.drive.revert(12)
    assert.deepEqual(
        (await cold(core)).basis.history.regions[key].map((r) => r.representation),
        [first.representation],
    )
    await core.drive.revert(8)
    assert.equal(Object.keys((await cold(core)).basis.history.regions).length, 0)
})

// Exhaustive for the frozen Core RejectionCode union; these are STUBBED settlement cases.
// Part 2 (C0 b8882ba): `handed-over` replaces `released`, and `floor-window` is new. Both run through
// the same code-independent settlement invariants below (queue retained whole, nothing installed,
// explicit retry commits once). W-5 also supplies their actual agent-facing messages.
const rejectionCodes: Record<RejectionCode, true> = {
    "stale-base": true,
    "handed-over": true,
    "floor-window": true,
    "not-owner": true,
    "unknown-author": true,
    "unknown-target": true,
    "not-settled": true,
    "after-author": true,
    "keep-only-target": true,
    "not-local-terminal": true,
    "split-row": true,
    "duplicate-id": true,
    "duplicate-sibling": true,
    "anchor-absent": true,
    "empty-carrier": true,
    "import-not-empty": true,
    schema: true,
}

test("P2 QAL compiler: real window refuses execute clearly and keeps the whole queue for explicit retry", async () => {
    const h = await handlers(ordinaryRows(), [mid("stage")])
    await createCompressTool(h.ctx).execute(compressArgs(), at(mid("stage"), "call_STAGE123"))
    const queue = structuredClone(h.state.stagedOps)
    assert.equal(queue.length, 1)
    const window = await holdFakeFloorWindow(h.core, { ...FOUNDATION_OWNER, owns: async () => true, labels: null })
    try {
        const saved = await h.core.domain.view(SESSION, { presented: false, bodies: true })
        await assert.rejects(createExecuteTool(h.ctx).execute({}, at(mid("execute"), "call_EXECUTE")), (error: unknown) => {
            assert.ok(error instanceof CorePreInstallRefusal)
            assert.equal(error.message, "ICM management is busy preparing a request; retry after the current preparation.")
            assert.match(error.detail, /floor-window/)
            return true
        })
        assert.equal(h.calls.length, 1, "the compiler made one real commit, with no futile immediate retry")
        rejected(h.calls[0].result, "floor-window")
        assert.deepEqual(h.state.stagedOps, queue)
        assert.deepEqual(await h.core.domain.view(SESSION, { presented: false, bodies: true }), saved)
        assert.equal(h.state.turnHasUnresolvedManagementRetry, true)
        assert.equal(h.state.contextAwareness.managementPhaseActive, true)
        await window.close()
        await assert.doesNotReject(createExecuteTool(h.ctx).execute({}, at(mid("execute"), "call_EXECUTE")))
        assert.equal(h.calls.length, 2)
        assert.equal(h.calls[1].result.ok, true)
        assert.equal(h.state.stagedOps.length, 0)
        assert.equal(h.state.turnHasUnresolvedManagementRetry, false)
    } finally { await window.dispose() }
})

async function failedHandler(mode: string, stub: boolean) {
    const previousProduct = "Previously accepted product. ".repeat(100)
    const rows = ordinaryRows()
    rows[2] = row(3, "findings", "assistant", {
        content: [
            { type: "text", text: "Findings. ".repeat(300) },
            tool("call_PRIOR_STAGE", "extract-distill", {
                targets: [
                    {
                        id: `msg0001-${mintCallIdFragment("call_body123", ["call_body123"])}`,
                        distillation: previousProduct,
                    },
                ],
            }),
            tool("call_PRIOR_EXECUTE", "execute-management"),
        ],
    })
    const h = await handlers(rows, [mid("stage")])
    // Non-empty accepted evidence makes a destructive clear-on-reject observable.
    await accepted(
        h.core,
        [
            {
                id: "previously-accepted-output",
                kind: "replace",
                field: "tool.output",
                target: { messageID: mid("body"), callID: "call_body123" },
                value: previousProduct,
                meta: {
                    v: 2,
                    kind: "tool",
                    source: "extract-distill",
                    form: "extract-distill",
                    authored: { seq: 3, callId: "call_PRIOR_STAGE" },
                    executor: "call_PRIOR_EXECUTE",
                },
            },
        ],
        { kind: "tool-call", messageID: mid("findings"), callID: "call_PRIOR_EXECUTE" },
        {
            state: encodeIcmV2State({ ...h.session.ownerState, checkpointEpoch: 7 }),
        },
    )
    await createCompressTool(h.ctx).execute(compressArgs(), at(mid("stage"), "call_STAGE123"))
    h.state.cooldownPending = true
    h.state.lastExitTier = 2
    h.state.stepsSinceManagement = 9
    h.state.turnBoundaryExit = true
    h.state.turnBoundaryGeneration = h.state.managementActivityGeneration
    h.state.turnBoundaryVoluntary = true
    h.state.turnHasUnresolvedManagementRetry = false
    h.state.promotedCallIds.add("call_body123")
    const queue = structuredClone(h.state.stagedOps)
    h.control.commit = async (input) => {
        if (stub)
            return {
                ok: false,
                rejected: [{ code: mode, record: "injected-code", detail: "settlement witness" }],
            }
        if (mode === "stale-base") {
            // Actual state-only write between the handler's valuation read and its CAS, not a stub.
            await accepted(
                h.core,
                [],
                { kind: "operator" },
                {
                    state: encodeIcmV2State({
                        ...h.session.ownerState,
                        checkpointEpoch: h.session.ownerState.checkpointEpoch + 1,
                    }),
                },
            )
            h.control.before!.saved = await h.core.domain.view(SESSION, {
                presented: false,
                bodies: true,
            })
            return h.core.domain.commit(SESSION, input)
        }
        // Deliberately invalid validator probes, not claims that the production compiler emits these.
        const probe: CoreRecord =
            mode === "after-author"
                ? {
                      id: "illegal-own-row",
                      kind: "replace",
                      field: "tool.input",
                      target: { messageID: mid("execute"), callID: "call_EXECUTE" },
                      value: {},
                      meta: { v: 2, kind: "applied-call" },
                  }
                : {
                      id: "illegal-goal",
                      kind: "replace",
                      field: "text",
                      target: { messageID: mid("goal") },
                      value: "forbidden",
                      meta: { v: 2, kind: "applied-call" },
                  }
        return h.core.domain.commit(SESSION, { ...input, records: [...input.records, probe] })
    }
    let caught: unknown
    try {
        await createExecuteTool(h.ctx).execute({}, at(mid("execute"), "call_EXECUTE"))
    } catch (error) {
        caught = error
    }
    assert.equal(h.calls.length, 1, "the real handler reached the commit boundary")
    rejected(h.calls[0].result, mode)
    assert.ok(caught instanceof CorePreInstallRefusal)
    assert.equal(
        caught.message,
        mode === "handed-over"
            ? "ICM is not managing this session now; it has been handed over to native compaction."
            : mode === "floor-window"
              ? "ICM management is busy preparing a request; retry after the current preparation."
              : "The management commit was refused; nothing was applied and the queue is retained whole.",
    )
    assert.ok(
        caught.detail.includes(mode),
        "Core reason is retained in the v1 error's diagnostic detail",
    )
    assert.deepEqual(h.state.stagedOps, queue, "every queued intent survives")
    assert.deepEqual(
        h.state.outputAuthority,
        h.control.before!.graph,
        "no candidate graph installed",
    )
    assert.equal(h.state.outputAuthority.outputs.revisions.call_body123.revisions.length, 1)
    assert.deepEqual(
        h.session.ownerState,
        h.control.before!.owner,
        "no candidate owner state installed",
    )
    assert.deepEqual(
        await h.core.domain.view(SESSION, { presented: false, bodies: true }),
        h.control.before!.saved,
        "refused batch did not alter authoritative records or K-8",
    )
    assert.equal(h.state.lastManagementSucceeded, false)
    assert.equal(h.state.turnHasUnresolvedManagementRetry, true)
    assert.equal(h.state.contextAwareness.managementPhaseActive, true)
    assert.equal(h.state.cooldownPending, false)
    assert.equal(h.state.lastExitTier, null)
    assert.equal(h.state.stepsSinceManagement, 0)
    assert.equal(h.state.turnBoundaryExit, false)
    assert.equal(h.state.turnBoundaryGeneration, null)
    assert.equal(h.state.turnBoundaryVoluntary, false)
    assert.ok(h.state.promotedCallIds.has("call_body123"), "phase-scoped authority survives retry")
    assert.ok(h.session.queueBasis, "retry keeps a body basis for its retained queue")
    h.control.commit = undefined
    await createExecuteTool(h.ctx).execute({}, at(mid("execute"), "call_EXECUTE"))
    assert.equal(h.calls.length, 2, "an explicit retry re-reads and commits once")
    assert.equal(h.calls[1].result.ok, true)
    assert.equal(h.state.stagedOps.length, 0)
    assert.equal(h.state.turnHasUnresolvedManagementRetry, false)
}
for (const code of Object.keys(rejectionCodes)) {
    test(`T-COMP-7 real execute settlement, STUBBED Core rejection: ${code}`, async () => {
        await failedHandler(code, true)
    })
}
for (const code of ["stale-base", "after-author", "keep-only-target"]) {
    test(`T-COMP-7 real execute settlement, ACTUAL Core refusal: ${code}`, async () => {
        await failedHandler(code, false)
    })
}
