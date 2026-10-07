/**
 * CP-ctx-065 readers stream — the §12.1 cases the coverage review found reached only through
 * helper-initialized state, rebuilt here through ICM's real handlers.
 *
 * Every phase in this file is opened the way production opens it (capacity entry inside the real
 * transform, or a real compact `handleInitManagement` from inactive); every staged operation and
 * grant comes from the real producers (`promote`, `prune`, `compress`); applications run through
 * the real `execute-management` tool or overflow's queue application inside the real transform.
 * The host is faked only where it must be: storage is an array the test edits as the host would,
 * provider usage is written onto assistant records, and the H2 writer records what ICM asks it to
 * store.
 *
 * What these do NOT establish: integration with a real host, SAMS or provider. That remains the
 * integration harness's.
 */
import { after, before, beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { createChatMessageTransformHandler, createCommandExecuteHandler } from "../lib/hooks.js"
import { createSessionState } from "../lib/state/state.js"
import { __setPhysicalWriteForTests } from "../lib/state/persistence.js"
import { __resetLanesForTests } from "../lib/state/mutation-lane.js"
import { resolveEnrolledContextAwarenessPolicy } from "../lib/config.js"
import { handleInitManagement } from "../lib/commands/init-management.js"
import { handlePromote } from "../lib/commands/promote.js"
import { analyzeTokens } from "../lib/commands/context.js"
import { createCompressTool } from "../lib/tools/compress.js"
import { createPruneTool } from "../lib/tools/prune.js"
import { createExecuteTool } from "../lib/tools/execute.js"
import { mintCallIdFragment } from "../lib/ref-grammar.js"
import {
    buildAsyncRegionContext,
    materializeRegionAt,
} from "../lib/messages/target-classification.js"
import { isIcmGeneratedMessage } from "../lib/messages/utils.js"
import {
    countInformational,
    resolveInformationalBasis,
} from "../lib/messages/informational-basis.js"
import type { NoticeStoreInput } from "../lib/request-context.js"
import { observeTestReadingRequest } from "./ordinary-epoch-fixture.js"
import { storedNotice } from "./cp065-golden-fixture.js"

const TEST_XDG = join(tmpdir(), `icm-cp065-handler-paths-${process.pid}-${Date.now()}`)
// Not restored: a queued save may still await its physical write (see `persistence.ts`).
process.env.XDG_DATA_HOME = TEST_XDG
after(async () => rm(TEST_XDG, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
before(() => __setPhysicalWriteForTests(async () => {}))
after(() => __setPhysicalWriteForTests(null))
beforeEach(() => __resetLanesForTests())

const SES = "ses_cp065_handler_paths"
const PROVIDER = "provider-a"
const MODEL_A = "model-a"
const MODEL_B = "model-b"
const IDENTITY_A = { providerId: PROVIDER, modelId: MODEL_A, apiModelId: "api-a" }
const FIELDS = { agent: "test-agent", model: { providerID: PROVIDER, modelID: MODEL_A } }

const FIXTURE = JSON.parse(
    readFileSync(
        fileURLToPath(new URL("./fixtures/opencode-task-return-envelopes.json", import.meta.url)),
        "utf8",
    ),
)
const CHILD: string = FIXTURE.childSessionId
const envelope = (name: string): string => FIXTURE.cases.find((c: any) => c.name === name).text

// --- a logger that keeps what ICM reports --------------------------------------------------------

interface Captured {
    logger: any
    events: Array<{ level: string; message: string; data: any }>
    saw: (message: string) => any[]
}
function capture(): Captured {
    const events: Captured["events"] = []
    const record =
        (level: string) =>
        (message: string, data?: any): void =>
            void events.push({ level, message, data })
    const logger: any = {
        debug: record("debug"),
        info: record("info"),
        warn: record("warn"),
        error: record("error"),
        async saveContext() {},
    }
    logger.forSession = () => logger
    return {
        logger,
        events,
        saw: (message) => events.filter((e) => e.message === message).map((e) => e.data),
    }
}

// --- host-shaped records -------------------------------------------------------------------------

const text = (id: string, body: string, extra: any = {}): any => ({
    type: "text",
    id: `${id}_t`,
    messageID: id,
    sessionID: SES,
    text: body,
    ...extra,
})
const user = (id: string, created: number, body = `do the work ${id}`): any => ({
    info: { id, sessionID: SES, role: "user", time: { created }, ...FIELDS },
    parts: [text(id, body)],
})
const callback = (id: string, created: number, body: string): any => ({
    info: { id, sessionID: SES, role: "user", time: { created }, ...FIELDS },
    // A host part ID (`prt_…`): the async-return classifier admits no other shape.
    parts: [
        {
            type: "text",
            id: `prt_${id}000000000000000000`,
            messageID: id,
            sessionID: SES,
            synthetic: true,
            text: body,
        },
    ],
})
const tool = (
    messageId: string,
    callID: string,
    name: string,
    output: string,
    input: any = {},
    extra: any = {},
): any => ({
    type: "tool",
    id: `${messageId}_${callID}`,
    messageID: messageId,
    sessionID: SES,
    callID,
    tool: name,
    state: { status: "completed", input, output, ...extra },
})
const assistant = (
    id: string,
    created: number,
    parts: any[],
    tokens?: any,
    model = MODEL_A,
): any => ({
    info: {
        id,
        sessionID: SES,
        role: "assistant",
        providerID: PROVIDER,
        modelID: model,
        time: { created, completed: created + 1 },
        ...(tokens ? { finish: "stop", tokens } : {}),
    },
    parts: [
        { type: "step-start", id: `${id}_ss` },
        ...parts,
        { type: "step-finish", id: `${id}_sf` },
    ],
})
const usage = (input: number, output = 500): any => ({
    input,
    output,
    reasoning: 0,
    cache: { read: 0, write: 0 },
})

// --- the plugin's environment --------------------------------------------------------------------

function hostConfig(mode: "optimize" | "compact" = "optimize"): any {
    return {
        compactionAuto: false,
        compactionReserved: 20_000,
        snapshots: "off",
        manageNotification: "off",
        contextAwareness: {
            enabled: true,
            mode,
            thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
            accumulationInterval: { cyclic: 0, optimize: 175_000, compact: 250_000 },
            assessmentStepLimit: 6,
            hardFloor: { enabled: true, retentionPct: 0.5 },
            promotion: { enabled: true },
            reset: { enabled: true, cyclicTriggerCount: 4 },
            sunsetSteps: 6,
            stepProtection: 0,
            modeAutoThreshold: 300_000,
            modelModes: {},
            agentModes: {},
            agentOverrides: {},
            disabledAgents: [],
            statusInjection: "event-gated",
            positionHints: true,
            topologyAtCheckpoint: false,
            overflowProtection: {
                enabled: true,
                safetyMargin: 2_000,
                operationalRoom: 4_000,
                deprioritizeBelowTokens: 100,
                maxWithheldOutputs: 16,
                reRunSafeTools: ["read"],
                excludedTools: [],
            },
        },
        tools: {
            settings: { protectedTools: ["task"] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "allow", showCompression: false, protectedTools: ["task"] },
            prune: { permission: "allow" },
        },
        protectedFilePatterns: [],
        protectedUserMessages: true,
        commands: { enabled: true, protectedTools: [] },
        stepProtection: { enabled: false, steps: 4 },
        hostPermissions: { agentToolPermissions: new Map() },
    }
}

interface Host {
    stored: any[]
    prompts: string[]
    client: any
}
function host(stored: any[], limit = { context: 1_000_000, output: 32_000 }): Host {
    const h: Host = { stored, prompts: [], client: null }
    const model = (id: string, api: string) => ({
        id,
        providerID: PROVIDER,
        api: { id: api },
        limit,
    })
    h.client = {
        config: {
            providers: async () => ({
                data: {
                    providers: [
                        {
                            id: PROVIDER,
                            models: {
                                [MODEL_A]: model(MODEL_A, "api-a"),
                                [MODEL_B]: model(MODEL_B, "api-b"),
                            },
                        },
                    ],
                    default: { [PROVIDER]: MODEL_A },
                },
                request: {},
                response: {},
            }),
        },
        session: {
            messages: async () => ({ data: h.stored }),
            prompt: async (request: any) =>
                void h.prompts.push(
                    request.body.parts.map((part: any) => part.text ?? "").join("\n"),
                ),
        },
        tui: { showToast: async () => {} },
    }
    return h
}

function sessionState(config: any): any {
    const state: any = createSessionState()
    state.sessionId = SES
    state.agentName = "test-agent"
    state.modelId = MODEL_A
    state.enrolledContextAwareness = resolveEnrolledContextAwarenessPolicy(
        config.contextAwareness,
        "test-agent",
    )
    return state
}

/** One request preparation through the real transform. Returns the request it produced. */
async function prepare(
    state: any,
    config: any,
    h: Host,
    log: Captured,
    messages: any[],
    input: any = {},
): Promise<any[]> {
    const output = { messages: structuredClone(messages) }
    await createChatMessageTransformHandler(
        h.client,
        new Map([[SES, state]]),
        log.logger,
        config,
    )(input, output)
    return output.messages
}

/** The H4 input of a host carrying CP-ocp-048, with a fake H2 writer that records each store. */
function h4(
    responseID: string,
    requestOnly: "allow" | "refuse",
    writes: NoticeStoreInput[],
    model = MODEL_A,
): any {
    return {
        sessionID: SES,
        responseID,
        model: { providerID: PROVIDER, modelID: model },
        notices: {
            requestOnly,
            store: async (input: NoticeStoreInput) => {
                writes.push(input)
                return "stored"
            },
        },
        purpose: "prompt",
    }
}

const toolCtx = (messageID: string, callID: string): any => ({
    sessionID: SES,
    messageID,
    callID,
    ask: async () => {},
})
const toolEnv = (state: any, config: any, h: Host, log: Captured): any => ({
    client: h.client,
    config,
    workingDirectory: "",
    logger: log.logger,
    getState: () => state,
})
const promote = (state: any, config: any, h: Host, log: Captured, refs: string[]) =>
    handlePromote({
        client: {},
        state,
        config,
        logger: log.logger,
        sessionId: SES,
        messages: h.stored,
        args: refs,
    } as any)

const tagOf = (request: any[], id: string): string | null => {
    const message = request.find((m) => m.info.id === id)
    for (const part of message?.parts ?? []) {
        const match = /<icm-id>(msg\d+)<\/icm-id>/.exec(part?.text ?? "")
        if (match) return match[1]
    }
    return null
}
const outputOf = (request: any[], callID: string): string | undefined => {
    for (const message of request)
        for (const part of message.parts ?? [])
            if (part?.type === "tool" && part.callID === callID) return part.state?.output
    return undefined
}

// =================================================================================================
// D3 — a numbering rebuild inside a phase that is actually open
// =================================================================================================

const OUT = {
    a1: "OUT A1 ".repeat(60),
    a2: "OUT A2 ".repeat(60),
    a3: "SYNC TASK RESULT ".repeat(60),
    keep: "OUT KEEP ".repeat(60),
}

/**
 * u1 · a1 read · a2 read (deleted later) · a3 sync task (protected) · a_keep read · a_start
 * background task · cb its callback · a_txt text · a_read the capacity reading · a_mgmt the
 * management response. `a3` and `a_keep` carry calls whose minted fragments are both `cccccc`, so
 * after `a2` goes, the number `a3` held (msg0003) belongs to `a_keep` and a stale key would name
 * the wrong output in a ref the agent can type.
 */
function d3History(): any[] {
    return [
        user("u1", 1),
        assistant("a1", 2, [
            tool("a1", "call_aaaaaa111", "read", OUT.a1, { filePath: "/w/a1.txt" }),
        ]),
        assistant("a2", 3, [
            tool("a2", "call_bbbbbb222", "read", OUT.a2, { filePath: "/w/a2.txt" }),
        ]),
        assistant("a3", 4, [
            tool("a3", "call_cccccc333", "task", OUT.a3, { description: "sync check" }),
        ]),
        assistant("a_keep", 5, [
            tool("a_keep", "call_cccccc444", "read", OUT.keep, { filePath: "/w/keep.txt" }),
        ]),
        assistant("a_start", 6, [
            tool(
                "a_start",
                "call_start01",
                "task",
                envelope("running.started"),
                { description: "run the analysis" },
                {
                    metadata: {
                        background: true,
                        sessionId: CHILD,
                        jobId: CHILD,
                        parentSessionId: SES,
                    },
                },
            ),
        ]),
        callback("cb", 7, envelope("completed.plain")),
        assistant("a_txt", 8, [text("a_txt", "A WORKING NOTE ".repeat(60))]),
        assistant("a_read", 9, [text("a_read", "reading step")], usage(880_000)),
        assistant("a_mgmt", 10, [
            tool("a_mgmt", "c-prune", "prune", ""),
            tool("a_mgmt", "c-cmp", "compress", ""),
            tool("a_mgmt", "c-exec", "execute-management", ""),
        ]),
    ]
}

/**
 * Capacity entry inside the real transform, then real grants and real staging. Returns the state
 * as the agent leaves it before anything is deleted.
 */
async function openPhaseWithStagedWork() {
    const config = hostConfig("optimize")
    const state = sessionState(config)
    const log = capture()
    const h = host(d3History())
    await observeTestReadingRequest(state, "a_read", IDENTITY_A)
    await observeTestReadingRequest(state, "a_mgmt", IDENTITY_A)

    const opened = await prepare(state, config, h, log, h.stored)
    assert.equal(state.contextAwareness.managementPhaseActive, true, "FIXTURE GUARD: phase open")
    assert.equal(state.phaseReason, "capacity-threshold", "FIXTURE GUARD: opened by capacity")
    assert.equal(tagOf(opened, "a3"), null, "assistant records carry no tag")

    const granted = await promote(state, config, h, log, ["msg0003-cccccc", "msg0006"])
    assert.equal(granted.success, true, granted.message)

    const pruned = await createPruneTool(toolEnv(state, config, h, log)).execute(
        { ids: ["msg0001-aaaaaa", "msg0003-cccccc", "msg0006-task_result"] },
        toolCtx("a_mgmt", "c-prune"),
    )
    const compressed = await createCompressTool(toolEnv(state, config, h, log)).execute(
        {
            topic: "Working note",
            content: {
                startId: "msg0007",
                endId: "msg0007",
                summary: "the working note, kept short",
            },
        },
        toolCtx("a_mgmt", "c-cmp"),
    )
    return { config, state, log, h, pruned, compressed }
}

const fragment = (callID: string): string => mintCallIdFragment(callID, [callID])

describe("CP-ctx-065 P19 — a numbering rebuild inside an open phase, through the real handlers", () => {
    it("after a deletion, compound and region refs resolve to the same calls and region; staged targets, grants and execution are unchanged", async () => {
        const { config, state, log, h } = await openPhaseWithStagedWork()
        assert.equal(fragment("call_cccccc333"), "cccccc", "FIXTURE GUARD: confusable fragments")
        assert.equal(fragment("call_cccccc444"), "cccccc")
        assert.equal(state.manageableIdMap.get("msg0003-cccccc"), "call_cccccc333")
        assert.equal(state.manageableIdMap.get("msg0004-cccccc"), "call_cccccc444")
        assert.equal(state.manageableIdMap.get("msg0002-bbbbbb"), "call_bbbbbb222")
        const regionBefore = state.asyncRegionListMap.get("msg0006-task_result")
        assert.ok(regionBefore, "FIXTURE GUARD: the callback promotion minted the region entry")
        const staged = structuredClone(state.stagedOps)
        assert.deepEqual(
            staged.map((op: any) => op.tool).sort(),
            ["compress", "prune", "prune"],
            "FIXTURE GUARD: one tool-output prune, one region prune, one compress",
        )
        const grants = [...state.promotedCallIds].sort()

        // The delete route removes a2; the host's storage and its next loaded history agree.
        h.stored = h.stored.filter((m) => m.info.id !== "a2")
        const request = await prepare(state, config, h, log, h.stored)

        assert.equal(log.saw("Message numbering rebuilt from stored history").length, 1)
        assert.equal(state.contextAwareness.managementPhaseActive, true, "the phase stayed open")
        assert.equal(state.messageRefs.byRawId.get("a3"), "msg0002")
        assert.equal(state.messageRefs.byRawId.get("a_keep"), "msg0003")
        assert.equal(state.messageRefs.byRawId.get("cb"), "msg0005")
        assert.equal(tagOf(request, "cb"), "msg0005", "the tag the model reads")

        // The ref the agent can now type for each output names the call it named before.
        assert.equal(state.manageableIdMap.get("msg0001-aaaaaa"), "call_aaaaaa111")
        assert.equal(state.manageableIdMap.get("msg0002-cccccc"), "call_cccccc333")
        assert.equal(
            state.manageableIdMap.get("msg0003-cccccc"),
            "call_cccccc444",
            "msg0003-cccccc now names a_keep's output, never a3's",
        )
        assert.equal(
            [...state.manageableIdMap.values()].includes("call_bbbbbb222"),
            false,
            "the deleted message's entry is dropped",
        )
        assert.equal(state.asyncRegionListMap.has("msg0006-task_result"), false)
        const regionAfter = state.asyncRegionListMap.get("msg0005-task_result")
        assert.equal(regionAfter?.regionKey, regionBefore.regionKey, "the same region")
        assert.equal(regionAfter?.messageRef, "msg0005")
        const resolved = materializeRegionAt(
            buildAsyncRegionContext(state, h.stored),
            state.messageRefs.byRef.get("msg0005"),
            "task_result",
            "msg0005-task_result",
        )
        const stagedRegion = staged.find((op: any) => op.regions)?.regions[0]
        assert.equal(resolved.resolution.kind, "present")
        assert.equal((resolved.resolution as any).key, stagedRegion.regionKey)

        // Both sides cloned: the queue's null-prototype maps would otherwise differ by prototype alone.
        assert.deepEqual(
            structuredClone(state.stagedOps),
            staged,
            "staged operations hold raw identities",
        )
        assert.deepEqual([...state.promotedCallIds].sort(), grants, "grants hold raw identities")

        // The queue still executes on the outputs the agent chose.
        const executed = await createExecuteTool(toolEnv(state, config, h, log)).execute(
            {},
            toolCtx("a_mgmt", "c-exec"),
        )
        assert.match(executed, /^Executed: 3 ops/)
        const after = await prepare(state, config, h, log, h.stored)
        // Body presence, not string equality: the rendered request can reframe an untouched body.
        const holds = (callID: string, body: string): boolean =>
            (outputOf(after, callID) ?? "").includes(body.trim())
        assert.equal(holds("call_aaaaaa111", OUT.a1), false, "a1's output was pruned")
        assert.equal(holds("call_cccccc333", OUT.a3), false, "a3's output was pruned")
        assert.equal(
            holds("call_cccccc444", OUT.keep),
            true,
            "CONFUSABLE: a_keep's output, now under a3's old number, is untouched",
        )
        assert.equal(
            after.some((m) => m.info.id === "a_txt"),
            false,
            "the compressed message left the request",
        )
    })

    it("NEGATIVE CONTROL: with nothing deleted the open phase's maps and numbers are left exactly as they were", async () => {
        const { config, state, log, h } = await openPhaseWithStagedWork()
        const refs = new Map(state.messageRefs.byRawId)
        const map = [...state.manageableIdMap.entries()].sort()
        const regions = [...state.asyncRegionListMap.keys()].sort()
        const staged = structuredClone(state.stagedOps)

        await prepare(state, config, h, log, h.stored)

        assert.equal(log.saw("Message numbering rebuilt from stored history").length, 0)
        assert.deepEqual(state.messageRefs.byRawId, refs)
        assert.deepEqual([...state.manageableIdMap.entries()].sort(), map)
        assert.deepEqual([...state.asyncRegionListMap.keys()].sort(), regions)
        assert.deepEqual(structuredClone(state.stagedOps), staged)
    })
})

// =================================================================================================
// F1-F3 - the first reading after a compact manual entry, on both application paths
// =================================================================================================

const IDENTITY_B = { providerId: PROVIDER, modelId: MODEL_B, apiModelId: "api-b" }
const START_STATE = "SESSION START STATE ".repeat(50)
const OPENING = "OPENING INSTRUCTION ".repeat(20)
const BIG_READ = "FILE LINE ".repeat(6_000)
/** Small enough that a2's later read crosses overflow's trigger; the opening steps stay below it. */
const F_LIMIT = { context: 12_000, output: 2_000 }
const FIRST_TOKENS = {
    positive: { input: 900, output: 500, reasoning: 0, cache: { read: 0, write: 0 } },
    allZero: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    outputOnly: { input: 0, output: 500, reasoning: 0, cache: { read: 0, write: 0 } },
} as const
type FirstShape = keyof typeof FIRST_TOKENS

const startState = (): any => storedNotice("n_ctx", 0, "context", START_STATE, "sams", FIELDS, SES)
const NOTICE_TEXT: string = startState().parts[0].text
const initPart = tool("a2", "call-init", "bash", "Management phase initiated.", {
    command: "icm-cmd init-management",
})
const compressPart = tool("a2", "c-cmp", "compress", "")
const executePart = tool("a2", "c-exec", "execute-management", "")
const readPart = tool("a2", "c-read", "read", BIG_READ, { filePath: "/w/big.txt" })
const allText = (message: any): string =>
    (message.parts ?? [])
        .filter((p: any) => p?.type === "text" && typeof p.text === "string")
        .map((p: any) => p.text)
        .join("\n")
const mapFixed = (text: string): number | null => {
    const match = /^fixed\s+~(\d+)\s/m.exec(text)
    return match ? Number(match[1]) : null
}

/**
 * The SAMS start state, the opening instruction, and a first response of the given shape; then
 * request 2 is prepared under `"refuse"` (compact), and response a2 enters management with a real
 * compact `init-management`, promotes the start state and stages its compression - all through
 * the real command and tools. Returns before anything is applied.
 */
async function compactEntryAndStage(shape: FirstShape, summary: string, explicit: boolean) {
    const config = hostConfig("compact")
    const state = sessionState(config)
    const log = capture()
    const writes: NoticeStoreInput[] = []
    const h = host(
        [startState(), user("u1", 1, OPENING), assistant("a1", 2, [], FIRST_TOKENS[shape])],
        F_LIMIT,
    )
    for (const id of ["a1", "a2", "a3", "a4"])
        await observeTestReadingRequest(state, id, IDENTITY_A)

    await prepare(state, config, h, log, h.stored, h4("a2", "refuse", writes))
    assert.equal(state.resolvedMode, "compact", "FIXTURE GUARD: compact under refuse")
    assert.equal(state.contextAwareness.managementPhaseActive, false, "FIXTURE GUARD: inactive")

    h.stored.push(assistant("a2", 3, [initPart, compressPart, ...(explicit ? [executePart] : [])]))
    const entered = await handleInitManagement({
        client: h.client,
        state,
        config,
        logger: log.logger,
        sessionId: SES,
        messages: h.stored,
        invoker: {
            kind: "tool-call",
            messageId: "a2",
            partId: "a2_call-init",
            callId: "call-init",
        },
    })
    assert.equal(entered.success, true, entered.message)
    assert.equal(state.phaseReason, "optimization-checkpoint", "FIXTURE GUARD: manual entry")
    const granted = await promote(state, config, h, log, ["msg0000"])
    assert.equal(granted.success, true, granted.message)
    const staging = createCompressTool(toolEnv(state, config, h, log)).execute(
        {
            topic: "Session start state",
            content: { startId: "msg0000", endId: "msg0000", summary },
        },
        toolCtx("a2", "c-cmp"),
    )
    return { config, state, log, writes, h, staging }
}

/** Overflow's queue application inside the real transform: a2's large read crosses the trigger. */
async function overflowStep(f: Awaited<ReturnType<typeof compactEntryAndStage>>): Promise<any[]> {
    f.h.stored[3] = assistant("a2", 3, [initPart, compressPart, readPart])
    return prepare(f.state, f.config, f.h, f.log, f.h.stored, h4("a3", "refuse", f.writes))
}
async function explicitStep(f: Awaited<ReturnType<typeof compactEntryAndStage>>) {
    const executed = await createExecuteTool(toolEnv(f.state, f.config, f.h, f.log)).execute(
        {},
        toolCtx("a2", "c-exec"),
    )
    const request = await prepare(
        f.state,
        f.config,
        f.h,
        f.log,
        f.h.stored,
        h4("a3", "refuse", f.writes),
    )
    return { executed, request }
}
const counted = (state: any, body: string): number => {
    const n = countInformational(resolveInformationalBasis(state), body)
    assert.notEqual(n, undefined, "FIXTURE GUARD: the session's informational counter is available")
    return n as number
}

describe("CP-ctx-065 §7.4 — the first reading after a compact manual entry, on both application paths", () => {
    for (const path of ["explicit", "overflow"] as const) {
        it(`POSITIVE INPUT SIDE (${path}): the application runs, and \`fixed\` is the first reading minus the opening text and the start state, before and after it`, async () => {
            const f = await compactEntryAndStage("positive", "SHORT SUMMARY", path === "explicit")
            assert.match(await f.staging, /^Queued compress/)
            const expected =
                FIRST_TOKENS.positive.input -
                counted(f.state, OPENING) -
                counted(f.state, NOTICE_TEXT)
            const before = analyzeTokens(f.state, f.h.stored, { noticeDelivery: "refuse" })
            assert.equal(before.splitUnavailable, null)
            assert.equal(
                before.system,
                expected,
                "the start state is subtracted once, with the opening",
            )

            let request: any[]
            if (path === "explicit") {
                // The step of response a2 between staging and execution: the open phase renders its map.
                await prepare(
                    f.state,
                    f.config,
                    f.h,
                    f.log,
                    f.h.stored,
                    h4("a2", "refuse", f.writes),
                )
                const run = await explicitStep(f)
                assert.match(run.executed, /^Executed: 1 op/)
                request = run.request
            } else {
                request = await overflowStep(f)
                assert.equal(f.log.saw("Overflow queue-execution applied")[0]?.opCount, 1)
            }
            assert.equal(
                request.some((m) => allText(m).includes(START_STATE.trim())),
                false,
                "the start state's text left the request",
            )
            f.h.stored.push(assistant("a3", 4, [], { ...FIRST_TOKENS.positive, input: 4_000 }))
            await prepare(f.state, f.config, f.h, f.log, f.h.stored, h4("a4", "refuse", f.writes))
            const after = analyzeTokens(f.state, f.h.stored, { noticeDelivery: "refuse" })
            assert.equal(
                after.system,
                expected,
                "a later application does not move the first reading",
            )
            const maps = f.writes.map((w) => mapFixed(w.text)).filter((n) => n !== null)
            assert.ok(maps.length > 0, "FIXTURE GUARD: the map rendered")
            for (const fixed of maps) assert.ok(Math.abs((fixed as number) - expected) <= 1)
        })
    }

    it("ALL-ZERO USAGE: after a real compact entry, staging refuses and neither path applies anything or credits anything", async () => {
        const f = await compactEntryAndStage("allZero", "SHORT SUMMARY", true)
        assert.equal(f.state.ordinaryCounterEpoch, null)
        // No accepted reading, so overflow has no projection base either: nothing could cross its trigger.
        assert.equal(f.state.contextAwareness.lastTokenCount, null)
        await assert.rejects(f.staging, /Ordinary counter epoch is not established/)
        assert.equal(f.state.stagedOps.length, 0)

        const { executed, request } = await explicitStep(f)
        assert.match(executed, /^Queue is empty/)
        const overflowRequest = await overflowStep(f)
        assert.equal(f.log.saw("Overflow queue-execution applied").length, 0)
        assert.equal(f.state.overflowQueueAppliedThisStep, undefined)
        for (const rendered of [request, overflowRequest])
            assert.equal(
                rendered.some(
                    (m) => m.info.id === "n_ctx" && allText(m).includes(START_STATE.trim()),
                ),
                true,
                "the start state is still in the request, unchanged",
            )
        assert.equal(f.state.capacityManagementOccurred, false, "no credit")
        assert.equal(f.state.stats.totalManageTokens, 0, "no managed-token credit")
    })

    it("OUTPUT ONLY, NO INPUT SIDE (explicit): a compact manual entry's application is admitted before any positive input-side reading", async () => {
        const f = await compactEntryAndStage("outputOnly", "SHORT SUMMARY", true)
        assert.ok(f.state.ordinaryCounterEpoch, "an output-only reading establishes the epoch")
        assert.match(await f.staging, /^Queued compress/)
        const { executed } = await explicitStep(f)
        assert.match(executed, /^Executed: 1 op/)
    })

    for (const [label, summary, sign] of [
        ["smaller", "S".repeat(40), -1],
        ["larger", "L".repeat(2_000), 1],
    ] as const) {
        it(`OUTPUT ONLY, NO INPUT SIDE (overflow): applied before the first positive reading, a ${label} summary than the start state leaves \`fixed\` ${sign < 0 ? "low" : "high"} by exactly what replaced it minus the start state`, async () => {
            const SYSTEM = 600
            const f = await compactEntryAndStage("outputOnly", summary, false)
            assert.match(await f.staging, /^Queued compress/)
            const request = await overflowStep(f)
            assert.equal(f.log.saw("Overflow queue-execution applied")[0]?.opCount, 1, "admitted")

            // What the application left in the start state's place: one summary, before u1.
            assert.equal(
                isIcmGeneratedMessage(request[0]),
                true,
                "a summary sits where the start state was",
            )
            assert.equal(request[1].info.id, "u1")
            const left = counted(f.state, allText(request[0]))
            const notice = counted(f.state, NOTICE_TEXT)
            assert.equal(
                Math.sign(left - notice),
                sign,
                "FIXTURE GUARD: the summary's size relative to the start state",
            )

            // The first positive input-side reading measures that request. Only the system tier, the
            // opening and what sits in the start state's place are priced: a1 carries no text, and the
            // rest of the request is outside this residual (it is in `fixed` either way).
            f.h.stored.push(
                assistant("a3", 4, [], {
                    input: SYSTEM + counted(f.state, OPENING) + left,
                    output: 500,
                    reasoning: 0,
                    cache: { read: 0, write: 0 },
                }),
            )
            await prepare(f.state, f.config, f.h, f.log, f.h.stored, h4("a4", "refuse", f.writes))
            const fixed = analyzeTokens(f.state, f.h.stored, { noticeDelivery: "refuse" }).system
            assert.equal(
                fixed - SYSTEM,
                left - notice,
                "the residual is what replaced the notice minus the notice",
            )
            assert.equal(Math.sign(fixed - SYSTEM), sign, "its sign follows the summary")
        })
    }
})

// =================================================================================================
// M3 - a model change after a notice is stored
// =================================================================================================

describe("CP-ctx-065 §7.4 — the notices column follows stored history across a model change", () => {
    async function changeModel(storeTheNotice: boolean) {
        const config = hostConfig("optimize")
        const state = sessionState(config)
        const log = capture()
        const writes: NoticeStoreInput[] = []
        const h = host([
            user("u1", 1),
            assistant("a1", 2, [text("a1", "first answer")], usage(880_000)),
        ])
        await observeTestReadingRequest(state, "a1", IDENTITY_A)
        await observeTestReadingRequest(state, "a2", IDENTITY_A)
        await observeTestReadingRequest(state, "a3", IDENTITY_B)

        // Request 2, model A, stored delivery: capacity opens the phase; ICM asks to store its notice.
        await prepare(state, config, h, log, h.stored, h4("a2", "refuse", writes, MODEL_A))
        assert.equal(
            state.contextAwareness.managementPhaseActive,
            true,
            "FIXTURE GUARD: phase open",
        )
        assert.ok(writes.length > 0, "FIXTURE GUARD: ICM asked the host to store a notice")
        h.stored.push(assistant("a2", 3, [text("a2", "second answer")], usage(880_100)))
        if (storeTheNotice)
            h.stored.push(storedNotice("n_icm", 4, "event", writes[0].text, "icm", FIELDS, SES))

        // The user switches to model B, whose policy allows request-only notices.
        const switched = user("u2", 5, "carry on")
        switched.info.model = { providerID: PROVIDER, modelID: MODEL_B }
        h.stored.push(switched)
        await prepare(state, config, h, log, h.stored, h4("a3", "allow", writes, MODEL_B))
        h.stored.push(assistant("a3", 6, [text("a3", "third answer")], usage(880_200), MODEL_B))
        const request = await prepare(
            state,
            config,
            h,
            log,
            h.stored,
            h4("a4", "allow", writes, MODEL_B),
        )

        const handler = createCommandExecuteHandler(
            h.client,
            new Map([[SES, state]]),
            log.logger,
            config,
            "",
        )
        await handler(
            { command: "icm", sessionID: SES, arguments: "context" },
            { parts: [] },
        ).catch((error: any) => {
            if (!String(error?.message).includes("__ICM_CONTEXT_HANDLED__")) throw error
        })
        // This request's map, never the copy inside the stored notice.
        const map = request
            .filter((m) => m.info.id !== "n_icm")
            .map(allText)
            .find((t) => t.includes("<context-topology>"))
        return { state, map, report: h.prompts.at(-1) ?? "" }
    }
    const header = (map: string): string =>
        map.split("\n").find((line) => /\buser\b/.test(line) && /\bassistant\b/.test(line)) ?? ""

    it("a notice stored under model A keeps the map's `notices` column and the Notices row after model B allows request-only notices", async () => {
        const { state, map, report } = await changeModel(true)
        assert.equal(state.requestContext.requestOnly, "allow", "FIXTURE GUARD: model B allows")
        assert.equal(state.requestContext.servingModel?.modelID, MODEL_B)
        assert.equal(state.historyHoldsNotice, true)
        assert.ok(map, "FIXTURE GUARD: this request carries a map")
        assert.match(header(map as string), /\bnotices\b/)
        assert.match(report, /^Notices\s/m)
    })

    it("NEGATIVE CONTROL: the same model change with no notice stored shows no `notices` column and no Notices row", async () => {
        const { state, map, report } = await changeModel(false)
        assert.equal(state.historyHoldsNotice, false)
        assert.ok(map, "FIXTURE GUARD: this request carries a map")
        assert.doesNotMatch(header(map as string), /\bnotices\b/)
        assert.match(report, /^User\s/m, "FIXTURE GUARD: the report rendered")
        assert.doesNotMatch(report, /^Notices\s/m)
    })
})
