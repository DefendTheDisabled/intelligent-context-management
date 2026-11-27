import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    createTestSessionState as createSessionState,
    observeTestReadingRequest,
    TEST_ORDINARY_READING,
    establishTestAcceptedReading,
} from "./ordinary-epoch-fixture.js"
import { executePruneOperation, createPruneTool, createDistillTool, createCompressTool, createExecuteTool } from "./kernel-tool-context.js"
import { continuityTokenCount } from "../lib/tools/execute.js"
import { formatTokenCount } from "../lib/ui/utils.js"
import { stageOperation } from "../lib/state/staged-queue.js"
import { COMMIT_BOUNDARY_UNRESOLVED } from "../lib/state/bind.js"
import { CorePreInstallRefusal } from "../lib/host/v2/records/errors.js"
import { recordsToolBridge } from "../lib/host/v2/records/tool-bridge.js"
import { beginIcmApplication } from "../lib/host/v2/state-commit.js"
import { createIcmV2SessionState } from "../lib/host/v2/session-state.js"
import { applyManagement } from "../lib/messages/apply-management.js"
import { countTokens } from "../lib/token-utils.js"
import { blockGrantKey } from "../lib/messages/utils.js"
// §9.3 Lane 3 item 3 — the shared derivation, run directly against a real staged operation's
// fields and a fresh raw index built from the SAME messages the tool fetched, mirroring what
// `compileQueue` would compute without depending on this harness's synthetic authored-key
// resolution (a `createCompressTool`-external concern, not this Addendum's).
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import { deriveOutputAuthorityCandidate } from "../lib/state/exact-candidate-topology.js"
import { seedCurrentLegacyBlocks } from "./output-authority-fixtures.js"
import { buildOrdinaryCounterEpoch } from "../lib/state/ordinary-counter-epoch.js"
// CP-ctx-058 §5.3 step 4 — the producers `stagedExecuteFixture`'s compress premise is derived
// from, so its declared placeholder and the bytes an apply commits cannot disagree.
import { addCompressedBlockHeader } from "../lib/tools/compress-utils.js"
import { activeOrdinaryCounter, countBody } from "../lib/state/ordinary-accounting.js"
import { LEGACY_MANAGED_PROTECTION } from "./legacy-protection-fixture.js"
import { countedQueueTotal } from "../lib/tools/queue-result.js"
import { formatSignedTopologyTokens, formatTopologyTokens } from "../lib/messages/topology-surface.js"
import { assignMessageRefs } from "./message-refs-fixture.js"

/**
 * CP-ctx-058 §5.3 step 4 — `stagedExecuteFixture`'s compress, pinned so its expectations stay
 * readable literals. The fixture asserts the measured cost equals `EXECUTE_FIXTURE_SUMMARY_TOKENS`
 * rather than trusting it, so a counter or header change fails as a FIXTURE premise.
 *
 * The block ID is 3 because the fixture seeds block 2 and the allocator moves forward from the
 * session high-water; the committed summary's header and footer carry that ID, so the cost below
 * is the cost of the whole stored form, not of the raw summary text.
 */
const EXECUTE_FIXTURE_BLOCK_ID = 3
const EXECUTE_FIXTURE_SUMMARY = "compressed summary"
const EXECUTE_FIXTURE_SUMMARY_TOKENS = 24
/** Preserved from the superseded fixture, so every total built from it is unchanged. */
const EXECUTE_FIXTURE_COMPRESS_DELTA = 90

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

/**
 * CP-ctx-057 C2.4 — COMPOSITION notes only, and the scoping is load-bearing.
 *
 * Every composition note names the ref it concerns. Keep that scope independent of any other
 * result text: these assertions pin queue composition, not the complete staging-result contract.
 */
function compositionNotes(result: string): string[] {
    return result.split("\n").filter((line: string) => /^Note: .*msg\d{4}/.test(line))
}

function makeConfig(overrides: any = {}): any {
    return {
        manageNotification: "detailed",
        manageNotificationType: "chat",
        protectedFilePatterns: [],
        protectedUserMessages: true,
        // CP-ctx-067 Part A: the pre-Part-A hard-wired relations, through the shared fixture.
        ...LEGACY_MANAGED_PROTECTION,
        compactionAuto: false,
        contextAwareness: {
            enabled: true,
            stepProtection: 0,
            promotion: { enabled: true },
            ...overrides.contextAwareness,
        },
        tools: {
            settings: { protectedTools: ["task", "write", "edit", "question"] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: ["task"] },
            prune: { permission: "allow" },
            ...overrides.tools,
        },
        stepProtection: { enabled: false, steps: 4 },
        commands: { enabled: true, protectedTools: [] },
        ...overrides,
    }
}

function text(value: string): any {
    return { type: "text", text: value }
}

function toolPart(
    callID: string,
    tool = "read",
    output = "TOOL OUTPUT ".repeat(120),
    input: any = { filePath: `${callID}.txt` },
): any {
    return {
        type: "tool",
        callID,
        tool,
        state: { status: "completed", input, output },
    }
}

function userMessage(): any {
    return {
        info: {
            id: "u1",
            sessionID: "ses_tool_staging",
            role: "user",
            agent: "test-agent",
            model: { providerID: "test", modelID: "test-model" },
            time: { created: 100 },
            variant: "test",
        },
        parts: [text("manage this")],
    }
}

function assistantMessage(parts: any[], id = "a1", created = 200): any {
    return {
        info: {
            id,
            sessionID: "ses_tool_staging",
            role: "assistant",
            providerID: TEST_ORDINARY_READING.providerId,
            modelID: TEST_ORDINARY_READING.modelId,
            time: { created },
        },
        parts,
    }
}

function makeState(callID = "call_read01aaaa", ref = "msg0001-read01", tool = "read"): any {
    const state = createSessionState()
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.lastTokenCount = 800
    state.contextAwareness.lastTokenCountProvenance = "measured"
    state.contextAwareness.lastUsagePct = 80
    state.contextAwareness.usableCapacity = 1_000
    state.modelContextLimit = 1_000
    state.modelInputLimit = 1_000
    state.manageableIdMap.set(ref, callID)
    state.manageableIdMapFrozen = true
    state.toolParameters.set(callID, {
        tool,
        parameters: { filePath: `${callID}.txt` },
        status: "completed",
        step: 0,
        tokenCount: 200,
    })
    return state
}

function addManageable(state: any, callID: string, ref: string, tool = "read"): void {
    state.manageableIdMap.set(ref, callID)
    state.toolParameters.set(callID, {
        tool,
        parameters: { filePath: `${callID}.txt` },
        status: "completed",
        step: 0,
        tokenCount: 200,
    })
}

function makeClient(messages: any[], capture: { prompts: string[] }): any {
    return {
        session: {
            messages: async () => ({ data: messages }),
            prompt: async (req: any) => {
                capture.prompts.push(req.body.parts[0].text)
            },
        },
        tui: { showToast: async () => {} },
    }
}

function context(state: any, client: any, config: any): any {
    return {
        client,
        config,
        workingDirectory: "",
        logger: noopLogger,
        getState: () => state,
    }
}

function rendered(state: any, messages: any[], config: any): string {
    const copy = structuredClone(messages)
    applyManagement(state, noopLogger, config, copy)
    return JSON.stringify(copy)
}

async function runPrune(state: any, messages: any[], config = makeConfig(), ref = "msg0001-read01") {
    const capture = { prompts: [] as string[] }
    const client = makeClient(messages, capture)
    const result = await executePruneOperation(
        context(state, client, config),
        // `messageID` is required since staging began resolving its own §2.14 authored
        // position (`resolveAuthoredKey(messages, toolCtx.messageID, …)`). Empty is the
        // faithful value here: no message resolves, so the scan returns null and the intent
        // carries no authored key — legitimate under Strain-1, which makes the key optional
        // at the intent and required only at bind.
        { sessionID: null as any, messageID: "" },
        [ref],
        "noise",
        "Prune",
    )
    return { result, capture }
}

async function runRegisteredPrune(
    state: any,
    messages: any[],
    args: any,
    config = makeConfig(),
) {
    const capture = { prompts: [] as string[] }
    const tool = createPruneTool(context(state, makeClient(messages, capture), config)) as any
    const result = await tool.execute(args, // `messageID` is required since staging began resolving its own §2.14 authored
        // position (`resolveAuthoredKey(messages, toolCtx.messageID, …)`). Empty is the
        // faithful value here: no message resolves, so the scan returns null and the intent
        // carries no authored key — legitimate under Strain-1, which makes the key optional
        // at the intent and required only at bind.
        { sessionID: null as any, messageID: "" })
    return { result, capture }
}

async function runDistill(
    state: any,
    messages: any[],
    config = makeConfig(),
    ref = "msg0001-read01",
) {
    const capture = { prompts: [] as string[] }
    const client = makeClient(messages, capture)
    const tool = createDistillTool(context(state, client, config)) as any
    const result = await tool.execute(
        { targets: [{ id: ref, distillation: "short core" }] },
        // `messageID` is required since staging began resolving its own §2.14 authored
        // position (`resolveAuthoredKey(messages, toolCtx.messageID, …)`). Empty is the
        // faithful value here: no message resolves, so the scan returns null and the intent
        // carries no authored key — legitimate under Strain-1, which makes the key optional
        // at the intent and required only at bind.
        { sessionID: null as any, messageID: "" },
    )
    return { result, capture }
}

async function runCompress(
    state: any,
    messages: any[],
    config = makeConfig(),
    args: any = {
        topic: "Range Summary",
        content: { startId: "msg0001", endId: "msg0002", summary: "short summary" },
    },
    preserve?: string[],
) {
    assignMessageRefs(state, messages)
    const capture = { prompts: [] as string[] }
    const client = makeClient(messages, capture)
    const tool = createCompressTool(context(state, client, config)) as any
    const result = await tool.execute(
        preserve === undefined ? args : { ...args, preserve },
        { sessionID: null as any, ask: async () => {} },
    )
    return { result, capture }
}

async function runExecute(state: any, messages: any[], config = makeConfig()) {
    acceptExecutionReading(state, messages)
    const capture = { prompts: [] as string[] }
    const client = makeClient(messages, capture)
    const tool = createExecuteTool(context(state, client, config)) as any
    // Actual owner metadata establishes alias-scoped currency. Missing part IDs still exercise
    // the intended CB-3 attribution degrade, independently of that model-currency prerequisite.
    const owner = [...messages].reverse().find((message) => message.info.role === "assistant")
    const result = await tool.execute({}, { sessionID: null as any, messageID: owner?.info.id ?? "" })
    return { result, capture }
}

/** Application fixtures have one real accepted response at their latest assistant. Do this
 * only at setup; repeated applications must retain the original usage, not rewrite it from HOLD. */
function acceptExecutionReading(state: any, messages: any[]): void {
    if (state.acceptedReadingBinding) return
    state.sessionId ??= "ses_tool_staging"
    for (const message of messages) message.info.sessionID = state.sessionId
    const reading = [...messages].reverse().find((m) => m.info.role === "assistant")
    assert.ok(reading)
    reading.info.tokens ??= { input: state.contextAwareness.lastTokenCount - 1,
        output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
    establishTestAcceptedReading(state, reading)
}

function compressMessages(
    firstTools: any | any[] = toolPart("call_read01aaaa", "read", "ORIGINAL OUTPUT ".repeat(200)),
): any[] {
    const toolParts = Array.isArray(firstTools) ? firstTools : [firstTools]
    return [
        userMessage(),
        assistantMessage([text("first range message"), ...toolParts], "a1", 200),
        assistantMessage([text("second range message")], "a2", 300),
    ]
}

describe("CP-ctx-073: all staging families retain quantities without floor advice", () => {
    for (const mode of ["optimize", "cyclic", "compact"] as const) {
        for (const family of ["prune", "extract-distill", "compress"] as const) {
            it(`${mode}: ${family} operation relief and exact shared queue projection`, async () => {
                const state = makeState()
                state.resolvedMode = mode
                const config = makeConfig()
                const messages = compressMessages()
                const { result } = family === "prune"
                    ? await runPrune(state, messages, config)
                    : family === "extract-distill"
                      ? await runDistill(state, messages, config)
                      : await runCompress(state, messages, config)
                assert.equal(state.stagedOps.length, 1, "the real tool staged")
                const planned = countedQueueTotal(state, messages)
                const after = Math.max(0, 800 - planned)
                assert.deepEqual(result.split("\n").filter((line: string) =>
                    /^(Queue:|Projected after execution:|Currently:)/.test(line)), [
                    `Queue: 1 operation, ~${formatSignedTopologyTokens(planned)} planned.`,
                    `Projected after execution: ~${Math.round(after / 10)}% (~${formatTopologyTokens(1000 - after)} before model input limit) — currently ~80%.`,
                ])
                assert.match(result, /Planned reduction: ~/)
                assert.doesNotMatch(result, /over-management floor|over-managed|Trim or proceed/)
            })
        }
    }
})

describe("prune tool staging", () => {
    it("queues validated prune decisions without changing rendered context or arming baselines", async () => {
        const state = makeState()
        const config = makeConfig()
        const messages = [userMessage(), assistantMessage([toolPart("call_read01aaaa")])]
        const before = rendered(state, messages, config)

        const { result, capture } = await runPrune(state, messages, config)

        assert.equal(state.stagedOps.length, 1)
        assert.equal(state.stagedOps[0].tool, "prune")
        assert.deepEqual((state.stagedOps[0] as any).callIDs, ["call_read01aaaa"])
        assert.equal(state.outputAuthority.outputs.revisions["call_read01aaaa"], undefined)
        assert.equal(rendered(state, messages, config), before)
        assert.equal(state.contextAwareness.postManagementBaseline, null)
        assert.equal(state.phaseHadManagementTool, false)
        assert.equal(state.lastManagementSucceeded, true)
        assert.equal(state.managementActivityGeneration, 1)
        assert.match(result, /^Queued prune for 1 target\(s\):/)
        assert.match(result, /Queue: 1 operation, ~\d+ planned\./)
        assert.match(result, /Projected after execution:/)
        assert.doesNotMatch(result, /Pruned 1|tokens saved|Context management complete/)
        assert.match(capture.prompts[0], /Queued prune/)
        assert.doesNotMatch(capture.prompts[0], /Pruning|saved total|tokens saved/)
    })

    it("surfaces last-write-wins and staged-compress subsumption notes", async () => {
        const state = makeState()
        const config = makeConfig()
        const messages = [userMessage(), assistantMessage([toolPart("call_read01aaaa")])]
        stageOperation(state, {
            tool: "extract-distill",
            callID: "call_read01aaaa",
            replacementText: "prior",
            originalTokens: 100,
            replacementTokens: 10,
            plannedDelta: 90,
            origins: new Map(),
        })
        stageOperation(state, {
            tool: "compress",
            anchorMessageId: "a1",
            expandedSummary: "summary",
            consumedBlockIds: [],
            manageableToolIds: ["call_read01aaaa"],
            manageableMessageIds: ["a1"],
            preserveCallIds: [],
            outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] },
            guardCurrentTurn: true,
            newSummaryTokens: 10,
            liveRemoved: 100,
            plannedDelta: 90,
            origins: new Map(),
        })

        const { result } = await runPrune(state, messages, config)

        assert.match(result, /Replaced the previously queued extract-distill operation for msg0001-read01\./)
        // CP-ctx-057 C2.4 — the reverse-order ordinary PRUNE note is deleted: the queued range
        // removes the target anyway, so the note reported an outcome with no consequence. The
        // replacement line asserted above is the precondition that keeps this silence
        // attributable to the formatter rather than to a call that never staged.
        assert.deepEqual(compositionNotes(result), [])
        assert.equal(state.stagedOps.some((op: any) => op.tool === "extract-distill"), false)
        assert.equal(state.stagedOps.some((op: any) => op.tool === "compress"), true)
        assert.equal(state.stagedOps.some((op: any) => op.tool === "prune"), true)
    })

    it("rejects invalid, protected, and empty prune requests at queue time", async () => {
        const state = makeState("call-task", "msg0001-task01", "task")
        const config = makeConfig()
        const messages = [userMessage(), assistantMessage([toolPart("call-task", "task")])]

        // Each ref now rejects for ITS OWN cause. The former matcher was `/Invalid refs/` on
        // both calls - the batch verdict 4.15.6 removes - so it could not tell an
        // unresolvable ref from a protected one and would have passed unchanged had the tool
        // confused them. Asserting the two distinct causes is what makes this discriminating
        // rather than a bare "did it refuse".
        //
        // CP-ctx-047 step 6 (Block 7 / E-09): the identity cause dropped its "check the compound
        // ref against <manageable-outputs>" destination clause with the list. The DISCRIMINATION
        // this test exists for is untouched — it still asserts the full new sentence, and still
        // contrasts it against the protected cause below, so confusing the two causes still fails
        // here.
        await assert.rejects(
            () => runPrune(state, messages, config, "missing-ref"),
            (e: Error) =>
                e.message.includes(
                    "missing-ref: no matching tool output.",
                ),
        )
        await assert.rejects(
            () => runPrune(state, messages, config, "msg0001-task01"),
            (e: Error) =>
                e.message.includes(
                    "msg0001-task01: protected — run `icm-cmd promote msg0001-task01` first.",
                ),
        )
        await assert.rejects(
            () =>
                executePruneOperation(
                    context(state, makeClient(messages, { prompts: [] }), config),
                    // `messageID` is required since staging began resolving its own §2.14 authored
        // position (`resolveAuthoredKey(messages, toolCtx.messageID, …)`). Empty is the
        // faithful value here: no message resolves, so the scan returns null and the intent
        // carries no authored key — legitimate under Strain-1, which makes the key optional
        // at the intent and required only at bind.
        { sessionID: null as any, messageID: "" },
                    [],
                    "noise",
                    "Prune",
                ),
            /No IDs provided/,
        )
        assert.equal(state.stagedOps.length, 0)
    })
})

describe("extract-distill tool staging", () => {
    it("queues one operation per successful target without changing rendered context", async () => {
        const state = makeState()
        const config = makeConfig()
        const messages = [
            userMessage(),
            assistantMessage([toolPart("call_read01aaaa", "read", "ORIGINAL CONTENT ".repeat(200))]),
        ]
        const before = rendered(state, messages, config)

        const { result, capture } = await runDistill(state, messages, config)

        assert.equal(state.stagedOps.length, 1)
        assert.equal(state.stagedOps[0].tool, "extract-distill")
        assert.equal((state.stagedOps[0] as any).callID, "call_read01aaaa")
        assert.match((state.stagedOps[0] as any).replacementText, /\[extract-distill output\]/)
        assert.equal(state.outputAuthority.outputs.revisions["call_read01aaaa"], undefined)
        assert.deepEqual(state.outputAuthority.outputs.revisions, {}, "no replacement authority before execution")
        assert.equal(rendered(state, messages, config), before)
        assert.equal(state.contextAwareness.postManagementBaseline, null)
        assert.equal(state.phaseHadManagementTool, false)
        assert.match(result, /^Queued extract-distill for 1 target\(s\):/)
        assert.match(result, /Queue: 1 operation, ~\d+ planned\./)
        assert.match(result, /Projected after execution:/)
        assert.doesNotMatch(result, /Extract-distill applied|Applied:|Context:/)
        assert.match(capture.prompts[0], /Queued extract-distill/)
        assert.doesNotMatch(capture.prompts[0], /Extract-distilling|saved total|tokens saved/)
    })

    it("surfaces last-write-wins and staged-compress subsumption notes", async () => {
        const state = makeState()
        const config = makeConfig()
        const messages = [
            userMessage(),
            assistantMessage([toolPart("call_read01aaaa", "read", "ORIGINAL CONTENT ".repeat(200))]),
        ]
        stageOperation(state, {
            tool: "prune",
            callIDs: ["call_read01aaaa"],
            plannedDelta: 90,
            origins: new Map(),
        })
        stageOperation(state, {
            tool: "compress",
            anchorMessageId: "a1",
            expandedSummary: "summary",
            consumedBlockIds: [],
            manageableToolIds: ["call_read01aaaa"],
            manageableMessageIds: ["a1"],
            preserveCallIds: [],
            outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] },
            guardCurrentTurn: true,
            newSummaryTokens: 10,
            liveRemoved: 100,
            plannedDelta: 90,
            origins: new Map(),
        })

        const { result } = await runDistill(state, messages, config)

        assert.match(result, /Replaced the previously queued prune operation for msg0001-read01\./)
        // CP-ctx-057 C2.4 rewrite, pinned by FULL EQUALITY over the whole note set. The old
        // assertion was a two-fragment partial match on prose shared with the prune note, so it
        // would have survived the rewrite it exists to detect; asserting the ARRAY also pins
        // that no second note appeared.
        assert.deepEqual(
            compositionNotes(result),
            [
                "Note: a queued compression removes msg0001-read01, including its queued extract-distill result.",
            ],
        )
        assert.equal(state.stagedOps.some((op: any) => op.tool === "prune"), false)
        assert.equal(state.stagedOps.some((op: any) => op.tool === "compress"), true)
        assert.equal(state.stagedOps.some((op: any) => op.tool === "extract-distill"), true)
    })

    it("reports the existing projection without an over-management advisory", async () => {
        const state = makeState()
        state.contextAwareness.lastTokenCount = 800
        const config = makeConfig()
        const messages = [
            userMessage(),
            assistantMessage([toolPart("call_read01aaaa", "read", "ORIGINAL CONTENT ".repeat(200))]),
        ]

        const { result } = await runDistill(state, messages, config)

        assert.match(result, /Projected after execution:/)
        assert.doesNotMatch(result, /over-management floor|over-managed|Trim or proceed/)
    })

    it("surfaces extract-distill validation failures at queue time", async () => {
        const state = makeState("call-task", "msg0001-task01", "task")
        const config = makeConfig()
        const messages = [userMessage(), assistantMessage([toolPart("call-task", "task")])]
        const capture = { prompts: [] as string[] }
        const tool = createDistillTool(context(state, makeClient(messages, capture), config)) as any

        // CP-ctx-087 C7: a call whose every target fails throws, as prune's does.
        await assert.rejects(
            () => tool.execute(
                { targets: [{ id: "missing-ref", distillation: "short" }] },
                // `messageID` is required since staging began resolving its own §2.14 authored
                // position (`resolveAuthoredKey(messages, toolCtx.messageID, …)`). Empty is the
                // faithful value here: no message resolves, so the scan returns null and the intent
                // carries no authored key — legitimate under Strain-1, which makes the key optional
                // at the intent and required only at bind.
                { sessionID: null as any, messageID: "" },
            ),
            /Extract-distill failed for all targets:/,
        )
        assert.equal(state.stagedOps.length, 0)

        await assert.rejects(
            () => tool.execute({ targets: [] }, // `messageID` is required since staging began resolving its own §2.14 authored
        // position (`resolveAuthoredKey(messages, toolCtx.messageID, …)`). Empty is the
        // faithful value here: no message resolves, so the scan returns null and the intent
        // carries no authored key — legitimate under Strain-1, which makes the key optional
        // at the intent and required only at bind.
        { sessionID: null as any, messageID: "" }),
            /Missing targets/,
        )

        await assert.rejects(
            () => runDistill(state, messages, config, "msg0001-task01"),
            /Extract-distill failed for all targets:/,
        )
        assert.equal(state.stagedOps.length, 0)
        assert.deepEqual(state.outputAuthority.outputs.revisions, {}, "no replacement authority")
        assert.deepEqual(state.outputAuthority.records, [], "no compression authority")
    })
})

describe("compress tool staging", () => {
    it("queues validated compress decisions without changing rendered context or arming baselines", async () => {
        const state = makeState()
        const config = makeConfig()
        const messages = compressMessages()
        const before = rendered(state, messages, config)

        const { result, capture } = await runCompress(state, messages, config)

        assert.equal(state.stagedOps.length, 1)
        assert.equal(state.stagedOps[0].tool, "compress")
        const op = state.stagedOps[0] as any
        assert.equal(op.anchorMessageId, "a1")
        assert.equal(op.expandedSummary, "short summary")
        assert.deepEqual(op.consumedBlockIds, [])
        assert.deepEqual(op.manageableToolIds, ["call_read01aaaa"])
        assert.deepEqual(op.manageableMessageIds, ["a1", "a2"])
        assert.equal(op.newSummaryTokens > countTokens(op.expandedSummary), true)
        assert.equal(op.plannedDelta, op.liveRemoved - op.newSummaryTokens)
        assert.equal(state.compressSummaries.length, 0)
        assert.equal(state.outputAuthority.outputs.revisions["call_read01aaaa"], undefined)
        assert.equal(Object.hasOwn(state.manage, "messageIds"), false)
        assert.equal(rendered(state, messages, config), before)
        assert.equal(state.contextAwareness.postManagementBaseline, null)
        assert.equal(state.phaseHadManagementTool, false)
        assert.equal(state.lastManagementSucceeded, true)
        assert.equal(state.managementActivityGeneration, 1)
        assert.match(result, /^Queued compress for message range msg0001 to msg0002:/)
        assert.match(result, /Planned reduction: ~\d+/)
        assert.match(result, /Queue: 1 operation, ~\d+ planned\./)
        assert.match(result, /Projected after execution:/)
        assert.doesNotMatch(result, /Compressed \d+ messages|Context:/)
        assert.match(capture.prompts[0], /Queued compress/)
        assert.doesNotMatch(capture.prompts[0], /Compressing|saved total|tokens saved|condensed/)
    })

    it("values a staged distill IN RANGE at the committed form, without mutating live state", async () => {
        const state = makeState()
        const config = makeConfig()
        const rawOutput = "ORIGINAL OUTPUT ".repeat(200)
        const messages = compressMessages(toolPart("call_read01aaaa", "read", rawOutput))
        const replacement = "[extract-distill output]\n\nDistilled:\nshort"
        stageOperation(state, {
            tool: "extract-distill",
            callID: "call_read01aaaa",
            replacementText: replacement,
            originalTokens: countTokens(rawOutput),
            replacementTokens: countTokens(replacement),
            plannedDelta: countTokens(rawOutput) - countTokens(replacement),
            origins: new Map(),
        })

        await runCompress(state, messages, config)

        const compressOp = state.stagedOps.find((op: any) => op.tool === "compress") as any
        assert.ok(compressOp)
        // Gate C re-audit 3 INVERTED THIS ASSERTION. `call-read`'s parent is inside the compress
        // range, so its staged replacement can never render — the message leaves whole. Pricing
        // that stub was the C3-B2 defect; the compress now prices the committed raw output.
        assert.ok(
            compressOp.liveRemoved >= countTokens(rawOutput),
            "the raw output is valued, not a stub that will never exist",
        )
        assert.equal(state.outputAuthority.outputs.revisions["call_read01aaaa"], undefined, "estimate does not create authority")
        assert.equal(
            Object.keys(state.outputAuthority.outputs.revisions).length,
            0,
            "estimate does not create replacement authority",
        )
    })

    it("surfaces rule 2 staged prune/distill subsumption notes", async () => {
        const state = makeState()
        addManageable(state, "call_otherraaa", "msg0001-otherr")
        const config = makeConfig()
        const messages = compressMessages([
            toolPart("call_read01aaaa", "read", "ORIGINAL OUTPUT ".repeat(200)),
            toolPart("call_otherraaa", "read", "OTHER OUTPUT ".repeat(200)),
        ] as any)
        stageOperation(state, {
            tool: "extract-distill",
            callID: "call_read01aaaa",
            replacementText: "[extract-distill output]\n\nDistilled:\nshort",
            originalTokens: 100,
            replacementTokens: 10,
            plannedDelta: 90,
            origins: new Map(),
        })
        stageOperation(state, {
            tool: "prune",
            callIDs: ["call_otherraaa"],
            plannedDelta: 90,
            origins: new Map(),
        })

        const { result } = await runCompress(state, messages, config)

        // CP-ctx-057 C2.4 — the extract-distill note is rewritten as a fact; the prune note is
        // DELETED. Asserting the whole note array pins both at once: the surviving text, and
        // the silence where `msg0001-otherr`'s prune note used to be. Two separate matchers
        // could not have shown the deletion.
        assert.deepEqual(
            compositionNotes(result),
            ["Note: the range removes msg0001-read01, including its queued extract-distill result."],
        )
    })

    it("surfaces rule 3 concert and rule 8 preserved-prune notes", async () => {
        const state = makeState()
        addManageable(state, "call_otherraaa", "msg0001-otherr")
        const config = makeConfig()
        const messages = compressMessages([
            toolPart("call_read01aaaa", "read", "ORIGINAL OUTPUT ".repeat(200)),
            toolPart("call_otherraaa", "read", "OTHER OUTPUT ".repeat(200)),
        ] as any)
        stageOperation(state, {
            tool: "extract-distill",
            callID: "call_read01aaaa",
            replacementText: "[extract-distill output]\n\nDistilled:\nshort",
            originalTokens: 100,
            replacementTokens: 10,
            plannedDelta: 90,
            origins: new Map(),
        })
        stageOperation(state, {
            tool: "prune",
            callIDs: ["call_otherraaa"],
            plannedDelta: 90,
            origins: new Map(),
        })

        const { result } = await runCompress(state, messages, config, undefined, [
            "msg0001-read01",
            "msg0001-otherr",
        ])

        // CP-ctx-057 C2.4 — the preserved+extract-distill note is DELETED (a distilled output
        // riding alongside the summary is exactly what the agent asked for by preserving it),
        // and the preserved+prune note is rewritten as a fact in the C2.3 grammar.
        assert.deepEqual(
            compositionNotes(result),
            ["Note: msg0001-otherr is in `preserve` and queued for prune; it remains as a removal stub."],
        )
        // Both old notes began "preserved…" rather than "Note:", so the filter above could not
        // by itself show the deleted one is gone. This is the assertion that does.
        assert.doesNotMatch(result, /^preserved/m, result)
    })

    it("rejects overlapping staged compress ranges with queue-clear guidance", async () => {
        const state = makeState()
        const config = makeConfig()
        const messages = compressMessages()
        stageOperation(state, {
            tool: "compress",
            anchorMessageId: "a1",
            expandedSummary: "prior summary",
            consumedBlockIds: [],
            manageableToolIds: [],
            manageableMessageIds: ["a1"],
            preserveCallIds: [],
            outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] },
            guardCurrentTurn: true,
            newSummaryTokens: 10,
            liveRemoved: 100,
            plannedDelta: 90,
            origins: new Map(),
        })

        await assert.rejects(
            () => runCompress(state, messages, config),
            /Overlaps a queued compress range.*icm-cmd queue-clear compress/,
        )
        assert.equal(state.stagedOps.length, 1, "overlap rejection does not stage a new op")
    })

    it("surfaces compress validation failures at queue time", async () => {
        const state = makeState("call-task", "msg0001-task01", "task")
        const config = makeConfig()
        const protectedMessages = compressMessages(toolPart("call-task", "task", "protected"))
        await assert.rejects(
            () =>
                runCompress(state, protectedMessages, config, {
                    topic: "Protected Range",
                    content: { startId: "msg0001", endId: "msg0001", summary: "summary" },
                }),
            /Nothing to compress in range/,
        )

        const badPlaceholderState = makeState()
        const messages = compressMessages()
        await assert.rejects(
            () =>
                runCompress(badPlaceholderState, messages, config, {
                    topic: "Bad Placeholder",
                    content: { startId: "msg0001", endId: "msg0002", summary: "bad (b99)" },
                }),
            // RE-PINNED by CP-ctx-063 C3. `(b99)` is both nonexistent and out of range, so arms
            // f and g BOTH fire and this refusal renders through the multi-issue framed path.
            /your summary carries blocks that do not exist in this conversation|your summary carries blocks outside the selected range/,
        )
        assert.equal(state.stagedOps.length, 0)
        assert.equal(badPlaceholderState.stagedOps.length, 0)
    })

    it("§9.3 Lane 3 item 3(a) PRODUCER SEAM — compound preserve real-stages preserveCallIds, and the shared derivation run against the REAL staged operation yields an inert, VALID candidate with the retained parent and preserveEvidence", async () => {
        const state = makeState()
        const config = makeConfig()
        const messages = compressMessages()

        await runCompress(state, messages, config, undefined, ["msg0001-read01"])

        const op = state.stagedOps[0] as any
        assert.deepEqual(op.preserveCallIds, ["call_read01aaaa"])
        assert.deepEqual(op.manageableMessageIds, ["a2"])

        const raw = buildRawMessageIndex(messages)
        const candidate = deriveOutputAuthorityCandidate(raw, op)
        assert.equal(candidate.valid, true)
        if (candidate.valid) {
            assert.deepEqual(candidate.topology.retainedMessageIds, ["a1"])
            assert.deepEqual(candidate.topology.preserveEvidence, [
                { callId: "call_read01aaaa", parentMessageId: "a1", reason: "authored-preserve" },
            ])
            assert.deepEqual(
                candidate.topology.outputEffects,
                [],
                "the preserved call itself carries no output effect",
            )
        }
    })

    it("§9.3 Lane 3 item 3(b) PRODUCER SEAM — mixed message-ref + compound preserve on the SAME parent: real-staged fields derive selected+retained via the compound ref, while the message ref still suppresses EVERY sibling output effect (DD-U1 Option A)", async () => {
        const state = makeState()
        const config = makeConfig()
        const messages = compressMessages([
            toolPart("call_read01aaaa", "read", "CALL X OUTPUT ".repeat(50)),
            toolPart("call-y", "read", "CALL Y OUTPUT ".repeat(50)),
        ] as any)

        await runCompress(state, messages, config, undefined, ["msg0001", "msg0001-read01"])

        const op = state.stagedOps[0] as any
        assert.deepEqual(op.preserveCallIds, ["call_read01aaaa"])
        assert.deepEqual(op.outputAuthorityEvidence.messagePreserveIds, ["a1"])
        assert.deepEqual(op.manageableMessageIds, ["a2"])
        assert.deepEqual(
            op.manageableToolIds,
            [],
            "Lane 6 enforces Option A at staging too: no sibling receives a body effect under whole-message preservation",
        )

        const raw = buildRawMessageIndex(messages)
        const candidate = deriveOutputAuthorityCandidate(raw, op)
        assert.equal(candidate.valid, true)
        if (candidate.valid) {
            assert.deepEqual(candidate.topology.retainedMessageIds, ["a1"])
            assert.deepEqual(candidate.topology.preserveEvidence, [
                { callId: "call_read01aaaa", parentMessageId: "a1", reason: "authored-preserve" },
            ])
            assert.deepEqual(
                candidate.topology.outputEffects,
                [],
                "call-y's would-be surviving-revision is suppressed by Option A",
            )
        }
    })

    it("§9.3 Lane 3 item 3(c) PRODUCER SEAM — a configured-protected occurrence (task) plus an eligible sibling: real-staged fields derive an external-only parent basis straight from compress.ts's own classification", async () => {
        const state = makeState()
        const config = makeConfig()
        const messages = compressMessages([
            toolPart("call-task", "task", "TASK OUTPUT ".repeat(50)),
            toolPart("call_read01aaaa", "read", "READ OUTPUT ".repeat(50)),
        ] as any)

        await runCompress(state, messages, config)

        const op = state.stagedOps[0] as any
        assert.deepEqual(op.manageableMessageIds, ["a2"])
        assert.deepEqual(op.manageableToolIds, ["call_read01aaaa"])
        assert.deepEqual(op.outputAuthorityEvidence.externalBases, [
            { parentMessageId: "a1", parentBases: ["configured-protection"] },
        ])

        const raw = buildRawMessageIndex(messages)
        const candidate = deriveOutputAuthorityCandidate(raw, op)
        assert.equal(candidate.valid, true)
        if (candidate.valid) {
            assert.ok(
                !candidate.topology.selectedSourceMessageIds.includes("a1"),
                "a1 stays outside selection — survival is solely external, never a removal/retention claim",
            )
            assert.deepEqual(candidate.topology.outputEffects, [
                {
                    callId: "call_read01aaaa",
                    parentMessageId: "a1",
                    disposition: "surviving-revision",
                    parentBases: ["configured-protection"],
                },
            ])
        }
    })
})

describe("execute-management tool", () => {
    function stagedExecuteFixture(): { state: any; messages: any[]; config: any } {
        const state = makeState("call-prune", "msg0001-prune", "read")
        addManageable(state, "call-distill", "msg0001-distl", "read")
        addManageable(state, "call-compress", "msg0001-compr", "read")
        state.contextAwareness.lastTokenCount = 1_000
        state.contextAwareness.lastUsagePct = 50
        state.modelContextLimit = 2_000
        state.modelInputLimit = 2_000
        state.contextAwareness.usableCapacity = 2_000
        state.stats.totalManageTokens = 5
        state.stats.manageTokenCounter = 7
        seedCurrentLegacyBlocks(state, [
            { blockId: 2, anchorMessageId: "old-anchor", summary: "old summary" },
        ])
        stageOperation(state, {
            tool: "prune",
            callIDs: ["call-prune"],
            plannedDelta: 100,
            origins: new Map(),
        })
        stageOperation(state, {
            tool: "extract-distill",
            callID: "call-distill",
            replacementText: "distilled replacement",
            originalTokens: 200,
            replacementTokens: 20,
            plannedDelta: 180,
            origins: new Map(),
        })
        // ⚠ FIXTURE PREMISE, RE-DERIVED (CP-ctx-058 §5.3 step 4). `newSummaryTokens: 10` over an
        // `expandedSummary` of `"compressed summary"` was a state live staging cannot produce:
        // `compress.ts:774–808` derives that figure by counting
        // `addCompressedBlockHeader(…, expandedSummary)`, which this session's counters value at
        // `EXECUTE_FIXTURE_SUMMARY_TOKENS`. The 14-token gap was invisible until an apply
        // denominated itself in the bytes it commits, at which point this fixture reported the
        // correction as its own arithmetic and armed the baseline 14 tokens high.
        //
        // The declared figures are now COMPUTED from the committed form, in both currencies, and
        // `plannedDelta` — the quantity every total below is built from — is preserved exactly by
        // deriving `liveRemoved` from it. Only the compress's own per-operation before/after line
        // items move; every total, the baseline and the percentages are unchanged.
        const committedSummary = addCompressedBlockHeader(
            EXECUTE_FIXTURE_BLOCK_ID,
            EXECUTE_FIXTURE_SUMMARY,
        )
        const ordinarySummaryTokens = countBody(activeOrdinaryCounter(state), committedSummary)
        const legacySummaryTokens = countBody(state.ordinaryCounters.legacy, committedSummary)
        assert.equal(
            ordinarySummaryTokens,
            EXECUTE_FIXTURE_SUMMARY_TOKENS,
            "PREMISE: the committed summary's ordinary cost is the literal the expectations below use",
        )
        assert.equal(
            legacySummaryTokens,
            EXECUTE_FIXTURE_SUMMARY_TOKENS,
            "PREMISE: and this fixture's two currencies agree, so one literal serves both",
        )
        stageOperation(state, {
            tool: "compress",
            anchorMessageId: "a-range",
            expandedSummary: EXECUTE_FIXTURE_SUMMARY,
            consumedBlockIds: [],
            manageableToolIds: ["call-compress"],
            manageableMessageIds: ["a-range"],
            preserveCallIds: [],
            outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] },
            guardCurrentTurn: true,
            newSummaryTokens: ordinarySummaryTokens,
            liveRemoved: ordinarySummaryTokens + EXECUTE_FIXTURE_COMPRESS_DELTA,
            plannedDelta: EXECUTE_FIXTURE_COMPRESS_DELTA,
            origins: new Map(),
        })
        const messages = [
            assistantMessage([text("old block anchor")], "old-anchor", 50),
            userMessage(),
            assistantMessage(
                [
                    toolPart("call-prune", "read", "PRUNE OUTPUT ".repeat(120)),
                    toolPart("call-distill", "read", "DISTILL OUTPUT ".repeat(120)),
                ],
                "a-direct",
                200,
            ),
            assistantMessage([toolPart("call-compress", "read", "COMPRESS OUTPUT ".repeat(120))], "a-range", 300),
            assistantMessage([toolPart("call-execute", "execute-management", "")], "execute-step", 400),
        ]
        // The guard debits a provider-reading scope, not an invented scalar with no reading.
        // Put the fixture's 1,000-token accepted basis at the actual execution message.
        messages.at(-1)!.info.tokens = { input: 999, output: 1, cache: { read: 0, write: 0 } }
        acceptExecutionReading(state, messages)
        return { state, messages, config: makeConfig() }
    }

    it("applies the queued records, folds stats once, arms the execute-step baseline, and sets pending exit", async () => {
        const { state, messages, config } = stagedExecuteFixture()
        state.turnHasUnresolvedManagementRetry = true

        const { result, capture } = await runExecute(state, messages, config)

        assert.equal(state.stagedOps.length, 0)
        assert.equal(state.stagedPrimaryTargets.size, 0)
        assert.equal(state.outputAuthority.outputs.revisions["call-prune"].revisions.at(-1).representation.kind, "prune")
        assert.equal(state.outputAuthority.outputs.revisions["call-distill"].revisions.at(-1).representation.kind, "extract-distill")
        assert.ok(state.outputAuthority.records.some((record: { kind: string }) => record.kind === "legacy-compress"), "degraded compression has journal authority")
        assert.equal(state.outputAuthority.outputs.revisions["call-distill"].revisions.at(-1).representation.text, "distilled replacement")
        assert.equal(state.compressSummaries.at(-1)?.blockId, 3, "block ID allocated at execution time")
        assert.match(state.compressSummaries.at(-1)?.summary ?? "", /<icm-id>b3<\/icm-id>/)
        assert.equal(state.stats.manageTokenCounter, 0)
        assert.equal(state.stats.totalManageTokens, 382, "initial 5 + folded (7 + 370)")
        assert.equal(state.phaseHadManagementTool, true)
        assert.equal(state.lastManagementSucceeded, true)
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
        assert.equal(state.managementActivityGeneration, 4, "three stages + one application attempt")
        assert.equal(state.executeCompletedPendingExit, true)
        assert.equal(state.contextAwareness.postManagementBaseline?.anchorMessageId, "execute-step")
        // CP065 publishes D + G - the nominal 370-token net removal. The reading is 1,000;
        // its own no-step-boundary execute input is post-reading growth (9 tokens + 4 framing).
        assert.equal(state.contextAwareness.postManagementBaseline?.baselineCount, 1_000 + 13 - 370)
        assert.equal(state.contextAwareness.lastTokenCount, 1_000 + 13 - 370)
        // CP-ctx-060 BLOCKS 27 + 18 — the model-facing result is now ONE line carrying the only
        // fact the agent cannot see: the MEASURED outcome. Asserted whole, because every deleted
        // part is a substring-adjacent hazard that `toContain` could not discriminate.
        //
        // L9-M (CP-058 × CP-060 integration) — the two figures moved from `~400 → ~30` when the
        // branches met, and the correction is CP-058's, not a regression. This is the DEGRADED
        // route (line 953 asserts journal authority), and CP-ctx-058 §5.3 step 4 exists precisely
        // to stop it reporting "the placeholder it carried … while actually committing 44"
        // (`staged-queue.ts:2694-2696`). The fixture premise above states the same quantity from
        // the other side — "the 14-token gap … Only the compress's own per-operation before/after
        // line items move; every total, the baseline and the percentages are unchanged" — and that
        // is exactly what happened: `before` and `after` each rose by 14 while `plannedDelta`
        // (414 − 44 = 370) and `totalManageTokens` (382) are untouched. CP065 independently adds
        // the 13-token priced tail to occupancy above; it does not change these nominal figures.
        //
        // NEITHER BRANCH'S SUITE COULD SEE THIS. Base and CP-058 both assert this readout with
        // `assert.match(result, /^Executed management queue — 3 operations applied…/)`, a prefix
        // regex that cannot read a number; CP-060 replaced it with whole-string equality but pinned
        // the pre-correction figures its own branch measured. The merge is the first context in
        // which a discriminating assertion meets the corrected arithmetic.
        assert.equal(result, "Executed: 3 ops, ~414 → ~44.")
        assert.ok(!result.includes("Executed management queue"), "redundant attestation gone")
        assert.ok(!result.includes("as one transformation"), "and its tail")
        assert.ok(!result.includes("×1"), "the per-tool split — a mirror of the agent's own calls")
        assert.ok(!result.includes("Session total managed"), "the proxy metric (BLOCK 18)")
        assert.ok(!result.includes("Context: "), "and the status-readout mirror")
        assert.equal(result.split("\n").length, 1, "exactly one line on the no-reset path")
        // §7 T-10's OPERATOR-CHANNEL POSITIVE follows, and is deliberately untouched: it proves
        // BLOCK 18's figure changed CHANNEL rather than being lost, and that the per-tool rows
        // still ship where the operator reads them.
        assert.match(capture.prompts[0], /Executed management queue — 3 ops:/)
        assert.match(capture.prompts[0], /prune 1 \(~100→~0\)/)
        assert.match(capture.prompts[0], /extract-distill 1 \(~200→~20\)/)
        // SUPERSEDED: `(~100→~10)`. Its duty — the per-operation before/after line item renders
        // the staged compress's own pair — is unchanged and re-pointed at the re-derived premise
        // (`24` committed, `24 + 90 = 114` removed). The totals it feeds are identical, which is
        // what `~370`/`~382` above establish.
        assert.match(capture.prompts[0], /compress 1 \(~114→~24\)/)
        // CP-ctx-094: the figure is what the application recovered as ICM credits it; with no removal guard, the
        // raw total its count was credited with.
        assert.match(capture.prompts[0], / ~370 tokens recovered; session total ~382 tokens managed\./)
        assert.doesNotMatch(capture.prompts[0], /net (removed|added)|no net change/)
    })

    // User request 2026-10-09: the operator's execute report states the approximate size of the
    // call's `continuity` addendum, which stays in context with the call. The agent-facing result
    // stays exactly as above (BLOCK 27): the agent wrote the addendum and holds it.
    async function runExecuteWithArgs(args: any) {
        const { state, messages, config } = stagedExecuteFixture()
        const capture = { prompts: [] as string[] }
        const tool = createExecuteTool(context(state, makeClient(messages, capture), config)) as any
        const result = await tool.execute(args, { sessionID: null as any, messageID: "execute-step" })
        return { state, result, capture }
    }

    it("reports the continuity addendum's approximate tokens on the operator report only", async () => {
        const continuity = "Correction to the compress summary: the fixture premise was re-derived from the committed form. ".repeat(60)
        const { state, result, capture } = await runExecuteWithArgs({ continuity })
        const expected = countBody(activeOrdinaryCounter(state), continuity)
        assert.ok(expected >= 1_000, "PREMISE: large enough to render in thousands")
        assert.equal(result, "Executed: 3 ops, ~414 → ~44.", "the agent-facing result is unchanged")
        const lines = capture.prompts[0].split("\n")
        assert.equal(lines.length, 2, "the report gains exactly one line")
        assert.match(lines[0], /^Executed management queue — 3 ops:/)
        assert.equal(lines[1], `continuity: ~${formatTokenCount(expected)}`)
        assert.match(lines[1], /^continuity: ~\d+(\.\d)?K tokens$/)
    })

    it("CONTROL: no continuity line when the addendum is absent, empty or whitespace", async () => {
        for (const args of [{}, { continuity: "" }, { continuity: "  \n\t " }]) {
            const { result, capture } = await runExecuteWithArgs(args)
            assert.equal(result, "Executed: 3 ops, ~414 → ~44.")
            assert.ok(!capture.prompts[0].includes("continuity"), `no line for ${JSON.stringify(args)}`)
            assert.equal(capture.prompts[0].split("\n").length, 1)
        }
    })

    it("a continuity count that fails omits the line and warns, without throwing", () => {
        const warnings: string[] = []
        const count = continuityTokenCount(
            { ordinaryCounterEpoch: "unresolvable" } as any,
            "some addendum",
            { warn: (message: string) => warnings.push(message) },
        )
        assert.equal(count, null)
        assert.deepEqual(warnings, ["Continuity token count unavailable; the execute report omits it"])
    })

    it("allows A-currency staging during request-B mismatch but rejects execute before fetch or mutation", async () => {
        const { state, messages, config } = stagedExecuteFixture()
        state.modelLimitsFor = {
            providerId: "provider-b",
            modelId: "model-b",
            apiModelId: "api-b",
        }
        state.sessionId = "ses_tool_staging"
        await observeTestReadingRequest(state, "execute-step", state.modelLimitsFor)
        const before = {
            stagedOps: structuredClone(state.stagedOps),
            stats: structuredClone(state.stats),
            baseline: structuredClone(state.contextAwareness.postManagementBaseline),
            persistPending: state.persistPending,
            generation: state.managementActivityGeneration,
            managedTools: Object.keys(state.outputAuthority.outputs.revisions).sort(),
        }
        let fetches = 0
        const client = makeClient(messages, { prompts: [] })
        client.session.messages = async () => {
            fetches++
            return { data: messages }
        }
        const execute = createExecuteTool(context(state, client, config)) as any

        await assert.rejects(
            execute.execute({}, { sessionID: "ses_tool_staging", messageID: "execute-step" }),
            /different model identities; queue retained/,
        )

        assert.equal(fetches, 0, "mismatch fence precedes raw fetch")
        assert.deepEqual(state.stagedOps, before.stagedOps)
        assert.deepEqual(state.stats, before.stats)
        assert.deepEqual(state.contextAwareness.postManagementBaseline, before.baseline)
        assert.equal(state.persistPending, before.persistPending)
        assert.equal(state.managementActivityGeneration, before.generation)
        assert.deepEqual(Object.keys(state.outputAuthority.outputs.revisions).sort(), before.managedTools)
    })

    it("rejects an unestablished currency before fetch and retains the queue", async () => {
        const { state, messages, config } = stagedExecuteFixture()
        state.ordinaryCounterEpoch = null
        let fetches = 0
        const client = makeClient(messages, { prompts: [] })
        client.session.messages = async () => {
            fetches++
            return { data: messages }
        }
        const execute = createExecuteTool(context(state, client, config)) as any

        await assert.rejects(
            execute.execute({}, { sessionID: "ses_tool_staging", messageID: "execute-step" }),
            /epoch is not established; queue retained/,
        )
        assert.equal(fetches, 0)
        assert.equal(state.stagedOps.length, 3)
    })

    it("rejects a persisted epoch that has no process-validated accepted reading", async () => {
        const { state, messages, config } = stagedExecuteFixture()
        state.ordinaryReadingIdentity = null
        let fetches = 0
        const client = makeClient(messages, { prompts: [] })
        client.session.messages = async () => {
            fetches++
            return { data: messages }
        }
        const execute = createExecuteTool(context(state, client, config)) as any

        await assert.rejects(
            execute.execute({}, { sessionID: "ses_tool_staging", messageID: "execute-step" }),
            /not validated in this process; queue retained/,
        )
        assert.equal(fetches, 0)
        assert.equal(state.stagedOps.length, 3)
    })

    it("retains a stale-epoch queue before fetch instead of degrading and applying it", async () => {
        const { state, messages, config } = stagedExecuteFixture()
        const modelB = {
            providerId: "provider-b",
            modelId: "model-b",
            apiModelId: "api-b",
        }
        const epochB = buildOrdinaryCounterEpoch(modelB)
        assert.ok(epochB)
        state.ordinaryCounterEpoch = epochB
        state.ordinaryReadingIdentity = modelB
        state.modelLimitsFor = modelB
        state.sessionId = "ses_tool_staging"
        const reading = messages.at(-1)!
        reading.info.providerID = modelB.providerId
        reading.info.modelID = modelB.modelId
        establishTestAcceptedReading(state, reading, modelB)
        await observeTestReadingRequest(state, "execute-step", modelB)
        const before = structuredClone(state.stagedOps)
        let fetches = 0
        const client = makeClient(messages, { prompts: [] })
        client.session.messages = async () => {
            fetches++
            return { data: messages }
        }
        const execute = createExecuteTool(context(state, client, config)) as any

        await assert.rejects(
            execute.execute({}, { sessionID: "ses_tool_staging", messageID: "execute-step" }),
            /different ordinary counter epoch; queue retained/,
        )

        assert.equal(fetches, 0, "stale-epoch fence precedes raw fetch")
        assert.deepEqual(state.stagedOps, before)
        assert.equal(state.pendingDegradeWarnings, 0)
        assert.equal(Object.keys(state.outputAuthority.outputs.revisions).length, 0)
        assert.equal(state.lastManagementSucceeded, false)
    })

    it("resets a legacy stats group before the first positive queued credit", async () => {
        const { state, messages, config } = stagedExecuteFixture()
        state.stats.counterEpoch = "legacy-unscoped"
        state.stats.manageTokenCounter = 7
        state.stats.totalManageTokens = 500

        await runExecute(state, messages, config)

        assert.equal(state.stats.counterEpoch, state.ordinaryCounterEpoch)
        assert.equal(state.stats.manageTokenCounter, 0)
        assert.equal(state.stats.totalManageTokens, 370, "old-group values were reset, not appended")
    })

    it("empty queue is a no-op with no flags, baseline, notification, or record changes", async () => {
        const state = makeState()
        const messages = [userMessage(), assistantMessage([toolPart("call-execute", "execute-management", "")], "execute-step", 400)]

        const { result, capture } = await runExecute(state, messages)

        assert.equal(result, "Queue is empty — nothing to execute.")
        assert.equal(capture.prompts.length, 0)
        assert.equal(state.executeCompletedPendingExit, false)
        assert.equal(state.phaseHadManagementTool, false)
        assert.equal(state.contextAwareness.postManagementBaseline, null)
        assert.deepEqual(state.outputAuthority.outputs.revisions, {})
        assert.equal(state.compressSummaries.length, 0)
    })

    // SUPERSEDED 2026-08-24 (CP-038 §4.7 obligation 3, 1d) — the execute-tool-level
    // analogue of staged-queue.test.ts's transactional supersession. `applyStagedQueue` no
    // longer settles a partial prefix, so the two assertions that pinned CP-042's
    // partially-applied state now pin the opposite. Everything obligation 3 requires to
    // SURVIVE is unchanged below and still passes: exact error identity, retry marked,
    // prior `phaseHadManagementTool`, the shared stay-open transition, untouched cycle and
    // capacity evidence, and no baseline armed.
    it("surfaces the exact original replay error and applies nothing", async () => {
        const { state, messages, config } = stagedExecuteFixture()
        state.contextAwareness.managementCycleCount = 2
        state.capacityManagementOccurred = false
        state.executeCompletedPendingExit = false
        const sentinel = new Error("explicit replay sentinel")
        let firstIterator = true
        state.outputAuthority.records = new Proxy(state.outputAuthority.records, {
            get(target, property, receiver) {
                if (property === "map" && firstIterator) {
                    firstIterator = false
                    throw sentinel
                }
                return Reflect.get(target, property, receiver)
            },
        })

        let caught: unknown
        try {
            await runExecute(state, messages, config)
        } catch (error) {
            caught = error
        }

        assert.equal(caught, sentinel)
        assert.equal(
            state.outputAuthority.outputs.revisions["call-prune"],
            undefined,
            "no partial prefix — computation aborted before any live mutation",
        )
        assert.equal(state.outputAuthority.outputs.revisions["call-distill"], undefined)
        assert.deepEqual(state.outputAuthority.outputs.revisions, {})
        assert.equal(state.compressSummaries.length, 1, "no block allocated")
        assert.equal(
            state.stagedOps.length,
            3,
            "the whole queue is retained and remains retryable, including the failed op",
        )
        assert.equal(state.lastManagementSucceeded, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, true)
        assert.equal(state.phaseHadManagementTool, false)
        assert.equal(state.stats.manageTokenCounter, 7, "no settlement event, so nothing folded")
        assert.equal(state.stats.totalManageTokens, 5)
        assert.equal(state.cooldownPending, false)
        assert.equal(state.turnBoundaryExit, false)
        assert.equal(state.executeCompletedPendingExit, false)
        assert.equal(state.contextAwareness.managementCycleCount, 2)
        assert.equal(state.capacityManagementOccurred, false)
        assert.equal(state.contextAwareness.postManagementBaseline, null)
    })

    it("Lane 6 installs canonical records without transient candidate fields", async () => {
        // The installed graph, not a persisted copy: this harness's commit double writes nothing
        // (tests/kernel-tool-context.ts). Persistence through Core belongs to the records-bridge
        // suites (host-v2-tool-bridge).
        const { state, messages, config } = stagedExecuteFixture()

        await runExecute(state, messages, config)

        assert.equal(state.stagedOps.length, 0, "the queue cleared on successful execute")
        const journal = state.outputAuthority.records
        assert.ok(journal.length >= 1, "at least one compress record was written")
        for (const record of journal) {
            assert.ok(!("inducedOutputIds" in record), "current records cannot regain retired flat topology")
            assert.ok(
                !("outputAuthorityCandidate" in record),
                "the inert candidate field never reaches any installed record",
            )
        }
        // This fixture's own commit boundary happens to degrade to CB-3 (`legacy-compress`)
        // rather than achieve an exact commit — an existing, unchanged fact about this fixture,
        // not something this Addendum's lane changes. Where an exact record DOES appear (either
        // in this fixture under different conditions, or in general), it still carries the LIVE
        // v6 `inducedOutputIds` shape, never the candidate's `outputEffects`.
        const exactRecord = journal.find((record: { kind: string }) => record.kind === "exact-compress")
        if (exactRecord) {
            assert.ok(Array.isArray(exactRecord.outputEffects), "an exact record requires complete canonical effects")
        }
        assert.doesNotMatch(
            JSON.stringify(journal),
            /outputAuthorityCandidate/,
            "the inert candidate field name appears nowhere in the installed compress journal",
        )
    })
})

describe("CP-042 observable retry state", () => {
    it("registered prune marks active plugin validation failure but not inactive phase-gate rejection", async () => {
        const active = makeState()
        await assert.rejects(
            () => runRegisteredPrune(active, [userMessage()], { ids: [] }),
            /Missing ids/,
        )
        assert.equal(active.turnHasUnresolvedManagementRetry, true)
        assert.equal(active.lastManagementSucceeded, false)
        assert.equal(active.managementActivityGeneration, 0)

        const inactive = makeState()
        inactive.contextAwareness.managementPhaseActive = false
        await assert.rejects(
            () => runRegisteredPrune(inactive, [userMessage()], { ids: [] }),
            /respect phase boundaries/,
        )
        assert.equal(inactive.turnHasUnresolvedManagementRetry, false)
        assert.equal(inactive.managementActivityGeneration, 0)
    })

    it("compress never requests permission, even when the host would refuse", async () => {
        const state = makeState()
        const config = makeConfig()
        const messages = compressMessages()
        assignMessageRefs(state, messages)
        const before = rendered(state, messages, config)
        const capture = { prompts: [] as string[] }
        const compress = createCompressTool(
            context(state, makeClient(messages, capture), config),
        ) as any
        const sentinel = new Error("permission denied")
        let permissionRequests = 0

        const result = await compress.execute(
            {
                topic: "Range Summary",
                content: { startId: "msg0001", endId: "msg0002", summary: "short summary" },
            },
            {
                sessionID: null as any,
                ask: async () => {
                    permissionRequests++
                    throw sentinel
                },
            },
        )

        assert.match(result, /^Queued compress for message range msg0001 to msg0002:/)
        assert.equal(permissionRequests, 0)
        assert.equal(state.stagedOps.length, 1)
        assert.equal(state.stagedOps[0].tool, "compress")
        const op = state.stagedOps[0] as any
        assert.equal(op.anchorMessageId, "a1")
        assert.equal(op.expandedSummary, "short summary")
        assert.deepEqual(op.consumedBlockIds, [])
        assert.deepEqual(op.manageableToolIds, ["call_read01aaaa"])
        assert.deepEqual(op.manageableMessageIds, ["a1", "a2"])
        assert.equal(state.compressSummaries.length, 0)
        assert.equal(state.outputAuthority.outputs.revisions["call_read01aaaa"], undefined)
        assert.equal(Object.hasOwn(state.manage, "messageIds"), false)
        assert.equal(rendered(state, messages, config), before)
        assert.equal(state.contextAwareness.postManagementBaseline, null)
        assert.equal(state.phaseHadManagementTool, false)
        assert.equal(state.lastManagementSucceeded, true)
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
        assert.equal(state.managementActivityGeneration, 1)
    })

    it("extract-distill all-target and mixed failures set retry while mixed staging still advances", async () => {
        const allFailed = makeState()
        const messages = [userMessage(), assistantMessage([toolPart("call_read01aaaa")])]
        const allCapture = { prompts: [] as string[] }
        const allTool = createDistillTool(
            context(allFailed, makeClient(messages, allCapture), makeConfig()),
        ) as any
        // CP-ctx-087 C7: the all-target failure throws; the retry flag is set by the catch.
        await assert.rejects(
            () => allTool.execute(
                { targets: [{ id: "msg9999-badref", distillation: "x" }] },
                // `messageID` is required since staging began resolving its own §2.14 authored
                // position (`resolveAuthoredKey(messages, toolCtx.messageID, …)`). Empty is the
                // faithful value here: no message resolves, so the scan returns null and the intent
                // carries no authored key — legitimate under Strain-1, which makes the key optional
                // at the intent and required only at bind.
                { sessionID: null as any, messageID: "" },
            ),
            /failed for all targets/,
        )
        assert.equal(allFailed.turnHasUnresolvedManagementRetry, true)
        assert.equal(allFailed.managementActivityGeneration, 0)

        const mixed = makeState()
        const mixedCapture = { prompts: [] as string[] }
        const mixedTool = createDistillTool(
            context(mixed, makeClient(messages, mixedCapture), makeConfig()),
        ) as any
        const mixedResult = await mixedTool.execute(
            {
                targets: [
                    { id: "msg0001-read01", distillation: "short core" },
                    { id: "msg9999-badref", distillation: "x" },
                ],
            },
            // `messageID` is required since staging began resolving its own §2.14 authored
        // position (`resolveAuthoredKey(messages, toolCtx.messageID, …)`). Empty is the
        // faithful value here: no message resolves, so the scan returns null and the intent
        // carries no authored key — legitimate under Strain-1, which makes the key optional
        // at the intent and required only at bind.
        { sessionID: null as any, messageID: "" },
        )
        assert.match(mixedResult, /Failed:/)
        assert.equal(mixed.stagedOps.length, 1)
        assert.equal(mixed.managementActivityGeneration, 1)
        assert.equal(mixed.turnHasUnresolvedManagementRetry, true)
    })

    it("successful staging does not resolve an earlier retry", async () => {
        const state = makeState()
        state.turnHasUnresolvedManagementRetry = true
        const messages = [userMessage(), assistantMessage([toolPart("call_read01aaaa")])]

        await runRegisteredPrune(state, messages, { ids: ["msg0001-read01"] })

        assert.equal(state.stagedOps.length, 1)
        assert.equal(state.managementActivityGeneration, 1)
        assert.equal(state.turnHasUnresolvedManagementRetry, true)
    })

    // CP-ctx-074 S-31 (necessity recheck N1): "execute fetch failure marks retry without starting
    // an application generation" is v1-only and stays in canonical v1. It pinned v1's PRE-LANE
    // client.session.messages fetch, whose error escaped unwrapped. On 3.x execute reads its
    // view inside the lane through the records bridge, and a failed read is a pre-install refusal
    // that settles the attempt: host-v2-tool-bridge "C-7 failed execute read is pre-install
    // refusal, keeps queue and settles retry protection".
})

describe("RULING 2 — bind-stage failures settle obligation 3 on the execute path", () => {
    /**
     * A queue with no compress in it still validates the INHERITED graph at bind:
     * `bindCommitCandidate` composes the journal from live `compressSummaries` and runs
     * CJ-4 over it. So EX-3's duplicate legacy block ID — which `persistence.ts` can
     * produce when it assigns missing IDs from a running counter — makes every
     * `execute-management` throw, whatever the agent queued.
     *
     * The design audit's point was recoverability, not the throw: an unresolvable boundary
     * degrades gracefully while a malformed inherited graph hard-failed, and on the execute
     * path the failure skipped most of §4.7 obligation 3, leaving the phase able to close
     * on Tier 2 or Tier 3 over a queue that was never applied — and a queue discarded at
     * phase close is discarded whole.
     *
     * The throw itself is CORRECT as built and stays: an execute-path graph error is a
     * failed tool call, which the agent can see and act on. What changes is only that the
     * failure now settles completely.
     */
    function executeAuthoringMessages(): any[] {
        return [
            userMessage(),
            assistantMessage([toolPart("call_read01aaaa")], "a1", 200),
            // `id` is set explicitly because `resolveAuthoredKey` requires BOTH a callID and
            // a part id, and the shared `toolPart` helper sets no id. Without it the key
            // fails to resolve, `bound` is null, and the whole fixture silently exercises
            // the CB-3 degrade path instead of bind.
            assistantMessage(
                [{ ...toolPart("call-exec", "execute-management", ""), id: "p-exec" }],
                "a3",
                400,
            ),
        ]
    }

    function stagedPrune(state: any): void {
        stageOperation(state, {
            tool: "prune",
            callIDs: ["call_read01aaaa"],
            plannedDelta: 10,
            origins: new Map(),
            // Required, not decorative: this prune is visible and record-producing, so
            // `compileQueue` is INVALID if it lacks its §2.14 authored key. The invalid compile
            // makes `bindPreparedQueue` return null before the validator ever runs; omitting
            // the key routes this fixture through compile-invalid degrade instead of bind.
            authoredKey: {
                messageOrdinal: 1,
                messageCreatedAt: 200,
                messageId: "a1",
                partIndex: 0,
                partId: "p-read",
                callId: "call_read01aaaa",
            },
        } as any)
    }

    async function runExecuteFrom(state: any, messages: any[], commitPolicyGraph?: () => Promise<void>) {
        acceptExecutionReading(state, messages)
        // Persistence controls use a distinct test session; their fetched records belong to it.
        if (state.sessionId) for (const message of messages) message.info.sessionID = state.sessionId
        const client = makeClient(messages, { prompts: [] as string[] })
        const execute = createExecuteTool({ ...context(state, client, makeConfig()), commitPolicyGraph }) as any
        // A messageID that RESOLVES — `resolveAuthoredKey` must find a unique
        // `execute-management` part or bind is skipped entirely and the degrade path runs
        // instead, which would make this fixture prove nothing.
        return execute.execute({}, { sessionID: null as any, messageID: "a3" })
    }

    it("POSITIVE CONTROL: with a resolvable authored key and a sound graph, execute BINDS", async () => {
        const state = makeState()
        stagedPrune(state)

        await runExecuteFrom(state, executeAuthoringMessages())

        assert.equal(state.stagedOps.length, 0, "the queue applied")
        assert.equal(state.lastManagementSucceeded, true)
        // The discriminating assertion. "The queue applied" is true on the CB-3 DEGRADE
        // path too — it applies and commits nothing — so it cannot tell a bound commit from
        // an unbound one. `manage.revisions` can: only `installBoundCommit` writes it, and
        // only when `bound` is non-null. An earlier draft of this fixture asserted the
        // queue alone and passed while the authored key never resolved and bind never ran.
        assert.ok(
            state.outputAuthority.outputs.revisions["call_read01aaaa"].revisions.some((r: { commit: { kind: string } }) => r.commit.kind === "tool-call"),
            "bind produced output revisions, so the corrupted case below fails at bind",
        )
    })

    it("a malformed inherited graph fails the tool call and settles the whole obligation", async () => {
        const state = makeState()
        stagedPrune(state)
        seedCurrentLegacyBlocks(state, [
            { blockId: 1, anchorMessageId: "a1", summary: "[Compressed conversation b1] one" },
            { blockId: 1, anchorMessageId: "a3", summary: "[Compressed conversation b1] two" },
        ])
        // The provisional-exit values the shared transition must unwind. A hand-coded
        // subset leaves whichever it forgets, and each one alone can close the phase.
        state.cooldownPending = true
        state.lastExitTier = 2
        state.stepsSinceManagement = 5
        state.turnBoundaryExit = true

        await assert.rejects(
            () => runExecuteFrom(state, executeAuthoringMessages()),
            /duplicate block id/,
            "an execute-path graph error remains a failed TOOL CALL, not a silent degrade",
        )

        assert.equal(state.stagedOps.length, 1, "nothing applied; the queue is retained whole")
        assert.equal(state.lastManagementSucceeded, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, true, "retry is marked")
        assert.equal(state.cooldownPending, false, "stay-open: cooldown cleared")
        assert.equal(state.lastExitTier, null, "stay-open: provisional exit unwound")
        assert.equal(state.stepsSinceManagement, 0, "stay-open: sunset counter reset")
        assert.equal(state.turnBoundaryExit, false, "stay-open: turn boundary cleared")
    })

    /**
     * RULING 4 — a PERSIST failure settles the obligation in full, exactly as a bind-stage
     * failure does.
     *
     * It is a failed attempt like any other: ML-3 puts the Core commit strictly BEFORE the
     * install, so `CorePreInstallRefusal` proves nothing was applied. On the two-field
     * subset it previously had, `cooldownPending`, `lastExitTier`, `stepsSinceManagement` and
     * the turn boundary stayed unreset — and the phase could then close on Tier 2 or Tier 3
     * over a still-staged queue, which is discarded whole at phase close.
     *
     * The settlement is discriminated by the TYPED error rather than applied to everything the
     * outer catch sees, because that block also spans `sendExecuteNotification`, which runs
     * AFTER a successful install. The control below is what proves the discrimination is real
     * rather than a settlement that happens to fire everywhere.
     */
    it("a persist failure settles the whole obligation and applies nothing", async () => {
        const state = makeState()
        state.sessionId = "ses_persist_fail"
        stagedPrune(state)
        state.cooldownPending = true
        state.lastExitTier = 2
        state.stepsSinceManagement = 5
        state.turnBoundaryExit = true

        // The 3.x persist step is the records bridge's Core commit; its refusal is the typed
        // CorePreInstallRefusal (v1's was QueuePersistFailedError from a sidecar write).
        await assert.rejects(
            () => runExecuteFrom(state, executeAuthoringMessages(), async () => {
                throw new CorePreInstallRefusal("disk is full")
            }),
            (error: unknown) => error instanceof CorePreInstallRefusal,
            "the persist failure surfaces as its own typed error",
        )

        assert.equal(state.stagedOps.length, 1, "nothing applied; the queue is retained whole")
        assert.deepEqual(state.outputAuthority.outputs.revisions, {}, "and live state was never touched")
        assert.equal(state.lastManagementSucceeded, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, true, "retry is marked")
        assert.equal(state.cooldownPending, false, "stay-open: cooldown cleared")
        assert.equal(state.lastExitTier, null, "stay-open: provisional exit unwound")
        assert.equal(state.stepsSinceManagement, 0, "stay-open: sunset counter reset")
        assert.equal(state.turnBoundaryExit, false, "stay-open: turn boundary cleared")
        assert.equal(
            state.contextAwareness.postManagementBaseline,
            null,
            "no baseline armed — arming one would anchor accounting to an application that never happened",
        )
    })

    /**
     * F-4 — the CB-3 degrade, end to end at the EXECUTE-TOOL level, which §14 specifies and
     * `execute.ts` had recorded as deferred: *"0/≥2 applies the queue but commits none,
     * emitting one `COMMIT_BOUNDARY_UNRESOLVED` WARN."* Nothing else observed it — a
     * repository-wide grep for the constant found only the definition, two emit sites, and
     * overflow's own tests — so the ordinary execute case had no protection at all.
     *
     * Both fallback entrances are exercised through tool contexts that intentionally omit
     * `callID`. The ≥2 case uses a plain parallel-tool-call message shape, but its degradation
     * is specifically the name-only fallback result: with the runtime identifier present,
     * each `execute-management` call resolves its own part instead.
     *
     * The discriminating assertion is `manage.revisions`. "The queue applied" is equally true
     * on the degrade path — that is exactly what degrading means — so it cannot tell a bound
     * commit from an unbound one, and a control asserting only that would pass while bind
     * never ran.
     */
    function capturingLogger() {
        const warnings: Array<{ message: string; fields: any }> = []
        const l: any = {
            info() {},
            debug() {},
            error() {},
            warn(message: string, fields: any) {
                warnings.push({ message, fields })
            },
            forSession() {
                return l
            },
        }
        return { logger: l, warnings }
    }

    async function runExecuteObserved(state: any, messages: any[]) {
        acceptExecutionReading(state, messages)
        const { logger, warnings } = capturingLogger()
        const client = makeClient(messages, { prompts: [] as string[] })
        const execute = createExecuteTool({
            client,
            config: makeConfig(),
            workingDirectory: "",
            logger,
            getState: () => state,
        } as any) as any
        await execute.execute({}, { sessionID: null as any, messageID: "a3" })
        return warnings
    }

    /** The execute part carries NO `id`, so `resolveAuthoredKey` matches 0 candidates. */
    function unidentifiableExecutePart(): any[] {
        return [
            userMessage(),
            assistantMessage([toolPart("call_read01aaaa")], "a1", 200),
            assistantMessage([toolPart("call-exec", "execute-management", "")], "a3", 400),
        ]
    }

    /** TWO `execute-management` parts in one message, so the scan matches ≥2 and fails closed. */
    function twoExecuteParts(): any[] {
        return [
            userMessage(),
            assistantMessage([toolPart("call_read01aaaa")], "a1", 200),
            assistantMessage(
                [
                    { ...toolPart("call-exec-1", "execute-management", ""), id: "p-exec-1" },
                    { ...toolPart("call-exec-2", "execute-management", ""), id: "p-exec-2" },
                ],
                "a3",
                400,
            ),
        ]
    }

    for (const [label, fixture] of [
        ["0 candidates (no resolvable part id)", unidentifiableExecutePart],
        ["≥2 candidates (parallel execute-management calls)", twoExecuteParts],
    ] as const) {
        it(`CB-3 degrade — ${label} — applies the queue and commits no records`, async () => {
            const state = makeState()
            stagedPrune(state)

            const warnings = await runExecuteObserved(state, fixture())

            // It APPLIED — degrading is not refusing.
            assert.equal(state.stagedOps.length, 0, "the queue applied")
            assert.equal(state.outputAuthority.outputs.revisions["call_read01aaaa"].revisions.at(-1).representation.kind, "prune", "and reached live state")
            // …and committed NOTHING. This is the half that distinguishes degrade from bind.
            assert.equal(state.outputAuthority.outputs.revisions["call_read01aaaa"].revisions.at(-1).commit.kind, "legacy-unanchored", "degraded authority is not an exact commit")
            assert.deepEqual(state.outputAuthority.records, [], "and no compression records")

            const signature = warnings.filter((w) => w.message === COMMIT_BOUNDARY_UNRESOLVED)
            assert.equal(signature.length, 1, "exactly one WARN, as §14 specifies")
            assert.equal(signature[0].fields.path, "execute-management")
            assert.equal(signature[0].fields.disposition, "applied-without-records")
            assert.equal(state.pendingDegradeWarnings, 1, "and the operator is told once")
        })
    }

    // D-11 (fu1): Core's hook wrapper stops waiting on an over-budget hook without cancelling it, so a
    // late floor observation can add an accepted batch's degrades, or a late `prepared` can drain the
    // counter, while this session's execute persists. The CB-3 fixture gives the attempt one degrade.
    async function runExecuteCommitting(state: any, messages: any[], commitPolicyGraph: (input: any) => Promise<any>) {
        acceptExecutionReading(state, messages)
        const { logger } = capturingLogger()
        const client = makeClient(messages, { prompts: [] as string[] })
        const execute = createExecuteTool({ client, config: makeConfig(), workingDirectory: "", logger,
            getState: () => state, commitPolicyGraph } as any) as any
        return execute.execute({}, { sessionID: null as any, messageID: "a3" })
    }

    it("D-11: degrades another writer adds while the attempt persists survive its refusal; its own is withdrawn", async () => {
        const state = makeState()
        stagedPrune(state)
        let seen = -1
        await assert.rejects(() => runExecuteCommitting(state, unidentifiableExecutePart(), async () => {
            seen = state.pendingDegradeWarnings
            state.pendingDegradeWarnings += 2 // a late floor observation installs an accepted degraded batch
            throw new CorePreInstallRefusal("planted refusal")
        }), (error: unknown) => error instanceof CorePreInstallRefusal)
        assert.equal(seen, 0, "the attempt's unlanded CB-3 degrade is held out of the counter")
        assert.equal(state.pendingDegradeWarnings, 2, "the other writer's degrades survive the withdrawal")
        assert.equal(state.stagedOps.length, 1, "nothing applied")
    })

    it("D-11: a drain while the attempt persists reports only landed degrades; the attempt's lands once on acceptance", async () => {
        const state = makeState()
        stagedPrune(state)
        state.pendingDegradeWarnings = 3 // earlier landed degrades awaiting the drain
        let drained = -1
        await runExecuteCommitting(state, unidentifiableExecutePart(), async () => {
            drained = state.pendingDegradeWarnings
            state.pendingDegradeWarnings = 0 // a late `prepared` drains into one operator warning
        })
        assert.equal(drained, 3, "the drain sees no unlanded degrade")
        assert.equal(state.stagedOps.length, 0, "the queue applied")
        assert.equal(state.pendingDegradeWarnings, 1, "the attempt's degrade is counted once, after Core accepted it")
    })

    it("D-11: a commit Core accepted before the bridge threw keeps the attempt's degrade", async () => {
        // The records bridge throws a plain Error after Core accepts when normalization is unsettled
        // (host/v2/records/tool-bridge.ts); only a typed CorePreInstallRefusal proves nothing was written.
        const state = makeState()
        stagedPrune(state)
        await assert.rejects(() => runExecuteCommitting(state, unidentifiableExecutePart(), async () => {
            throw new Error("ICM application is durable but normalization is unsettled; live installation was withheld")
        }), (error: unknown) => !(error instanceof CorePreInstallRefusal))
        assert.equal(state.pendingDegradeWarnings, 1, "the accepted attempt's degrade is still reported")
    })

    // Review recheck: admission (another application holds the readiness slot) fails before Core dispatch; the
    // records bridge now types every pre-dispatch failure as CorePreInstallRefusal (host/v2/records/tool-bridge.ts).
    it("D-11: a real bridge admission refusal writes nothing and does not land this attempt's warning", async () => {
        const state = makeState()
        stagedPrune(state)
        let writes = 0
        const core: any = { commit: async () => { writes++; throw new Error("unreachable commit") } }
        const slot = createIcmV2SessionState()
        slot.policy = state
        const bridge = recordsToolBridge(core, () => slot as any, makeConfig(), noopLogger, {
            select: () => { throw new Error("unreachable selection") },
            revalue: async () => { throw new Error("unreachable revalue") },
        })
        await assert.rejects(() => runExecuteCommitting(state, unidentifiableExecutePart(), async (input) => {
            // A competing application acquires the real readiness slot after execute's preparation.
            const other = beginIcmApplication(core, input.sessionID, slot)
            try { return await bridge.commitPolicyGraph(input) }
            finally { other.finish() }
        }), (error: unknown) => error instanceof CorePreInstallRefusal && /settlement is pending/.test(String((error as any).detail)))
        assert.equal(writes, 0, "actual Core commit was never reached")
        assert.equal(state.stagedOps.length, 1, "no operation applied")
        assert.equal(state.pendingDegradeWarnings, 0, "a proven no-write admission failure must not report applied degradation")
    })

    it("POSITIVE CONTROL: a resolvable authoring part binds and emits no degrade signature", async () => {
        // The same execute, differing only in whether the authoring part is uniquely
        // identifiable. Without this the two cases above could pass on a build where execute
        // failed earlier for an unrelated reason and never reached the boundary at all.
        const state = makeState()
        stagedPrune(state)

        const warnings = await runExecuteObserved(state, executeAuthoringMessages())

        assert.equal(state.stagedOps.length, 0, "the queue applied")
        assert.ok(
            state.outputAuthority.outputs.revisions["call_read01aaaa"].revisions.some((r: { commit: { kind: string } }) => r.commit.kind === "tool-call"),
            "and BOUND — revisions exist, which only `installBoundCommit` writes",
        )
        assert.equal(
            warnings.filter((w) => w.message === COMMIT_BOUNDARY_UNRESOLVED).length,
            0,
            "no degrade signature on the bound path",
        )
        assert.equal(state.pendingDegradeWarnings, 0, "and no operator warning")
    })

    it("POSITIVE CONTROL: the same fixture persists and applies when the write succeeds", async () => {
        // Health is the ONLY difference. Without this, the test above could pass on a build
        // where execute failed earlier for an unrelated reason and never reached persist —
        // settlement would look correct while proving nothing about the persist route.
        const state = makeState()
        state.sessionId = "ses_persist_ok"
        stagedPrune(state)

        await runExecuteFrom(state, executeAuthoringMessages())

        assert.equal(state.stagedOps.length, 0, "the queue applied")
        assert.equal(state.lastManagementSucceeded, true)
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
    })
})

// ===========================================================================
// CP-033 — block dispositions at the compress TOOL
//
// WHAT THESE DRIVE, stated exactly because the label is the thing that went wrong twice in
// this program: these call `createCompressTool(...).execute(...)` — the production entry point
// an agent actually invokes. The unit tests in `compressed-block-management.test.ts` drive
// `validateSummaryPlaceholders` and `injectBlockPlaceholders` directly and cannot see the
// eligibility gate, the staged-overlap gate, the argument threading, or §4.7's conjunction,
// because none of those live in the validator. This section is where those ship.
// ===========================================================================

function blockFixture(anchorParts: any[] = [text("anchor message")]) {
    const state = makeState()
    seedCurrentLegacyBlocks(state, [
        { blockId: 1, anchorMessageId: "a1", summary: "[Compressed conversation b1] STORED BODY" },
    ])
    const messages = [userMessage(), assistantMessage(anchorParts, "a1", 200)]
    return { state, messages }
}

const MISPLACED_REPLACE_ERROR =
    "Compress failed: `content.replace` is misplaced; `replace` is a top-level argument. Move it outside `content` and retry. This call staged nothing and did not change your queue."
const MISPLACED_PRESERVE_ERROR =
    "Compress failed: `content.preserve` is misplaced; `preserve` is a top-level argument. Move it outside `content` and retry. This call staged nothing and did not change your queue."
const MISPLACED_BOTH_ERROR =
    "Compress failed: `content.replace` and `content.preserve` are misplaced; both are top-level arguments. Move them outside `content` and retry. This call staged nothing and did not change your queue."

function compressShapeHarness(
    state: any,
    args: any,
    options: { permissionError?: Error } = {},
): {
    execute: () => Promise<unknown>
    observed: { permissionRequests: number; messageFetches: number }
} {
    const observed = { permissionRequests: 0, messageFetches: 0 }
    const messages = compressMessages()
    const client = {
        session: {
            messages: async () => {
                observed.messageFetches++
                return { data: messages }
            },
            prompt: async () => {},
        },
        tui: { showToast: async () => {} },
    }
    const tool = createCompressTool(context(state, client, makeConfig())) as any

    return {
        observed,
        execute: () =>
            tool.execute(args, {
                sessionID: "ses_tool_staging",
                messageID: "",
                ask: async () => {
                    observed.permissionRequests++
                    if (options.permissionError) throw options.permissionError
                },
            }),
    }
}

async function expectCompressShapeError(
    harness: ReturnType<typeof compressShapeHarness>,
    expected: string,
): Promise<void> {
    await assert.rejects(
        () => harness.execute(),
        (error: Error) => {
            assert.equal(error.message, expected)
            return true
        },
    )
}

function seedCompressShapeSentinelQueue(state: any): any[] {
    stageOperation(state, {
        tool: "prune",
        callIDs: ["sentinel-call-a", "sentinel-call-b"],
        plannedDelta: 31,
        origins: new Map(),
    })
    stageOperation(state, {
        tool: "extract-distill",
        callID: "sentinel-call-c",
        replacementText: "sentinel replacement",
        originalTokens: 29,
        replacementTokens: 7,
        plannedDelta: 22,
        origins: new Map(),
    })
    assert.deepEqual(
        state.stagedOps.map((op: any) => ({
            seq: op.seq,
            tool: op.tool,
            targets: op.callIDs ?? [op.callID],
            plannedDelta: op.plannedDelta,
        })),
        [
            {
                seq: 1,
                tool: "prune",
                targets: ["sentinel-call-a", "sentinel-call-b"],
                plannedDelta: 31,
            },
            {
                seq: 2,
                tool: "extract-distill",
                targets: ["sentinel-call-c"],
                plannedDelta: 22,
            },
        ],
        "positive control: sentinel queue carries ordered targets and distinct planned deltas",
    )
    return structuredClone(state.stagedOps)
}

describe("CP-ctx-048 — compress argument-shape validation at the real tool entry", () => {
    it("rejects nested nonempty replace before fetch or staging and keeps failure bookkeeping truthful", async () => {
        const state = makeState()
        state.lastManagementSucceeded = true
        state.turnHasUnresolvedManagementRetry = false
        const harness = compressShapeHarness(state, {
            topic: "Misplaced replace",
            content: {
                startId: "msg0001",
                endId: "msg0002",
                summary: "summary",
                replace: ["b1"],
            },
        })

        await expectCompressShapeError(harness, MISPLACED_REPLACE_ERROR)

        assert.equal(harness.observed.permissionRequests, 0)
        assert.equal(harness.observed.messageFetches, 0)
        assert.equal(state.stagedOps.length, 0, "no operation staged")
        assert.equal(
            state.lastManagementSucceeded,
            false,
            "incumbent failure latch remains truthful",
        )
        assert.equal(
            state.turnHasUnresolvedManagementRetry,
            true,
            "incumbent retry bookkeeping remains truthful",
        )
    })

    it("rejects nested nonempty preserve without disturbing a pre-existing queue", async () => {
        const state = makeState()
        const queueBefore = seedCompressShapeSentinelQueue(state)
        const harness = compressShapeHarness(state, {
            topic: "Misplaced preserve",
            content: {
                startId: "msg0001",
                endId: "msg0002",
                summary: "summary",
                preserve: ["msg0001-read01"],
            },
        })

        await expectCompressShapeError(harness, MISPLACED_PRESERVE_ERROR)

        assert.equal(harness.observed.permissionRequests, 0)
        assert.equal(harness.observed.messageFetches, 0)
        assert.deepEqual(state.stagedOps, queueBefore, "sentinel queue survives byte-for-structure")
    })

    for (const [field, expected] of [
        ["replace", MISPLACED_REPLACE_ERROR],
        ["preserve", MISPLACED_PRESERVE_ERROR],
    ] as const) {
        it(`rejects an own nested empty ${field} array by presence, not length`, async () => {
            const state = makeState()
            const content: any = {
                startId: "msg0001",
                endId: "msg0002",
                summary: "summary",
            }
            content[field] = []
            const harness = compressShapeHarness(state, { topic: "Empty nested field", content })

            await expectCompressShapeError(harness, expected)

            assert.equal(harness.observed.permissionRequests, 0)
            assert.equal(harness.observed.messageFetches, 0)
            assert.equal(state.stagedOps.length, 0)
        })
    }

    it("ignores inherited nested keys and continues to incumbent required-field validation", async () => {
        const state = makeState()
        const content = Object.assign(
            Object.create({ replace: ["b1"], preserve: ["msg0001-read01"] }),
            { startId: "msg0001", endId: "msg0002" },
        )
        const harness = compressShapeHarness(state, { topic: "Inherited fields", content })

        await expectCompressShapeError(
            harness,
            "content.summary is required and must be a non-empty string",
        )

        assert.equal(harness.observed.permissionRequests, 0)
        assert.equal(harness.observed.messageFetches, 0)
        assert.equal(state.stagedOps.length, 0)
    })

    it("reports both nested fields in deterministic replace-then-preserve order", async () => {
        const state = makeState()
        const content: any = {
            startId: "msg0001",
            endId: "msg0002",
            summary: "summary",
        }
        content.preserve = ["msg0001-read01"]
        content.replace = ["b1"]
        assert.deepEqual(
            Object.keys(content).slice(-2),
            ["preserve", "replace"],
            "positive control: input insertion order is the opposite of error order",
        )
        const harness = compressShapeHarness(state, { topic: "Both misplaced", content })

        await expectCompressShapeError(harness, MISPLACED_BOTH_ERROR)

        assert.equal(harness.observed.permissionRequests, 0)
        assert.equal(harness.observed.messageFetches, 0)
        assert.equal(state.stagedOps.length, 0)
    })

    for (const [field, nestedValue, topLevelValue, expected] of [
        ["replace", ["b1"], ["b1"], MISPLACED_REPLACE_ERROR],
        ["preserve", ["msg0001-read01"], ["msg0001-read01"], MISPLACED_PRESERVE_ERROR],
    ] as const) {
        it(`rejects nested ${field} even when the same top-level field is present`, async () => {
            const state = makeState()
            const queueBefore = seedCompressShapeSentinelQueue(state)
            const content: any = {
                startId: "msg0001",
                endId: "msg0002",
                summary: "summary",
            }
            content[field] = nestedValue
            const harness = compressShapeHarness(state, {
                topic: "Duplicate location",
                content,
                [field]: topLevelValue,
            })

            await expectCompressShapeError(harness, expected)

            assert.equal(harness.observed.permissionRequests, 0)
            assert.equal(harness.observed.messageFetches, 0)
            assert.deepEqual(
                state.stagedOps,
                queueBefore,
                "duplicate location does not alter queue",
            )
        })
    }

    for (const [label, args, expected] of [
        [
            "missing topic",
            {
                content: {
                    startId: "msg0001",
                    endId: "msg0002",
                    summary: "summary",
                    replace: ["b1"],
                },
            },
            MISPLACED_REPLACE_ERROR,
        ],
        [
            "missing summary",
            {
                topic: "Missing summary",
                content: {
                    startId: "msg0001",
                    endId: "msg0002",
                    preserve: ["msg0001-read01"],
                },
            },
            MISPLACED_PRESERVE_ERROR,
        ],
    ] as const) {
        it(`shape rejection precedes incumbent required-field validation when ${label}`, async () => {
            const state = makeState()
            const harness = compressShapeHarness(state, args)

            await expectCompressShapeError(harness, expected)

            assert.equal(harness.observed.permissionRequests, 0)
            assert.equal(harness.observed.messageFetches, 0)
            assert.equal(state.stagedOps.length, 0)
        })
    }

    it("keeps the phase gate ahead of shape validation", async () => {
        const state = makeState()
        state.contextAwareness.managementPhaseActive = false
        const harness = compressShapeHarness(state, {
            topic: "Outside management",
            content: {
                startId: "msg0001",
                endId: "msg0002",
                summary: "summary",
                replace: ["b1"],
            },
        })

        await expectCompressShapeError(harness, "No management phase is open; respect phase boundaries.")

        assert.equal(harness.observed.permissionRequests, 0)
        assert.equal(harness.observed.messageFetches, 0)
        assert.equal(state.stagedOps.length, 0)
    })

    it("compress never asks a refusing host: shape validation still runs", async () => {
        const state = makeState()
        const permissionError = new Error("compress permission denied")
        const harness = compressShapeHarness(
            state,
            {
                topic: "Permission refused",
                content: {
                    startId: "msg0001",
                    endId: "msg0002",
                    summary: "summary",
                    preserve: ["msg0001-read01"],
                },
            },
            { permissionError },
        )

        await expectCompressShapeError(harness, MISPLACED_PRESERVE_ERROR)

        assert.equal(harness.observed.permissionRequests, 0)
        assert.equal(harness.observed.messageFetches, 0)
        assert.equal(state.stagedOps.length, 0)
        assert.equal(state.lastManagementSucceeded, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, true)
    })
})

describe("CP-033 §4.7 — semantic effect guard at the compress tool", () => {
    it("rejects an operation that would only re-wrap one carried block", async () => {
        const { state, messages } = blockFixture()

        await assert.rejects(
            () =>
                runCompress(state, messages, makeConfig(), {
                    topic: "No-op",
                    content: { startId: "b1", endId: "b1", summary: "(b1)" },
                }),
            /would only re-wrap b1/,
        )
        assert.equal(state.stagedOps.length, 0, "nothing staged")
    })

    it("POSITIVE CONTROL: genuine synthesis around the carried body is accepted", async () => {
        const { state, messages } = blockFixture()

        const { result } = await runCompress(state, messages, makeConfig(), {
            topic: "Real",
            // RE-AIMED by CP-ctx-063 C1 — the axis is 4.7's conjunction (genuine synthesis
            // around a carried body defeats the identity-only guard), not the marker's position.
            content: { startId: "b1", endId: "b1", summary: "(b1)\nand a genuinely new conclusion" },
        })

        assert.equal(state.stagedOps.length, 1, result)
    })

    it("POSITIVE CONTROL: tool relief in the range is accepted", async () => {
        // Isolates one conjunct: identical to the rejected case except that the anchor carries
        // a manageable tool part, so real relief exists.
        const { state, messages } = blockFixture([
            text("anchor message"),
            toolPart("call_read01aaaa", "read", "OUTPUT ".repeat(50)),
        ])

        const { result } = await runCompress(state, messages, makeConfig(), {
            topic: "With tools",
            content: { startId: "b1", endId: "b1", summary: "(b1)" },
        })

        assert.equal(state.stagedOps.length, 1, result)
    })
})

describe("CP-033 §4.2 — the eligibility gate at the compress tool", () => {
    it("refuses replace on a block that has not been promoted", async () => {
        const { state, messages } = blockFixture()

        await assert.rejects(
            () =>
                runCompress(state, messages, makeConfig(), {
                    topic: "Replace",
                    content: { startId: "b1", endId: "b1", summary: "superseding text" },
                    replace: ["b1"],
                }),
            /b1 is not eligible for management/,
        )
        assert.equal(state.stagedOps.length, 0)
    })

    it("accepts it once promoted, consuming the block WITHOUT carrying its text", async () => {
        const { state, messages } = blockFixture()
        state.promotedCallIds.add(blockGrantKey(1))

        const { result } = await runCompress(state, messages, makeConfig(), {
            topic: "Replace",
            content: { startId: "b1", endId: "b1", summary: "superseding text" },
            replace: ["b1"],
        })

        assert.equal(state.stagedOps.length, 1, result)
        const op = state.stagedOps[0] as any
        // The load-bearing pair, now at the tool rather than the injector.
        assert.deepEqual(op.consumedBlockIds, [1], "identity consumed")
        assert.equal(op.expandedSummary.includes("STORED BODY"), false, "stored text NOT carried")
        assert.match(op.expandedSummary, /superseding text/)
    })

    it("allPromoted reaches blocks with no block-specific machinery", async () => {
        // Reset's lift, inherited by definition: `allPromoted` means every PROMOTABLE
        // occurrence is promoted, so a block enters its reach by becoming promotable.
        const { state, messages } = blockFixture()
        state.allPromoted = true

        const { result } = await runCompress(state, messages, makeConfig(), {
            topic: "Reset sweep",
            content: { startId: "b1", endId: "b1", summary: "superseding text" },
            replace: ["b1"],
        })

        assert.equal(state.stagedOps.length, 1, result)
        assert.deepEqual((state.stagedOps[0] as any).consumedBlockIds, [1])
    })

    it("refuses a block already consumed by a queued compress", async () => {
        const { state, messages } = blockFixture()
        state.promotedCallIds.add(blockGrantKey(1))
        stageOperation(state, {
            tool: "compress",
            anchorMessageId: "a1",
            expandedSummary: "queued",
            consumedBlockIds: [1],
            manageableToolIds: [],
            manageableMessageIds: ["a-other"],
            preserveCallIds: [],
            outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] },
            guardCurrentTurn: true,
            newSummaryTokens: 5,
            liveRemoved: 10,
            plannedDelta: 5,
            origins: new Map(),
        })

        await assert.rejects(
            () =>
                runCompress(state, messages, makeConfig(), {
                    topic: "Double",
                    content: { startId: "b1", endId: "b1", summary: "text" },
                    replace: ["b1"],
                }),
            /already targeted by a queued compress/,
        )
    })
})

describe("CP-033 §4.2 — staged block ownership is BIDIRECTIONAL and covers carry", () => {
    // The gap both audit lenses found independently, and fidelity reproduced with a probe.
    // `stageBlockPrune` checked both directions; `compress` checked only staged COMPRESS, and
    // the carry path had no check at all — which made the omission the ordinary path, since
    // carry is mandatory for any in-range block (§4.4). Ordering was the whole difference:
    // compress → prune rejected cleanly, prune → compress staged BOTH, and the collision then
    // surfaced at execute as a low-level `CompressionGraphError` far from its cause.
    const withQueuedBlockPrune = async () => {
        const { state, messages } = blockFixture()
        state.promotedCallIds.add(blockGrantKey(1))
        await runPrune(state, messages, makeConfig(), "b1")
        assert.equal(state.stagedOps.length, 1, "the block prune is queued")
        return { state, messages }
    }

    it("rejects a compress that CARRIES a block already queued for prune", async () => {
        const { state, messages } = await withQueuedBlockPrune()

        await assert.rejects(
            () =>
                runCompress(state, messages, makeConfig(), {
                    topic: "Carry",
                    content: { startId: "b1", endId: "b1", summary: "(b1)\nplus new synthesis" },
                }),
            /b1 is already targeted by a queued prune operation/,
        )
        assert.equal(state.stagedOps.length, 1, "the compress did not stage")
    })

    it("rejects a compress that REPLACES a block already queued for prune", async () => {
        const { state, messages } = await withQueuedBlockPrune()

        await assert.rejects(
            () =>
                runCompress(state, messages, makeConfig(), {
                    topic: "Replace",
                    content: { startId: "b1", endId: "b1", summary: "superseding text" },
                    replace: ["b1"],
                }),
            /b1 is already targeted by a queued prune operation/,
        )
        assert.equal(state.stagedOps.length, 1, "the compress did not stage")
    })

    it("the opposite direction still rejects — compress queued, then prune bN", async () => {
        // The direction that already worked. Paired here so a regression in EITHER is caught,
        // and so the asymmetry that caused this defect cannot silently return.
        const { state, messages } = blockFixture()
        state.promotedCallIds.add(blockGrantKey(1))
        stageOperation(state, {
            tool: "compress",
            anchorMessageId: "a1",
            expandedSummary: "queued",
            consumedBlockIds: [1],
            manageableToolIds: [],
            manageableMessageIds: ["a-other"],
            preserveCallIds: [],
            outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] },
            guardCurrentTurn: true,
            newSummaryTokens: 5,
            liveRemoved: 10,
            plannedDelta: 5,
            origins: new Map(),
        })

        await assert.rejects(
            () => runPrune(state, messages, makeConfig(), "b1"),
            /already targeted by a queued compress operation/,
        )
        assert.equal(state.stagedOps.length, 1, "the prune did not stage")
    })

    it("POSITIVE CONTROL: with nothing queued, the same carrying compress stages", async () => {
        // Without this the three rejections above would pass equally against a guard that
        // refused every compress touching a block.
        const { state, messages } = blockFixture()

        const { result } = await runCompress(state, messages, makeConfig(), {
            topic: "Carry",
            content: { startId: "b1", endId: "b1", summary: "(b1)\nplus new synthesis" },
        })

        assert.equal(state.stagedOps.length, 1, result)
        assert.deepEqual((state.stagedOps[0] as any).consumedBlockIds, [1])
    })
})

function cp055Deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void
    const promise = new Promise<void>((done) => {
        resolve = done
    })
    return { promise, resolve }
}

function cp055RecordingLogger(): {
    logger: any
    entries: Array<{ level: string; message: string; fields: any }>
} {
    const entries: Array<{ level: string; message: string; fields: any }> = []
    const logger: any = {
        info(message: string, fields?: any) {
            entries.push({ level: "info", message, fields })
        },
        debug(message: string, fields?: any) {
            entries.push({ level: "debug", message, fields })
        },
        warn(message: string, fields?: any) {
            entries.push({ level: "warn", message, fields })
        },
        error(message: string, fields?: any) {
            entries.push({ level: "error", message, fields })
        },
        forSession() {
            return logger
        },
    }
    return { logger, entries }
}

async function runCp055ParallelCompressFixture(
    partCount: 2 | 3,
    carryCallID = true,
): Promise<{
    state: any
    entries: Array<{ level: string; message: string; fields: any }>
    stagedAuthoredKeys: any[]
}> {
    const state = makeState()
    const config = makeConfig()
    const rangeMessages = Array.from({ length: partCount }, (_, index) =>
        assistantMessage([text(`range body ${index + 1}`)], `range-${index + 1}`, 200 + index * 100),
    )
    const compressParts = Array.from({ length: partCount }, (_, index) => ({
        ...toolPart(`call-compress-${index + 1}`, "compress", "", {
            topic: `Staging ${index + 1}`,
            content: {
                startId: `msg000${index + 1}`,
                endId: `msg000${index + 1}`,
                summary: `staging-summary-${index + 1}`,
            },
        }),
        id: `part-compress-${index + 1}`,
    }))
    const executePart = {
        ...toolPart("call-execute", "execute-management", "", {}),
        id: "part-execute",
    }
    const messages = [
        userMessage(),
        ...rangeMessages,
        assistantMessage(compressParts, "compress-authoring", 600),
        assistantMessage([executePart], "execute-authoring", 700),
    ]
    assignMessageRefs(state, messages)
    const { logger, entries } = cp055RecordingLogger()
    const capture = { prompts: [] as string[] }
    const client = makeClient(messages, capture)
    const toolContext = {
        client,
        config,
        workingDirectory: "",
        logger,
        getState: () => state,
    } as any
    const compress = createCompressTool(toolContext) as any

    for (let index = partCount - 1; index >= 0; index--) {
        const invocation: any = {
            sessionID: null,
            messageID: "compress-authoring",
            ask: async () => {},
        }
        if (carryCallID) invocation.callID = `call-compress-${index + 1}`
        await compress.execute(
            {
                topic: `Staging ${index + 1}`,
                content: {
                    startId: `msg000${index + 1}`,
                    endId: `msg000${index + 1}`,
                    summary: `staging-summary-${index + 1}`,
                },
            },
            invocation,
        )
    }

    const stagedAuthoredKeys = state.stagedOps.map((operation: any) => operation.authoredKey)
    acceptExecutionReading(state, messages)
    const execute = createExecuteTool(toolContext) as any
    await execute.execute(
        {},
        {
            sessionID: null,
            messageID: "execute-authoring",
            callID: "call-execute",
        },
    )

    return { state, entries, stagedAuthoredKeys }
}

describe("CP-ctx-055 §8.1 — same-message compress attribution", () => {
    for (const partCount of [2, 3] as const) {
        it(`${partCount}-part: bind reports every operation as keyed`, async () => {
            const { state, entries } = await runCp055ParallelCompressFixture(partCount)
            const bound = entries.filter((entry) => entry.message === "Commit boundary bound")
            assert.equal(bound.length, 1)
            assert.equal(bound[0].fields.opCount, partCount)
            assert.equal(bound[0].fields.keyedOps, partCount)
            assert.equal(state.pendingDegradeWarnings, 0)
        })

        it(`${partCount}-part: compile reports no missing authored key`, async () => {
            const { entries } = await runCp055ParallelCompressFixture(partCount)
            assert.equal(
                entries.some((entry) =>
                    JSON.stringify(entry.fields).includes("missing-authored-key"),
                ),
                false,
            )
        })

        it(`${partCount}-part: the exact path emits no unresolved-boundary warning`, async () => {
            const { state, entries } = await runCp055ParallelCompressFixture(partCount)
            assert.equal(
                entries.filter((entry) => entry.message === COMMIT_BOUNDARY_UNRESOLVED).length,
                0,
            )
            assert.equal(state.pendingDegradeWarnings, 0)
        })

        it(`${partCount}-part: one exact compress record exists per staging call`, async () => {
            const { state } = await runCp055ParallelCompressFixture(partCount)
            assert.equal(
                state.outputAuthority.records.filter((record: any) => record.kind === "exact-compress")
                    .length,
                partCount,
            )
        })

        it(`${partCount}-part: each record carries its own distinct staging-call identity`, async () => {
            const { state } = await runCp055ParallelCompressFixture(partCount)
            const exactRecords = state.outputAuthority.records.filter(
                (record: any) => record.kind === "exact-compress",
            )
            const observed = new Set<string>()
            for (let index = 1; index <= partCount; index++) {
                const record = exactRecords.find((candidate: any) =>
                    candidate.storedSummary.includes(`staging-summary-${index}`),
                )
                assert.ok(record, `summary ${index} has an exact record`)
                assert.equal(record.authoredKey.callId, `call-compress-${index}`)
                assert.equal(record.authoredKey.partIndex, index - 1)
                observed.add(record.authoredKey.callId)
            }
            assert.equal(observed.size, partCount)
        })

        it(`${partCount}-part: lower authored part indexes receive lower block IDs`, async () => {
            const { state } = await runCp055ParallelCompressFixture(partCount)
            const exactRecords = state.outputAuthority.records.filter(
                (record: any) => record.kind === "exact-compress",
            )
            const authoredOrder = [...exactRecords].sort(
                (left: any, right: any) =>
                    left.authoredKey.partIndex - right.authoredKey.partIndex,
            )
            assert.deepEqual(
                authoredOrder.map((record: any) => record.createdBlockId),
                Array.from({ length: partCount }, (_, index) => index + 1),
            )
        })
    }

    it("falls back to the name scan and degrades when invocation callID is absent", async () => {
        const { state, entries, stagedAuthoredKeys } =
            await runCp055ParallelCompressFixture(2, false)
        const unresolved = entries.filter(
            (entry) => entry.message === COMMIT_BOUNDARY_UNRESOLVED,
        )
        const exactRecords = state.outputAuthority.records.filter(
            (record: any) => record.kind === "exact-compress",
        )

        assert.deepEqual(stagedAuthoredKeys, [undefined, undefined])
        assert.equal(unresolved.length, 1)
        assert.equal(
            unresolved[0].fields.errors.filter((error: string) =>
                error.startsWith("missing-authored-key:"),
            ).length,
            2,
        )
        assert.equal(exactRecords.length, 0)
        assert.equal(state.pendingDegradeWarnings, 1)
        // CP-038 F-5 NEGATIVE CONTROL (ported from commit-degrade-observability, whose v1
        // overflow-preflight driver was removed): the compile-invalid degrade returns before
        // the resolution-success observation, so the bound line above is not emitted here.
        assert.equal(entries.filter((entry) => entry.message === "Commit boundary bound").length, 0)
    })
})

describe("CP-ctx-055 C3 — every staging handler receives invocation identity", () => {
    it("extract-distill stages each target under its invoking call", async () => {
        const state = makeState()
        addManageable(state, "call_otherraaa", "msg0001-other1")
        const config = makeConfig()
        const messages = [
            userMessage(),
            assistantMessage([
                toolPart("call_read01aaaa"),
                toolPart("call_otherraaa", "read", "OTHER OUTPUT ".repeat(120)),
            ]),
            assistantMessage(
                [
                    {
                        ...toolPart("call-extract-distill-1", "extract-distill", "", {}),
                        id: "part-extract-distill-1",
                    },
                    {
                        ...toolPart("call-extract-distill-2", "extract-distill", "", {}),
                        id: "part-extract-distill-2",
                    },
                ],
                "distill-authoring",
                300,
            ),
        ]
        const distill = createDistillTool(
            context(state, makeClient(messages, { prompts: [] }), config),
        ) as any

        await distill.execute(
            { targets: [{ id: "msg0001-other1", distillation: "second" }] },
            {
                sessionID: null,
                messageID: "distill-authoring",
                callID: "call-extract-distill-2",
            },
        )
        await distill.execute(
            { targets: [{ id: "msg0001-read01", distillation: "first" }] },
            {
                sessionID: null,
                messageID: "distill-authoring",
                callID: "call-extract-distill-1",
            },
        )

        assert.deepEqual(
            state.stagedOps.map((operation: any) => operation.authoredKey?.callId),
            ["call-extract-distill-2", "call-extract-distill-1"],
        )
    })

    it("tool-output prune stages each target under its invoking call", async () => {
        const state = makeState()
        addManageable(state, "call_otherraaa", "msg0001-other1")
        const config = makeConfig()
        const messages = [
            userMessage(),
            assistantMessage([toolPart("call_read01aaaa"), toolPart("call_otherraaa")]),
            assistantMessage(
                [
                    { ...toolPart("call-prune-1", "prune", "", {}), id: "part-prune-1" },
                    { ...toolPart("call-prune-2", "prune", "", {}), id: "part-prune-2" },
                ],
                "prune-authoring",
                300,
            ),
        ]
        const prune = createPruneTool(
            context(state, makeClient(messages, { prompts: [] }), config),
        ) as any

        await prune.execute(
            { ids: ["msg0001-other1"] },
            { sessionID: null, messageID: "prune-authoring", callID: "call-prune-2" },
        )
        await prune.execute(
            { ids: ["msg0001-read01"] },
            { sessionID: null, messageID: "prune-authoring", callID: "call-prune-1" },
        )

        assert.deepEqual(
            state.stagedOps.map((operation: any) => operation.authoredKey?.callId),
            ["call-prune-2", "call-prune-1"],
        )
    })

    it("block prune stages each target under its invoking call", async () => {
        const state = makeState()
        seedCurrentLegacyBlocks(state, [
            { blockId: 1, anchorMessageId: "block-one", summary: "block one summary" },
            { blockId: 2, anchorMessageId: "block-two", summary: "block two summary" },
        ])
        state.promotedCallIds.add(blockGrantKey(1))
        state.promotedCallIds.add(blockGrantKey(2))
        const config = makeConfig()
        const messages = [
            userMessage(),
            assistantMessage([text("first block anchor")], "block-one", 200),
            assistantMessage([text("second block anchor")], "block-two", 300),
            assistantMessage(
                [
                    { ...toolPart("call-prune-1", "prune", "", {}), id: "part-prune-1" },
                    { ...toolPart("call-prune-2", "prune", "", {}), id: "part-prune-2" },
                ],
                "prune-authoring",
                400,
            ),
        ]
        const prune = createPruneTool(
            context(state, makeClient(messages, { prompts: [] }), config),
        ) as any

        await prune.execute(
            { ids: ["b2"] },
            { sessionID: null, messageID: "prune-authoring", callID: "call-prune-2" },
        )
        await prune.execute(
            { ids: ["b1"] },
            { sessionID: null, messageID: "prune-authoring", callID: "call-prune-1" },
        )

        assert.deepEqual(
            state.stagedOps.map((operation: any) => operation.authoredKey?.callId),
            ["call-prune-2", "call-prune-1"],
        )
    })
})

async function runCp055ConcurrentExecuteFixture(): Promise<{
    state: any
    entries: Array<{ level: string; message: string; fields: any }>
    persistenceWrites: number
}> {
    const state = makeState()
    state.sessionId = "ses_cp055_parallel_execute"
    stageOperation(state, {
        tool: "prune",
        callIDs: ["call_read01aaaa"],
        plannedDelta: 200,
        origins: new Map(),
        authoredKey: {
            messageOrdinal: 1,
            messageId: "read-authoring",
            messageCreatedAt: 200,
            partIndex: 0,
            partId: "part-read",
            callId: "call_read01aaaa",
        },
    })
    const messages = [
        userMessage(),
        assistantMessage(
            [{ ...toolPart("call_read01aaaa"), id: "part-read" }],
            "read-authoring",
            200,
        ),
        assistantMessage(
            [
                {
                    ...toolPart("call-execute-1", "execute-management", "", {}),
                    id: "part-execute-1",
                },
                {
                    ...toolPart("call-execute-2", "execute-management", "", {}),
                    id: "part-execute-2",
                },
            ],
            "execute-authoring",
            300,
        ),
    ]
    // CP-ctx-074 S-31 (necessity recheck N1): v1 fetched each invocation's messages BEFORE the
    // mutation lane and persisted through the sidecar writer; this fixture held both fetches at a
    // barrier and the first sidecar write at a gate. On 3.x each invocation reads its view inside
    // the lane and persists through the Core commit, so the barrier would deadlock. Both
    // invocations still pass the empty-queue guard before either awaits (the guard is synchronous
    // at entry), and the first COMMIT is held until both are in flight; persistenceWrites
    // counts commits. The assertions below are unchanged.
    for (const message of messages) message.info.sessionID = state.sessionId
    acceptExecutionReading(state, messages)
    const persistEntered = cp055Deferred()
    const releasePersist = cp055Deferred()
    let persistenceWrites = 0
    const client: any = {
        session: {
            messages: async () => ({ data: messages }),
            prompt: async () => {},
        },
        tui: { showToast: async () => {} },
    }
    const { logger, entries } = cp055RecordingLogger()
    const execute = createExecuteTool({
        client,
        config: makeConfig(),
        workingDirectory: "",
        logger,
        getState: () => state,
        commitPolicyGraph: async () => {
            persistenceWrites++
            if (persistenceWrites === 1) {
                persistEntered.resolve()
                await releasePersist.promise
            }
        },
    } as any) as any

    try {
        const first = execute.execute(
            {},
            {
                sessionID: null,
                messageID: "execute-authoring",
                callID: "call-execute-1",
            },
        )
        const second = execute.execute(
            {},
            {
                sessionID: null,
                messageID: "execute-authoring",
                callID: "call-execute-2",
            },
        )
        await persistEntered.promise
        releasePersist.resolve()
        await Promise.all([first, second])
    } finally {
        releasePersist.resolve()
    }

    return { state, entries, persistenceWrites }
}

describe("CP-ctx-055 §8.3 — concurrent execute attribution", () => {
    it("both execute calls resolve their own distinct boundary", async () => {
        const { entries } = await runCp055ConcurrentExecuteFixture()
        const resolved = entries.filter((entry) => entry.message === "Commit boundary resolved")
        assert.equal(resolved.length, 2)
        assert.deepEqual(
            new Set(resolved.map((entry) => entry.fields.callId)),
            new Set(["call-execute-1", "call-execute-2"]),
        )
        assert.equal(
            resolved.every((entry) => entry.fields.keyedBy === "invocation-callID"),
            true,
        )
    })

    it("exactly one invocation applies the nonempty queue", async () => {
        const { entries } = await runCp055ConcurrentExecuteFixture()
        const nonzero = entries.filter(
            (entry) => entry.message === "Queue executed" && entry.fields.count > 0,
        )
        assert.equal(nonzero.length, 1)
        assert.equal(nonzero[0].fields.count, 1)
    })

    it("the serialized second invocation completes as a clean zero-op", async () => {
        const { entries, persistenceWrites } = await runCp055ConcurrentExecuteFixture()
        const zero = entries.filter(
            (entry) => entry.message === "Queue executed" && entry.fields.count === 0,
        )
        assert.equal(zero.length, 1)
        assert.equal(persistenceWrites, 2)
    })

    it("the second invocation adds no output revision or compression record", async () => {
        const { state } = await runCp055ConcurrentExecuteFixture()
        assert.equal(state.outputAuthority.outputs.revisions["call_read01aaaa"].revisions.length, 1)
        assert.deepEqual(state.outputAuthority.records, [])
    })

    it("neither invocation degrades", async () => {
        const { state, entries } = await runCp055ConcurrentExecuteFixture()
        assert.equal(
            entries.filter((entry) => entry.message === COMMIT_BOUNDARY_UNRESOLVED).length,
            0,
        )
        assert.equal(state.pendingDegradeWarnings, 0)
    })
})

describe("CP-ctx-055 C4 — commit-boundary keying observability", () => {
    it("reports tool-scan when the invocation identifier is absent", async () => {
        const state = makeState()
        stageOperation(state, {
            tool: "prune",
            callIDs: ["call_read01aaaa"],
            plannedDelta: 200,
            origins: new Map(),
            authoredKey: {
                messageOrdinal: 1,
                messageId: "read-authoring",
                messageCreatedAt: 200,
                partIndex: 0,
                partId: "part-read",
                callId: "call_read01aaaa",
            },
        })
        const messages = [
            userMessage(),
            assistantMessage(
                [{ ...toolPart("call_read01aaaa"), id: "part-read" }],
                "read-authoring",
                200,
            ),
            assistantMessage(
                [
                    {
                        ...toolPart("call-execute", "execute-management", "", {}),
                        id: "part-execute",
                    },
                ],
                "execute-authoring",
                300,
            ),
        ]
        const { logger, entries } = cp055RecordingLogger()
        acceptExecutionReading(state, messages)
        const execute = createExecuteTool({
            client: makeClient(messages, { prompts: [] }),
            config: makeConfig(),
            workingDirectory: "",
            logger,
            getState: () => state,
        } as any) as any

        await execute.execute({}, { sessionID: null, messageID: "execute-authoring" })

        const resolved = entries.filter((entry) => entry.message === "Commit boundary resolved")
        assert.equal(resolved.length, 1)
        assert.equal(resolved[0].fields.callId, "call-execute")
        assert.equal(resolved[0].fields.keyedBy, "tool-scan")
    })
})
