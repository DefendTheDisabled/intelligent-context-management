import assert from "node:assert/strict"
import { test } from "node:test"
import { pathToFileURL } from "node:url"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow, template } from "../.c0/packages/core/test/acf/context/suite"
import { mapRows, type StoredRow } from "../lib/host/v2/evidence"
import type { Boundary, StoredRow as CoreRow } from "../.c0/packages/plugin/src/promise/acf-context"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createIcmV2State, encodeIcmV2State } from "../lib/host/v2/state"
import {
    readPolicyView,
    observePreparedPopulation,
    type RecordsSession,
} from "../lib/host/v2/policy-view"
import { recordsToolBridge } from "../lib/host/v2/records/tool-bridge"
import { recordTestPolicy } from "./host-v2-record-test-policy"
import { authoredAt } from "../lib/host/v2/records/read"
import { compileRecordChange, commitFinishedGraph } from "../lib/host/v2/records/compile"
import { shellCallID, shellResultSpan } from "../lib/host/v2/shell-rows"
import { createSessionState } from "../lib/state/state"
import { isStepProtected } from "../lib/state/utils"
import { countBody, selectedBodyCounter } from "../lib/state/ordinary-accounting"
import { defaultConfig } from "../lib/config"
import { isNativelyCompacted } from "../lib/shared-utils"
import { isProtectedUserMessage } from "../lib/messages/utils"
import { REMOVED_TOOL_OUTPUT_REPLACEMENT } from "../lib/messages/active-representation"
import {
    extractToolContent,
    collectMessageContents,
    calculateToolTokenReductions,
} from "../lib/token-utils"
import { setHostToolBinding, V2_HOST_BINDING } from "../lib/host/tool-binding"
import { createCompressTool, collectRemovedMass, sumRemovedMessages } from "../lib/tools/compress"
import { createExecuteTool } from "../lib/tools/execute"
import type { ManageToolContext } from "../lib/tools/types"
import {
    establishExactAcceptedReading,
    establishExactOwningCurrency,
} from "./ordinary-epoch-fixture"

import { v1PresenterOracle, v1PresenterOracleSkip } from "./v1-phase-oracle"
// CP-ctx-074 M1b, C-6/C-28. Reader/compiler fixtures only: no importer proof,
// floor integration, lifecycle implementation, private Core or model calls.
const id = (name: string) => `msg_${name}` as CoreRow["message"]["id"]
const MODEL = { providerID: "test", id: "model" } as Exclude<Boundary, string>
const C_STAGE = "call_population_stage"
const C_EXEC = "call_population_execute"
const logger: any = { info() {}, debug() {}, warn() {}, error() {}, forSession: () => logger }
const nope = async (): Promise<never> => {
    throw new Error("unexpected SDK/client or normalization call")
}
const usage = { input: 10000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
const row = (seq: number, name: string, type: string, extra: object = {}): CoreRow => ({
    seq,
    message: decodeRow({
        id: id(name),
        type,
        time: { created: seq, ...(type === "assistant" ? { completed: seq + 1 } : {}) },
        ...(type === "assistant" ? { agent: "build", model: MODEL, content: [] } : {}),
        ...extra,
    }),
})
const tool = (
    callID: string,
    name = "read",
    input: object = { path: "src/a.ts" },
    output = "raw body ".repeat(200),
    running = false,
) => ({
    type: "tool",
    id: callID,
    name,
    state: {
        status: running ? "running" : "completed",
        input,
        ...(running ? { metadata: {} } : { content: [{ type: "text", text: output }] }),
    },
    time: { created: 1, ...(running ? {} : { completed: 2 }) },
})
function config(hold = 0) {
    const value = structuredClone(defaultConfig)
    value.manageNotification = "off"
    value.contextAwareness.stepProtection = hold
    value.stepProtection.enabled = false
    value.compactionAuto = false
    return value
}
function slot(sessionID = SESSION): RecordsSession {
    const value = createIcmV2SessionState() as RecordsSession
    value.policy = createSessionState()
    value.policy.sessionId = sessionID
    value.policy.agentName = "build"
    value.policy.contextAwareness.managementPhaseActive = true
    return value
}
async function setup(rows: CoreRow[]) {
    const core = createFake(rows, { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, labels: null, owns: async () => true })
    assert.equal(await core.drive.enroll(facts()), true)
    return core
}
type Fake = Awaited<ReturnType<typeof setup>>
type Policy = Awaited<ReturnType<typeof readPolicyView>>

test("reader source fidelity F4: every user text part is stripped, including its inline skill", async () => {
    const tag = "<" + "icm-id>msg0042</" + "icm-id>"
    const skill = `Skill literal ${tag} stays`,
        own = `Own text\n${tag}`
    const initial = await setup([
        row(1, "inline_skill", "user", {
            text: own,
            skills: [{ id: "skill_fixture", name: "fixture", text: skill }],
        }),
    ])
    const snapshot = initial.drive.snapshot()
    snapshot.template = template
    const core = createFake([], { sessionID: SESSION, snapshot })
    let read!: Policy
    await assert.doesNotReject(async () => {
        read = await readPolicyView(core.domain, SESSION, slot(), config(), logger)
    })
    assert.deepEqual(texts(read.rawMessages[0]), [skill, own])
    assert.deepEqual(texts(read.messages[0]), ["Skill literal  stays", "Own text\n"])
    const view = await core.domain.view(SESSION, { presented: true, boundary: "latest" })
    const bodies = await core.domain.bodies(SESSION, undefined, {
        presented: true,
        boundary: "latest",
    })
    assert.deepEqual(
        texts(read.messages[0]),
        texts(mapRows(SESSION, bodies as unknown as StoredRow[], view.rows).messages[0]),
    )
})

test("reader F5: carrier-less floor omits fold both imported physical targets to one logical parent", async () => {
    const core = await importedPair()
    const view = await core.domain.view(SESSION, { presented: false })
    const committed = await core.domain.commit(SESSION, {
        base: view.revision,
        author: { kind: "operator" },
        records: [
            {
                id: "folded-floor",
                kind: "omit",
                intervals: [{ lo: 3, hi: 4 }],
                meta: { v: 2, kind: "floor" },
            },
        ],
    })
    assert.equal(committed.ok, true, JSON.stringify(committed))
    let read!: Policy
    await assert.doesNotReject(async () => {
        read = await readPolicyView(core.domain, SESSION, slot(), config(), logger)
    })
    assert.deepEqual(read.basis.history.graph.legacyCompressedMessageIds, [id("mixed")])
    assert.equal(
        read.messages.some((message) => message.info.id === id("mixed")),
        false,
    )
})
const rawMessage = (read: Policy, name: string) => {
    const found = read.rawMessages.find((message) => message.info.id === id(name))
    assert.ok(found, name)
    return found
}
const refFor = (state: RecordsSession, callID: string) =>
    [...state.policy!.manageableIdMap].find(([, value]) => value === callID)?.[0]
const texts = (message: Policy["rawMessages"][number]) =>
    message.parts.flatMap((part) => (part.type === "text" ? [part.text] : []))
const args = (startId: string, endId: string) => ({
    topic: "consolidate",
    content: {
        startId,
        endId,
        summary: "Retain the findings, constraints and unresolved questions. ".repeat(12),
    },
    preserve: [],
})
function managementRows(input: object): CoreRow[] {
    return [
        row(10, "stage", "assistant", { content: [tool(C_STAGE, "compress", input)] }),
        row(12, "execute", "assistant", {
            content: [tool(C_EXEC, "execute-management", {})],
            tokens: usage,
        }),
    ]
}

/** Exercise the real staging and execute handlers; the SDK fallback is a throwing control. */
async function compress(
    core: Fake,
    input: ReturnType<typeof args>,
    cfg = config(),
    afterStage?: (state: RecordsSession) => void,
) {
    const state = slot()
    state.policy!.contextAwareness.lastTokenCount = 10000
    state.policy!.contextAwareness.usableCapacity = 20000
    state.policy!.modelContextLimit = state.policy!.modelInputLimit = 20000
    const identity = { providerId: "test", modelId: "model", apiModelId: "test-api" }
    await establishExactOwningCurrency(state.policy!, [id("stage"), id("execute")], identity)
    const initial = await readPolicyView(core.domain, SESSION, state, cfg, logger)
    establishExactAcceptedReading(state.policy!, rawMessage(initial, "execute"), identity)
    const bridge = recordsToolBridge(core.domain, () => state, cfg, logger, {
        ...recordTestPolicy,
        revalue: nope,
    })
    const ctx: ManageToolContext = {
        client: { session: { messages: nope, prompt: nope }, tui: { showToast: nope } } as any,
        getState: () => state.policy!,
        logger,
        config: cfg,
        workingDirectory: "",
        ...bridge,
    }
    const at = (messageID: string, callID: string) =>
        ({
            sessionID: SESSION,
            messageID,
            callID,
            agent: "build",
            directory: "",
            worktree: "",
            abort: new AbortController().signal,
            metadata() {},
            ask: nope,
        }) as any
    const before = (await core.domain.view(SESSION, { presented: false })).revision
    await createCompressTool(ctx).execute(input, at(id("stage"), C_STAGE))
    assert.equal(state.policy!.stagedOps.length, 1, "a real compress operation was staged")
    assert.equal((await core.domain.view(SESSION, { presented: false })).revision, before)
    afterStage?.(state)
    await createExecuteTool(ctx).execute({}, at(id("execute"), C_EXEC))
    assert.equal(state.policy!.stagedOps.length, 0, "the real execute applied the staged operation")
    const saved = await core.domain.view(SESSION, { presented: false, bodies: true })
    assert.equal(saved.commits.length, 1, "one application, not an SDK/sidecar fallback")
    return { state, initial, saved }
}

/** Seed already-proven import facts, not the M3 importer's four-condition proof. */
async function importedPair(input = args("msg0300", "msg0321")) {
    const core = await setup([
        row(1, "goal", "user", { text: "Original goal" }),
        row(2, "before", "assistant", {
            content: [{ type: "text", text: "Earlier findings. ".repeat(100) }],
        }),
        row(3, "mixed", "user", { text: "A user's instruction with an imported generated part" }),
        row(4, "mixed_1", "synthetic", { text: "Imported generated part", time: { created: 3 } }),
        // Deliberately ID/time-confusable, but numbered: it is NOT an imported companion.
        row(5, "mixed_2", "synthetic", { text: "Native numbered notice", time: { created: 3 } }),
        row(6, "after", "assistant", {
            content: [{ type: "text", text: "Later findings. ".repeat(100) }],
        }),
        row(8, "instruction", "user", { text: "Consolidate the earlier work" }),
        ...managementRows(input),
    ])
    const snapshot = core.drive.snapshot()
    snapshot.state = encodeIcmV2State({ ...createIcmV2State(), importedCompanions: [4] })
    snapshot.imported = [
        ["goal", 20],
        ["before", 300],
        ["mixed", 321],
        ["mixed_2", 322],
        ["after", 323],
        ["instruction", 324],
        ["stage", 325],
        ["execute", 326],
    ].map(([name, ordinal]) => ({ messageID: id(String(name)), ordinal: Number(ordinal) }))
    return createFake([], { sessionID: SESSION, snapshot })
}

test("T-PV-12 imported ordinals and a range ending at the folded user omit both physical rows", async () => {
    const input = args("msg0300", "msg0321")
    const core = await importedPair(input)
    const cfg = config()
    cfg.protectedUserMessages = false // Explicitly release this independent hold for the omit case.
    const { initial, state, saved } = await compress(core, input, cfg)
    assert.equal(state.policy!.messageRefs.byRawId.get(id("mixed")), "msg0321")
    assert.equal(state.policy!.messageRefs.byRawId.has(id("mixed_1")), false)
    assert.deepEqual(texts(rawMessage(initial, "mixed")), [
        "A user's instruction with an imported generated part",
        "Imported generated part",
    ])
    assert.equal(isProtectedUserMessage(rawMessage(initial, "mixed")), true)
    assert.equal(
        initial.rawMessages.some((message) => message.info.id === id("mixed_1")),
        false,
    )
    assert.deepEqual(texts(rawMessage(initial, "mixed_2")), ["Native numbered notice"])
    assert.equal(initial.basis.mapped.bySeq.get(4), initial.basis.mapped.bySeq.get(3))
    const omit = saved.records.find((record) => record.kind === "omit")!
    assert.deepEqual(omit.targets, [id("before"), id("mixed"), id("mixed_1")])
    assert.deepEqual(omit.record?.kind === "omit" && omit.record.intervals, [{ lo: 2, hi: 4 }])
    const shown = await core.domain.bodies(SESSION, undefined, {
        presented: true,
        boundary: "latest",
    })
    for (const name of ["mixed", "mixed_1"])
        assert.equal(
            shown.some((message) => message.id === id(name)),
            false,
            name,
        )
    assert.equal(
        shown.some((message) => message.id === id("mixed_2")),
        true,
    )
    assert.equal((await core.domain.bodies(SESSION, undefined, { presented: false })).length, 9)
    const cold = createFake([], { sessionID: SESSION, snapshot: core.drive.snapshot() })
    let read!: Policy
    await assert.doesNotReject(async () => {
        read = await readPolicyView(cold.domain, SESSION, slot(), cfg, logger)
    })
    const rebuilt = read.basis.history.graph.records.find(
        (record) => record.kind === "exact-compress",
    )
    assert.ok(rebuilt?.kind === "exact-compress")
    assert.deepEqual(rebuilt.omittedMessageIds, [id("before"), id("mixed")])
    assert.equal(rebuilt.omittedMessageIds.includes(id("mixed_1")), false)
})

test("I8 compress does not assign a v1 ref to a mapped but unnumbered unfolded imported row", async () => {
    const input = args("msg0300", "msg0323")
    const original = await importedPair(input)
    const snapshot = original.drive.snapshot()
    snapshot.rows = snapshot.rows.map((entry) =>
        entry.seq === 3 ? row(3, "mixed", "assistant") : entry,
    )
    const core = createFake([], { sessionID: SESSION, snapshot })
    const view = await core.domain.view(SESSION, { presented: false })
    assert.equal(view.rows.find((entry) => entry.id === id("mixed_1"))?.ordinal, undefined)
    await compress(core, input, config(), (state) => {
        assert.equal(state.policy!.messageRefs.byRawId.get(id("mixed")), "msg0321")
        assert.equal(state.policy!.messageRefs.byRawId.has(id("mixed_1")), false)
    })
})

test("compiler floor keeps keep-only rows and expands an imported parent to both physical targets", async () => {
    const original = await importedPair()
    const snapshot = original.drive.snapshot()
    snapshot.rows = snapshot.rows.map((entry) =>
        entry.seq === 1
            ? row(1, "goal", "user", {
                  text: "Goal",
                  metadata: { source: "goal", goalID: "g_floor" },
              })
            : entry,
    )
    const core = createFake([], { sessionID: SESSION, snapshot })
    const state = slot()
    let read!: Policy
    await assert.doesNotReject(async () => {
        read = await readPolicyView(core.domain, SESSION, state, config(), logger)
    })
    assert.equal(read.basis.view.rows.find((entry) => entry.id === id("goal"))?.keepOnly, true)
    const graph = structuredClone(read.basis.policyGraph.graph)
    graph.legacyCompressedMessageIds = [id("goal"), id("before"), id("mixed")]
    let compiled!: ReturnType<typeof compileRecordChange>
    assert.doesNotThrow(() => {
        compiled = compileRecordChange(
            read.basis,
            {
                graph,
                regions: read.basis.policyGraph.regions,
                state: state.ownerState,
            },
            { kind: "operator" },
        )
    })
    const omit = compiled.records.find((record) => record.kind === "omit")
    assert.ok(omit?.kind === "omit")
    assert.deepEqual(omit.intervals, [{ lo: 1, hi: 4 }])
    assert.deepEqual(omit.keep, [id("goal")])
})

test("T-PV-12 a user-held folded parent keeps both physical rows inside a wider omission", async () => {
    const input = args("msg0300", "msg0323")
    const core = await importedPair(input)
    const { saved } = await compress(core, input)
    const omit = saved.records.find((record) => record.kind === "omit")!
    assert.deepEqual(omit.targets, [id("before"), id("mixed_2"), id("after")])
    assert.deepEqual(omit.record?.kind === "omit" && omit.record.keep, [id("mixed"), id("mixed_1")])
    const shown = await core.domain.bodies(SESSION, undefined, {
        presented: true,
        boundary: "latest",
    })
    assert.equal(
        shown.some((message) => message.id === id("mixed")),
        true,
    )
    assert.equal(
        shown.some((message) => message.id === id("mixed_1")),
        true,
    )
    const cold = createFake([], { sessionID: SESSION, snapshot: core.drive.snapshot() })
    const read = await readPolicyView(cold.domain, SESSION, slot(), config(), logger)
    assert.deepEqual(texts(rawMessage(read, "mixed")), [
        "A user's instruction with an imported generated part",
        "Imported generated part",
    ])
    assert.equal(
        read.messages.some((message) => message.info.id === id("mixed_2")),
        false,
    )
})

test("T-PV-12/T-LIFE cold forks keep seq-proven folds; a fork at the user cannot invent its companion", async () => {
    const core = await importedPair()
    for (const through of [12, 3]) {
        const childID = `ses_pair_child_${through}` as typeof SESSION
        const fork = core.drive.fork({
            sessionID: childID,
            eventID: `evt_pair_${through}`,
            through,
            failCallback: true,
        })
        const child = createFake([], { sessionID: childID, snapshot: fork.snapshot })
        const remap = new Map(fork.event.rows)
        const userID = remap.get(id("mixed"))!
        const companionID = remap.get(id("mixed_1"))
        assert.notEqual(userID, id("mixed"))
        const state = slot(childID)
        assert.equal(state.preparedPopulation, null)
        const read = await readPolicyView(child.domain, childID, state, config(), logger)
        const user = read.rawMessages.find((message) => message.info.id === userID)!
        assert.equal(state.policy!.messageRefs.byRawId.get(userID), "msg0321")
        assert.equal(isProtectedUserMessage(user), true)
        assert.deepEqual(state.ownerState.importedCompanions, [4])
        if (through === 12) {
            assert.ok(companionID)
            assert.notEqual(
                companionID,
                `${userID}_1`,
                "fork IDs do not carry the importer's relationship",
            )
            assert.equal(read.basis.mapped.companions.get(userID), companionID)
            assert.equal(
                read.rawMessages.some((message) => message.info.id === companionID),
                false,
            )
            assert.deepEqual(texts(user), [
                "A user's instruction with an imported generated part",
                "Imported generated part",
            ])
            assert.equal(
                read.rawMessages.some((message) => message.info.id === remap.get(id("mixed_2"))),
                true,
            )
        } else {
            assert.equal(companionID, undefined)
            assert.equal(read.basis.mapped.companions.size, 0)
            assert.deepEqual(texts(user), ["A user's instruction with an imported generated part"])
            assert.equal(read.rawMessages.length, 3)
        }
    }
})

test("T-PV-12 invalid per-read shapes and a reverted-away companion do not fold and are diagnosed", async () => {
    const original = await importedPair()
    const goodWarnings: unknown[] = []
    const good = await readPolicyView(original.domain, SESSION, slot(), config(), {
        ...logger,
        warn: (...args: unknown[]) => goodWarnings.push(args),
    })
    assert.equal(good.basis.mapped.companions.size, 1)
    assert.deepEqual([...good.basis.mapped.skippedCompanions], [])
    assert.deepEqual(goodWarnings, [], "a proven successful fold must not be diagnosed as skipped")
    const outcomes: { name: string; diagnosed: boolean }[] = []
    for (const name of ["numbered", "wrong-type", "wrong-parent", "seq-gap", "reverted"] as const) {
        const snapshot = original.drive.snapshot()
        if (name === "numbered")
            snapshot.imported = [...snapshot.imported, { messageID: id("mixed_1"), ordinal: 450 }]
        if (name === "wrong-type")
            snapshot.rows = snapshot.rows.map((entry) =>
                entry.seq === 4 ? row(4, "mixed_1", "user", { text: "Not synthetic" }) : entry,
            )
        if (name === "wrong-parent")
            snapshot.rows = snapshot.rows.map((entry) =>
                entry.seq === 3 ? row(3, "mixed", "assistant") : entry,
            )
        if (name === "seq-gap") snapshot.rows = snapshot.rows.filter((entry) => entry.seq !== 3)
        const core = createFake([], { sessionID: SESSION, snapshot })
        if (name === "reverted") await core.drive.revert(4)
        const diagnostics: unknown[][] = []
        const log = { ...logger, warn: (...args: unknown[]) => diagnostics.push(args) }
        const read = await readPolicyView(core.domain, SESSION, slot(), config(), log)
        assert.equal(read.basis.mapped.companions.size, 0, name)
        if (name !== "reverted")
            assert.ok(
                read.rawMessages.some((message) => message.info.id === id("mixed_1")),
                name,
            )
        else
            assert.equal(
                read.rawMessages.some((message) =>
                    texts(message).includes("Imported generated part"),
                ),
                false,
            )
        outcomes.push({
            name,
            diagnosed: diagnostics.some(
                (entry) =>
                    /companion|import|pair/i.test(JSON.stringify(entry)) &&
                    JSON.stringify(entry).includes("4"),
            ),
        })
    }
    // §2.6 requires skipped listed seqs to be logged, including a partner absent after revert.
    assert.deepEqual(
        outcomes,
        outcomes.map(({ name }) => ({ name, diagnosed: true })),
    )
})

const beforeCompaction = () => [
    ...Array.from({ length: 5 }, (_, index) => row(index + 1, `old${index}`, "assistant")),
    row(10, "checkpoint", "compaction", {
        status: "completed",
        reason: "manual",
        summary: "Checkpoint",
    }),
]
const canonicalRoot = () => v1PresenterOracle().replaceAll("\\", "/").replace(/\/?$/, "/lib/")
const oracle = (file: string) => import(pathToFileURL(canonicalRoot() + file).href)
async function canonicalChronology(read: Policy, loaded = read.rawMessages) {
    const [utils, factory] = await Promise.all([oracle("state/utils.ts"), oracle("state/state.ts")])
    const state = factory.createSessionState()
    state.lastCompaction = 10
    const expected = utils.stepChronology(state, loaded, new Set(), { includeToolParts: true })
    assert.equal(read.chronology.total, expected.total)
    assert.deepEqual([...read.chronology.stepAtMessage], [...expected.stepAtMessage])
    const occurrences = (clock: typeof expected) =>
        clock.toolOccurrences.map(({ part, step, messageId }: any) => [
            part.callID,
            step,
            messageId,
        ])
    assert.deepEqual(occurrences(read.chronology), occurrences(expected))
    return expected
}

test("T-PV-6/10 one phase observes freshness and age-four admission with stable refs, including cold operator reads", { skip: v1PresenterOracleSkip() }, async () => {
    let core = await setup([
        ...beforeCompaction(),
        row(11, "first", "assistant", { content: [tool("call_first_output")] }),
        ...Array.from({ length: 3 }, (_, index) => row(index + 12, `post${index}`, "assistant")),
    ])
    const state = slot(),
        cfg = config(4)
    const first = await readPolicyView(core.domain, SESSION, state, cfg, logger)
    const revision = first.basis.revision
    assert.equal(state.policy!.currentStep, 4)
    assert.equal(first.chronology.toolOccurrences[0].step, 1)
    assert.equal(isStepProtected(state.policy!, cfg, 1), true, "age three is still held")
    assert.equal(refFor(state, "call_first_output"), undefined)
    // Enrollment consumed the next durable sequence, so every row that arrives afterwards is allocated from the
    // clock. Ages below count assistant steps, never sequence numbers, so the gap is not observable.
    let lateSeq = -1
    for (const age of [3, 4]) {
        if (age === 4) {
            lateSeq = core.drive.snapshot().clock + 1
            core.drive.append(
                row(lateSeq, "late", "assistant", {
                    content: [tool("call_late_output", "read", {}, "", true)],
                }),
            )
        }
        const coldState = slot()
        const cold = createFake([], { sessionID: SESSION, snapshot: core.drive.snapshot() })
        const read = await readPolicyView(cold.domain, SESSION, coldState, cfg, logger)
        assert.equal(coldState.preparedPopulation, null, "operator read before first preparation")
        assert.equal(coldState.policy!.currentStep, age + 1)
        assert.equal(read.chronology.toolOccurrences[0].step, 1)
        assert.equal(isStepProtected(coldState.policy!, cfg, 1), age < 4)
        assert.equal(Boolean(refFor(coldState, "call_first_output")), age === 4)
        await canonicalChronology(read)
    }
    const admitted = await readPolicyView(core.domain, SESSION, state, cfg, logger)
    assert.equal(admitted.active.get("call_late_output")?.kind, "nonterminal")
    const stableRef = refFor(state, "call_first_output")
    assert.ok(stableRef)
    const stableMessageRef = state.policy!.messageRefs.byRawId.get(id("first"))
    const snapshot = core.drive.snapshot()
    snapshot.rows = snapshot.rows.map((entry) =>
        entry.seq === lateSeq
            ? row(lateSeq, "late", "assistant", {
                  content: [
                      tool("call_late_output", "read", { path: "fresh" }, "terminal replacement"),
                  ],
              })
            : entry,
    )
    core = createFake([], { sessionID: SESSION, snapshot })
    core.drive.append(
        row(core.drive.snapshot().clock + 1, "new_result", "assistant", {
            content: [tool("call_new_output")],
        }),
    )
    for (let seq = 16; seq <= 20; seq++) {
        // seq is the logical step clock these ages are written against; the stored sequence is allocated at append.
        if (seq > 16) core.drive.append(row(core.drive.snapshot().clock + 1, `advance${seq}`, "assistant"))
        const read = await readPolicyView(core.domain, SESSION, state, cfg, logger)
        assert.equal(read.basis.revision, revision, "no ICM commit between any freshness reads")
        assert.equal(state.policy!.contextAwareness.managementPhaseActive, true)
        assert.equal(read.active.get("call_late_output")?.kind, "raw-terminal")
        assert.equal(read.active.get("call_new_output")?.kind, "raw-terminal")
        assert.equal(refFor(state, "call_first_output"), stableRef)
        assert.equal(state.policy!.messageRefs.byRawId.get(id("first")), stableMessageRef)
        assert.equal(
            Boolean(refFor(state, "call_late_output")),
            seq >= 19,
            `late output age ${seq - 15}`,
        )
        assert.equal(
            Boolean(refFor(state, "call_new_output")),
            seq >= 20,
            `new output age ${seq - 16}`,
        )
        await canonicalChronology(read)
    }
    assert.equal(state.policy!.toolParameters.get("call_late_output")?.status, "completed")
    assert.deepEqual(state.policy!.toolParameters.get("call_late_output")?.parameters, {
        path: "fresh",
    })
})

async function prepared(core: Fake, state: RecordsSession, assistant: string) {
    const view = await core.domain.view(SESSION, { presented: false })
    const event = await core.drive.prepared({
        sessionID: SESSION,
        assistantMessageID: id(assistant),
        revision: view.revision,
        attempt: 1,
        boundary: MODEL,
        request: { system: [], messages: [], tools: [] } as any,
    })
    assert.ok(event)
    observePreparedPopulation(state, event)
    return event
}

test("T-PV-7/10 prepared holes and tail growth share v1 chronology without counting the invoking step early", { skip: v1PresenterOracleSkip() }, async () => {
    const core = await setup([
        ...beforeCompaction(),
        row(11, "first", "assistant", { content: [tool("call_first_output")] }),
        row(12, "hole", "assistant", { content: [tool("call_omitted_output")] }),
        ...Array.from({ length: 3 }, (_, index) => row(index + 13, `shown${index}`, "assistant")),
    ])
    const view = await core.domain.view(SESSION, { presented: false })
    const committed = await core.domain.commit(SESSION, {
        base: view.revision,
        author: { kind: "operator" },
        records: [
            {
                id: "prepared-hole",
                kind: "omit",
                intervals: [{ lo: 12, hi: 12 }],
                meta: { v: 2, kind: "floor" },
            },
        ],
    })
    assert.equal(committed.ok, true, JSON.stringify(committed))
    const state = slot(),
        cfg = config(4)
    const event = await prepared(core, state, "invoking")
    assert.deepEqual(event.intervals, [
        { lo: 10, hi: 11 },
        { lo: 13, hi: 15 },
    ])
    core.drive.append(
        row(core.drive.snapshot().clock + 1, "invoking", "assistant", {
            content: [tool("call_invoking", "read", {}, "", true)],
        }),
    )
    let read = await readPolicyView(core.domain, SESSION, state, cfg, logger)
    const revision = read.basis.revision
    assert.equal(read.chronology.total, 5)
    assert.equal(state.policy!.currentStep, 4)
    assert.equal(
        refFor(state, "call_first_output"),
        undefined,
        "own step would release age three a step early",
    )
    core.drive.append(
        row(core.drive.snapshot().clock + 1, "tail", "assistant", {
            content: [tool("call_tail_output")],
        }),
    )
    read = await readPolicyView(core.domain, SESSION, state, cfg, logger)
    assert.equal(read.basis.revision, revision)
    assert.equal(read.chronology.total, 6)
    assert.equal(
        state.policy!.currentStep,
        4,
        "later raw rows do not move this attempt's comparison clock",
    )
    assert.equal(refFor(state, "call_first_output"), undefined)
    assert.deepEqual(
        read.chronology.toolOccurrences.map(({ part, step }) => [part.callID, step]),
        [
            ["call_first_output", 1],
            ["call_invoking", 5],
            ["call_tail_output", 6],
        ],
    )
    assert.equal(state.policy!.toolParameters.has("call_omitted_output"), false)
    const loadedIDs = new Set(
        ["checkpoint", "first", "shown0", "shown1", "shown2", "invoking", "tail"].map(id),
    )
    const expected = await canonicalChronology(
        read,
        read.rawMessages.filter((message) => loadedIDs.has(message.info.id as any)),
    )
    assert.equal(state.policy!.currentStep, expected.stepAtMessage.get(id("invoking")))
    await prepared(core, state, "tail")
    read = await readPolicyView(core.domain, SESSION, state, cfg, logger)
    assert.equal(read.basis.revision, revision)
    assert.equal(state.policy!.currentStep, 5)
    assert.equal(isStepProtected(state.policy!, cfg, 1), false)
    assert.ok(refFor(state, "call_first_output"), "age four releases under the next owning attempt")
    assert.equal(refFor(state, "call_tail_output"), undefined, "the invoking output is held")
    assert.equal(state.policy!.toolParameters.get("call_first_output")?.step, 1)
})

test("T-PV-11 token reduction membership follows population, then canonical v1 time fallback when absent", async (t) => {
    const core = await setup([
        row(5, "before_time_late", "assistant", {
            time: { created: 100, completed: 101 },
            content: [tool("call_before")],
        }),
        row(10, "checkpoint", "compaction", {
            status: "completed",
            reason: "manual",
            summary: "Checkpoint",
        }),
        row(11, "after_time_early", "assistant", {
            time: { created: 1, completed: 2 },
            content: [tool("call_after")],
        }),
        row(12, "current", "assistant", { content: [tool("call_current")] }),
    ])
    const state = slot()
    await establishExactOwningCurrency(state.policy!, [])
    const read = await readPolicyView(core.domain, SESSION, state, config(), logger)
    state.policy!.lastCompaction = 10
    const targets = ["call_before", "call_after", "call_current"]
    const assertMembership = (outside: Set<string>) => {
        const reduced = calculateToolTokenReductions(
            state.policy!,
            read.rawMessages,
            targets,
            new Set(),
        )
        for (const message of read.rawMessages) {
            assert.equal(
                isNativelyCompacted(state.policy!, message),
                outside.has(message.info.id),
                message.info.id,
            )
            for (const part of message.parts)
                if (part.type === "tool")
                    assert.equal(
                        reduced[part.callID] > 0,
                        !outside.has(message.info.id),
                        part.callID,
                    )
        }
        return reduced
    }
    assertMembership(new Set([id("before_time_late")]))
    state.policy!.icmPopulation = undefined
    const fallback = assertMembership(new Set([id("after_time_early")]))
    await t.test("the time fallback matches canonical v1", { skip: v1PresenterOracleSkip() }, async () => {
        const [shared, tokens] = await Promise.all([
            oracle("shared-utils.ts"),
            oracle("token-utils.ts"),
        ])
        for (const message of read.rawMessages)
            assert.equal(
                isNativelyCompacted(state.policy!, message),
                shared.isNativelyCompacted(state.policy!, message),
            )
        assert.deepEqual(
            fallback,
            tokens.calculateToolTokenReductions(state.policy!, read.rawMessages, targets, new Set()),
        )
    })
})

const SHELL_ID = "sh_population_fixture"
const shellText = (command: string, body: string) =>
    `The following shell command was executed by the user:\n<shell id="${SHELL_ID}" state="completed" command="${command}">\n${body}\n</shell>`
function shellRows(command = "echo hi", body = "shell body ".repeat(300)): CoreRow[] {
    return [
        row(1, "goal", "user", { text: "Goal" }),
        row(2, "shell_source", "shell", {
            shellID: SHELL_ID,
            command,
            status: "exited",
            exit: 0,
            metadata: { background: true },
            output: { output: body, cursor: body.length, size: body.length, truncated: false },
            time: { created: 2, completed: 3 },
        }),
        row(3, "shell_result", "synthetic", {
            text: shellText(command, body),
            metadata: {
                source: "shell",
                shellID: SHELL_ID,
                state: "completed",
                truncated: false,
                exit: 0,
            },
        }),
        row(4, "native_shell", "assistant", {
            content: [tool("call_native_shell", "shell", { command }, body)],
        }),
        row(5, "skill", "skill", {
            skill: "skill_fixture",
            name: "fixture",
            text: "User activated skill",
        }),
        row(6, "tail", "synthetic", { text: "An earlier ordinary note. ".repeat(100) }),
        row(8, "instruction", "user", { text: "Consolidate earlier work" }),
        ...managementRows(args("msg0002", "msg0005")),
    ]
}

test("T-SHELL producer guards stay message-scale; an ambiguous command needs the actual shell row", async () => {
    const command = 'printf ">\ncontinued command'
    for (const variant of [
        "exact",
        "agent",
        "restart",
        "missing-id",
        "bad-parse",
        "ambiguous-absent",
        "ambiguous-exact",
    ] as const) {
        let rows = shellRows(variant.startsWith("ambiguous") ? command : "echo hi")
        const original = rows.find((entry) => entry.seq === 3)!.message as any
        if (variant === "agent" || variant === "restart")
            rows = rows.map((entry) =>
                entry.seq === 3
                    ? row(3, "shell_result", "synthetic", {
                          text: `<shell id="${SHELL_ID}" state="completed">\n${variant} completion notice\n</shell>`,
                          metadata: original.metadata,
                      })
                    : entry,
            )
        if (variant === "missing-id")
            rows = rows.map((entry) =>
                entry.seq === 3
                    ? row(3, "shell_result", "synthetic", {
                          text: "Shell failed to start",
                          metadata: { source: "shell", state: "failed" },
                      })
                    : entry,
            )
        if (variant === "bad-parse")
            rows = rows.map((entry) =>
                entry.seq === 3
                    ? row(3, "shell_result", "synthetic", {
                          text: original.text.replace(
                              'command="echo hi">\n',
                              'command="echo hi" malformed\n',
                          ),
                          metadata: original.metadata,
                      })
                    : entry,
            )
        if (variant === "ambiguous-absent") rows = rows.filter((entry) => entry.seq !== 2)
        const core = await setup(rows),
            state = slot()
        const read = await readPolicyView(core.domain, SESSION, state, config(), logger)
        const result = rawMessage(read, "shell_result")
        const bodyReach = variant === "exact" || variant === "ambiguous-exact"
        assert.equal(result.info.role, bodyReach ? "assistant" : "user", variant)
        assert.equal(
            result.parts.some((part) => part.type === "tool"),
            bodyReach,
            variant,
        )
        assert.equal(Boolean(refFor(state, shellCallID(SHELL_ID))), bodyReach, variant)
        assert.equal(read.basis.mapped.shells.has(id("shell_result")), bodyReach, variant)
        assert.equal(
            read.rawMessages.some((message) => message.info.id === id("shell_source")),
            false,
        )
        if (bodyReach) {
            const part = result.parts[0] as any
            assert.equal(isProtectedUserMessage(result), false)
            assert.equal(
                part.state.input.command,
                variant === "ambiguous-exact" ? command : "echo hi",
            )
            assert.deepEqual(extractToolContent(part), [
                String((rows.find((entry) => entry.seq === 3)!.message as any).text),
            ])
        }
    }
})

test("T-SHELL mapped ! result obeys native and legacy protectedTools spellings; skill is user-held and message-only", async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        const core = await setup(shellRows())
        for (const spelling of [undefined, "shell", "bash"]) {
            const cfg = config(),
                state = slot()
            cfg.tools.settings.protectedTools = spelling ? [spelling] : []
            const read = await readPolicyView(core.domain, SESSION, state, cfg, logger)
            assert.equal(Boolean(refFor(state, shellCallID(SHELL_ID))), !spelling, String(spelling))
            assert.equal(Boolean(refFor(state, "call_native_shell")), !spelling, String(spelling))
            const skill = rawMessage(read, "skill")
            assert.equal(skill.info.role, "user")
            assert.equal(isProtectedUserMessage(skill), true)
            assert.equal(
                skill.parts.some((part) => part.type === "tool"),
                false,
            )
            assert.ok(state.policy!.messageRefs.byRawId.has(id("skill")))
            assert.equal(read.basis.mapped.shells.has(id("skill")), false)
        }
        for (const spelling of [undefined, "shell", "bash"]) {
            const cfg = config()
            cfg.tools.compress.protectedTools = spelling ? [spelling] : []
            const managed = await setup(shellRows())
            const { saved } = await compress(managed, args("msg0002", "msg0005"), cfg)
            const omit = saved.records.find((entry) => entry.kind === "omit")!
            for (const name of ["shell_result", "native_shell"])
                assert.equal(omit.targets.includes(id(name)), !spelling, `${name}/${spelling}`)
            assert.equal(
                omit.targets.includes(id("skill")),
                false,
                "the same range keeps the user-activated skill",
            )
            assert.equal(omit.record?.kind, "omit")
            // The compiler need not keep-list a row outside its minimal omit interval.
            if (
                omit.record?.kind === "omit" &&
                omit.record.intervals.some(({ lo, hi }) => lo <= 5 && hi >= 5)
            )
                assert.ok(omit.record.keep?.includes(id("skill")))
            assert.ok(
                omit.targets.includes(id("tail")),
                "a real omission applies around the held rows",
            )
            const shown = await managed.domain.bodies(SESSION, undefined, {
                presented: true,
                boundary: "latest",
            })
            assert.equal(
                shown.some((message) => message.id === id("skill")),
                true,
                "Core actually retains the skill",
            )
            for (const name of ["shell_result", "native_shell"])
                assert.equal(
                    shown.some((message) => message.id === id(name)),
                    Boolean(spelling),
                    `${name}/${spelling}`,
                )
        }
    } finally {
        restore()
    }
})

test("T-SHELL prune/distill compile only the body, price the joined string, and preserve native-shell counting", async (t) => {
    const command = "echo very-long-command-".repeat(180),
        body = "captured shell output ".repeat(300)
    for (const operation of ["prune", "extract-distill"] as const) {
        const core = await setup(shellRows(command, body)),
            state = slot()
        await establishExactOwningCurrency(state.policy!, [])
        const before = await readPolicyView(core.domain, SESSION, state, config(), logger)
        const mapped = rawMessage(before, "shell_result"),
            part = mapped.parts[0] as any
        const native = rawMessage(before, "native_shell").parts.find(
            (part) => part.type === "tool",
        )!
        const original = shellText(command, body)
        assert.deepEqual(collectMessageContents(mapped), [original])
        assert.deepEqual(extractToolContent(native), [JSON.stringify({ command }), body])
        await t.test(`${operation}: native-shell content matches canonical v1`, { skip: v1PresenterOracleSkip() }, async () => {
            const v1Tokens = await oracle("token-utils.ts")
            assert.deepEqual(extractToolContent(native), v1Tokens.extractToolContent(native))
        })
        const counter = selectedBodyCounter(state.policy!)
        const empty = new Set<string>()
        const shellRemoved = collectRemovedMass(
            state.policy!,
            new Set([mapped.info.id]),
            before.rawMessages,
            empty,
        )
        assert.deepEqual(
            shellRemoved.contents,
            [original],
            "whole-row removal credits the command once",
        )
        assert.equal(shellRemoved.msgCount, 1)
        assert.equal(shellRemoved.toolCount, 0, "a ! result is not a provider tool cycle")
        assert.equal(shellRemoved.thinkingCount, 0)
        assert.equal(
            sumRemovedMessages(
                state.policy!,
                new Set([mapped.info.id]),
                before.rawMessages,
                empty,
                counter,
            ),
            countBody(counter, [original]) + 15,
            "one real string plus the retained kernel's per-message framing",
        )
        const nativeRemoved = collectRemovedMass(
            state.policy!,
            new Set([id("native_shell")]),
            before.rawMessages,
            empty,
        )
        assert.deepEqual(nativeRemoved.contents, [JSON.stringify({ command }), body])
        assert.equal(nativeRemoved.msgCount, 1)
        assert.equal(
            nativeRemoved.toolCount,
            1,
            "native shell retains its genuine tool-cycle envelope",
        )
        const nativePrice = sumRemovedMessages(
            state.policy!,
            new Set([id("native_shell")]),
            before.rawMessages,
            empty,
            counter,
        )
        assert.equal(nativePrice, countBody(counter, nativeRemoved.contents) + 15 + 65)
        await t.test(`${operation}: native-shell price matches canonical v1`, { skip: v1PresenterOracleSkip() }, async () => {
            const v1Compress = await oracle("tools/compress.ts")
            assert.equal(
                nativePrice,
                v1Compress.sumRemovedMessages(
                    state.policy!,
                    new Set([id("native_shell")]),
                    before.rawMessages,
                    empty,
                    counter,
                ),
                "the ordinary native-shell counter-control is canonical v1, not this worktree's renderer",
            )
        })
        const span = shellResultSpan(
            (
                await core.domain.bodies(SESSION, [id("shell_result")], { presented: false })
            )[0] as any,
            (await core.domain.bodies(SESSION, undefined, { presented: false })) as any,
        )!
        assert.ok(span)
        const reduction = calculateToolTokenReductions(
            state.policy!,
            before.rawMessages,
            [span.callID],
            new Set(),
        )[span.callID]
        const pruned = span.head + REMOVED_TOOL_OUTPUT_REPLACEMENT + span.tail
        assert.equal(
            reduction,
            Math.max(0, countBody(counter, original) - countBody(counter, pruned)),
        )
        assert.ok(reduction > 0, "body-only reduction has no fictitious tool-cycle overhead")
        const product =
            operation === "prune" ? REMOVED_TOOL_OUTPUT_REPLACEMENT : "Retained shell findings"
        const graph = structuredClone(before.basis.policyGraph.graph)
        graph.outputs.revisions[span.callID] = {
            renderFrom: 0,
            revisions: [
                {
                    representation:
                        operation === "prune"
                            ? { kind: "prune" }
                            : { kind: "extract-distill", text: product },
                    source: operation,
                    authoredKey: authoredAt(before.basis.mapped, 10, C_STAGE),
                    commit: {
                        kind: "tool-call",
                        messageId: id("execute"),
                        partId: `${id("execute")}#0`,
                        callId: C_EXEC,
                    },
                },
            ],
        }
        const author = { kind: "tool-call" as const, messageID: id("execute"), callID: C_EXEC }
        const finished = { graph, regions: {}, state: state.ownerState }
        const compiled = compileRecordChange(before.basis, finished, author)
        assert.equal(compiled.records.length, 1)
        const record = compiled.records[0]
        assert.ok(record.kind === "replace" && record.field === "text")
        assert.deepEqual(record.target, { messageID: id("shell_result") })
        assert.equal(record.value, span.head + product + span.tail)
        assert.deepEqual(
            { ...(record.meta as object), executor: undefined },
            {
                v: 2,
                kind: "tool",
                source: operation,
                form: operation,
                authored: { seq: 10, callId: C_STAGE },
                origin: "shell-result",
                bodyStart: span.bodyStart,
                bodyEnd: span.bodyEnd,
                executor: undefined,
            },
        )
        const committed = await commitFinishedGraph(
            core.domain,
            SESSION,
            state,
            before.basis,
            finished,
            author,
            { revalue: nope },
        )
        assert.equal(committed.result.ok, true, JSON.stringify(committed.result))
        const cold = createFake([], { sessionID: SESSION, snapshot: core.drive.snapshot() })
        const read = await readPolicyView(cold.domain, SESSION, slot(), config(), logger)
        const after = read.messages.find((message) => message.info.id === id("shell_result"))!
            .parts[0] as any
        assert.equal(after.state.output, product)
        assert.deepEqual(extractToolContent(after), [span.head + product + span.tail])
        assert.equal((part.state as any).output, body, "the original mapped fact is unchanged")
        const raw = await cold.domain.bodies(SESSION, [id("shell_result")], { presented: false })
        assert.equal((raw[0] as any).text, original, "raw Core storage is unchanged")
        const shown = await cold.domain.bodies(SESSION, [id("shell_result")], {
            presented: true,
            boundary: "latest",
        })
        assert.equal((shown[0] as any).text, span.head + product + span.tail)
        const childID = `ses_shell_${operation}` as typeof SESSION
        const fork = cold.drive.fork({
            sessionID: childID,
            eventID: `evt_shell_${operation}`,
            through: 12,
            failCallback: true,
        })
        const child = createFake([], { sessionID: childID, snapshot: fork.snapshot })
        const childRead = await readPolicyView(
            child.domain,
            childID,
            slot(childID),
            config(),
            logger,
        )
        const childResultID = new Map(fork.event.rows).get(id("shell_result"))!
        assert.notEqual(childResultID, id("shell_result"))
        assert.equal(childRead.basis.mapped.shells.get(childResultID)?.callID, span.callID)
        const childPart = childRead.messages.find((message) => message.info.id === childResultID)!
            .parts[0] as any
        assert.equal(
            childPart.callID,
            span.callID,
            "fork-stable shell identity comes from shellID, not the result row ID",
        )
        assert.equal(childPart.state.output, product)
    }
})
