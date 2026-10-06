/**
 * CP-ctx-065 readers stream — stored notices as ICM READS them.
 *
 * Covers the §10 rows "ICM turn, human-hold and instruction selection", "Message aliases",
 * "Staged operations, grants and phase maps across a numbering rebuild", "`"context"` notice
 * protection", "Compressed block anchored at a context notice" and "Fixed tier, topology,
 * `/icm context`", and §12.1's "Record and turns" (ICM consumers), "Protection", "Map `notices`
 * column and fixed tier", "First reading" and the numbering/`/undo`/rebuild cases of "Delivery
 * and order".
 *
 * Every notice fixture is built as the host stores it (`storedNotice`): a user-role record with
 * `info.notice = { producer, key, kind }`, `agent`/`model` copied onto the record, and one
 * synthetic text part in the `<notice producer="…">` wrapper. Each positive case is paired with a
 * confusable negative — above all, ordinary user text that IMITATES the wrapper, which is not a
 * notice, because the marker on the record governs and never the text or the part flags.
 *
 * What these do NOT establish (§12.1's preamble): they drive ICM's real transform handler, tools,
 * renderer and commands over host-shaped arrays, not a real host. Integration with the host and
 * SAMS belongs to the integration audit.
 */
import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { applyQueueOnOverflowPreflight, createChatMessageTransformHandler } from "../lib/hooks.js"
import { createSessionState, restoreFromPersistence } from "../lib/state/state.js"
import { __setPhysicalWriteForTests, saveSessionState } from "../lib/state/persistence.js"
import {
    assignMessageRefs,
    findDeletedNumberedMessages,
    isFullStoredHistory,
    rebuildNumberingIfDeleted,
    reconcileTransformNumbering,
} from "../lib/message-ids.js"
import { mintCallIdFragment } from "../lib/ref-grammar.js"
import {
    createSyntheticUserMessage,
    getInstructionBeingExecuted,
    isIcmGeneratedMessage,
    isIcmTurnBoundaryMessage,
    isProtectedUserMessage,
    isUserAuthoredMessage,
    isVisibleHostUserMessage,
    messageGrantKey,
} from "../lib/messages/utils.js"
import { isNoticeMessage } from "../lib/messages/notice.js"
import { getCompressedBlockMetadataDonor, getLastUserMessage } from "../lib/shared-utils.js"
import { applyManagement } from "../lib/messages/apply-management.js"
import { buildTopologyView } from "../lib/messages/topology-adapter.js"
import { COUNTER_CAUSES, FIXED_TIER_CAUSES } from "../lib/messages/context-observation.js"
import { analyzeTokens, handleContextCommand } from "../lib/commands/context.js"
import { handlePromote } from "../lib/commands/promote.js"
import { createCompressTool } from "../lib/tools/compress.js"
import { createExecuteTool } from "../lib/tools/execute.js"
import { resolveAuthoredKey, stageOperation } from "../lib/state/staged-queue.js"
import {
    createOrdinaryBodyCounter,
    type OrdinaryBodyCounter,
    type OrdinaryBodyCounterDescriptor,
    type OrdinaryCounterRegistry,
} from "../lib/accounting/ordinary-body-counter.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { withLegacyProtection } from "./legacy-protection-fixture.js"
import { seedCurrentLegacyBlocks } from "./output-authority-fixtures.js"
import {
    createTestSessionState,
    observeTestReadingRequest,
    recordAliasProvenance,
} from "./ordinary-epoch-fixture.js"
import {
    GOLDEN_SES,
    captureIgnored,
    goldenAdapterInput,
    goldenConfig,
    goldenConversation,
    goldenState,
    storedNotice,
} from "./cp065-golden-fixture.js"

const TEST_XDG = join(tmpdir(), `icm-cp065-readers-${process.pid}-${Date.now()}`)
// Not restored: a queued save may still await its physical write (see `persistence.ts`).
process.env.XDG_DATA_HOME = TEST_XDG
after(async () => rm(TEST_XDG, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
before(() => __setPhysicalWriteForTests(async () => {}))
after(() => __setPhysicalWriteForTests(null))

const SES = "ses_cp065_readers"
const FIELDS = { agent: "build", model: { providerID: "anthropic", modelID: "claude-opus-5" } }

const logger: any = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    async saveContext() {},
}
logger.forSession = () => logger

// --- builders ----------------------------------------------------------------------------------

const text = (id: string, body: string, extra: any = {}): any => ({
    type: "text",
    id: `${id}_t`,
    messageID: id,
    sessionID: SES,
    text: body,
    ...extra,
})
const userMsg = (id: string, created: number, body = `INSTRUCTION ${id} `.repeat(20)): any => ({
    info: { id, sessionID: SES, role: "user", time: { created }, ...FIELDS },
    parts: [text(id, body)],
})
const asstMsg = (id: string, created: number, parts: any[] = []): any => ({
    info: { id, sessionID: SES, role: "assistant", time: { created } },
    parts: parts.length > 0 ? parts : [text(id, `REPLY ${id} `.repeat(40))],
})
const notice = (id: string, created: number, kind: "event" | "context", body?: string): any =>
    storedNotice(
        id,
        created,
        kind,
        body ?? `${kind.toUpperCase()} NOTICE ${id} `.repeat(30),
        undefined,
        FIELDS,
        SES,
    )

/** The request-time form: ICM's `insertMessageIdContext` adds a NON-synthetic tag part. */
const tagged = (message: any, ref: string): any => ({
    ...message,
    parts: [
        ...message.parts,
        { type: "text", id: `${message.info.id}_tag`, text: `<icm-id>${ref}</icm-id>` },
    ],
})

/** Ordinary user text that IMITATES the wrapper: no marker, so it is NOT a notice. */
const imitation = (id: string, created: number): any =>
    userMsg(id, created, '<notice producer="sams">\nI typed this myself.\n</notice>')

function managementConfig(overrides: any = {}): any {
    const config: any = withLegacyProtection(deepCloneConfig(defaultConfig))
    config.contextAwareness.mode = "optimize"
    config.contextAwareness.stepProtection = 0
    config.tools.settings.protectedTools = ["task", "write", "edit", "question"]
    config.commands.protectedTools = []
    config.compactionAuto = false
    return { ...config, ...overrides }
}

/** Positional refs, as `assignMessageRefs` gives a fresh history; an open management phase. */
function managementState(messages: any[]): any {
    const state: any = createTestSessionState()
    state.sessionId = SES
    state.agentName = "test-agent"
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.lastTokenCount = 8_000
    state.contextAwareness.lastUsagePct = 80
    state.contextAwareness.usableCapacity = 10_000
    state.modelContextLimit = 10_000
    state.modelInputLimit = 10_000
    state.managementEntryTokenCount = 8_000
    assignMessageRefs(state, messages)
    return state
}

const storageClient = (messages: () => any[]): any => ({
    session: { messages: async () => ({ data: messages() }), prompt: async () => {} },
    tui: { showToast: async () => {} },
})

async function runCompress(
    state: any,
    messages: any[],
    config: any,
    startId: string,
    endId: string,
    messageID?: string,
): Promise<{ ok: boolean; error?: string }> {
    const tool = createCompressTool({
        client: storageClient(() => messages),
        config,
        workingDirectory: "",
        logger,
        getState: () => state,
    } as any) as any
    try {
        await tool.execute(
            {
                topic: "Range",
                content: { startId, endId, summary: "a short consolidated summary" },
            },
            { sessionID: SES, messageID, ask: async () => {} },
        )
        return { ok: true }
    } catch (error: any) {
        return { ok: false, error: error?.message ?? String(error) }
    }
}

const promote = (state: any, config: any, messages: any[], ref: string) =>
    handlePromote({
        client: {},
        state,
        config,
        logger,
        sessionId: SES,
        messages,
        args: [ref],
    } as any)

const stagedCompress = (state: any): any =>
    state.stagedOps.find((op: any) => op.tool === "compress")

const refsOf = (state: any): Record<string, string> =>
    Object.fromEntries(
        [...state.messageRefs.byRawId.entries()].sort(([a], [b]) => (a < b ? -1 : 1)),
    )

/** What a restarted ICM numbers: a fresh state over the same stored history. */
function restartedRefs(history: any[]): Record<string, string> {
    const fresh: any = createSessionState()
    assignMessageRefs(fresh, history)
    return refsOf(fresh)
}

/**
 * A completed native compaction, as `findLatestCompletedCompaction` recognises it: a finished
 * summary assistant parented to a user message carrying a `compaction` part.
 */
const compactionPair = (created: number): any[] => [
    {
        info: { id: "u_compact", sessionID: SES, role: "user", time: { created }, ...FIELDS },
        parts: [{ type: "compaction", id: "u_compact_c", auto: false }],
    },
    {
        info: {
            id: "a_summary",
            sessionID: SES,
            role: "assistant",
            time: { created: created + 1, completed: created + 2 },
            summary: true,
            finish: "stop",
            parentID: "u_compact",
        },
        parts: [text("a_summary", "COMPACTION SUMMARY")],
    },
]

/** A complete branch-closure record, the shape `/undo` keeps (`revert.ts`). */
const closureRecord = (id: string, created: number): any => ({
    info: { id, sessionID: SES, role: "user", time: { created }, ...FIELDS },
    parts: [
        {
            id: `prt_${id}`,
            sessionID: SES,
            messageID: id,
            type: "text",
            synthetic: true,
            text: "[Branch closure] This Session's prior Task execution: The tracked execution completed before cancellation took effect.",
            metadata: {
                "acf.branch_closure": {
                    version: 1,
                    freeze_owner_operation_id: "op_freeze_1",
                    generation: 1,
                    fact_key: "fk_1",
                    identity_source: "session_identity",
                    record_kind: "self",
                    subject_session_id: SES,
                    terminal_outcome: "completed",
                },
            },
        },
    ],
})

// --- the real transform ------------------------------------------------------------------------

const PROVIDER = "provider-a"
const MODEL = "model-a"
const IDENTITY = { providerId: PROVIDER, modelId: MODEL, apiModelId: "api-a" }

function transformConfig(): any {
    return {
        compactionAuto: false,
        compactionReserved: 20_000,
        snapshots: "off",
        manageNotification: "off",
        contextAwareness: {
            enabled: true,
            mode: "optimize",
            thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
            accumulationInterval: { cyclic: 0, optimize: 175_000 },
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

function transformClient(stored: () => any[]): any {
    return {
        config: {
            providers: async () => ({
                data: {
                    providers: [
                        {
                            id: PROVIDER,
                            models: {
                                [MODEL]: {
                                    id: MODEL,
                                    providerID: PROVIDER,
                                    api: { id: "api-a" },
                                    limit: { context: 1_000_000, output: 32_000 },
                                },
                            },
                        },
                    ],
                    default: { [PROVIDER]: MODEL },
                },
                request: {},
                response: {},
            }),
        },
        session: { messages: async () => ({ data: stored() }), prompt: async () => {} },
        tui: { showToast: async () => {} },
    }
}

function transformState(): any {
    const s: any = createSessionState()
    s.sessionId = SES
    s.agentName = "test-agent"
    s.modelId = "enrollment-model"
    s.enrolledContextAwareness = Object.freeze({
        configuredMode: "optimize",
        modeSource: "global",
        thresholds: Object.freeze({ advisory: 0, managementPhase: 90, critical: 94 }),
        accumulationInterval: Object.freeze({ cyclic: 0, optimize: 175_000 }),
    })
    return s
}

const tUser = (id: string, created: number): any => ({
    info: {
        id,
        sessionID: SES,
        role: "user",
        time: { created },
        agent: "test-agent",
        model: { providerID: PROVIDER, modelID: MODEL },
    },
    parts: [text(id, `do the work ${id}`)],
})
const tAsst = (id: string, created: number, tokens?: any, parts?: any[]): any => ({
    info: {
        id,
        sessionID: SES,
        role: "assistant",
        providerID: PROVIDER,
        modelID: MODEL,
        time: { created, completed: created + 1 },
        ...(tokens ? { finish: "stop", tokens } : {}),
    },
    parts: parts ?? [
        { type: "step-start", id: `${id}_ss` },
        text(id, `reply ${id}`),
        { type: "step-finish", id: `${id}_sf` },
    ],
})
const tNotice = (id: string, created: number, kind: "event" | "context"): any =>
    storedNotice(
        id,
        created,
        kind,
        `NOTICE ${id} `.repeat(30),
        undefined,
        { agent: "test-agent", model: { providerID: PROVIDER, modelID: MODEL } },
        SES,
    )

/**
 * One transform step over `messages`, with `stored` as the host's storage. Returns the array the
 * transform produced (it rewrites and tags the array it is given).
 */
async function transform(
    state: any,
    messages: any[],
    stored: () => any[] = () => messages,
    input: any = {},
): Promise<any[]> {
    const output = { messages: structuredClone(messages) }
    const handler = createChatMessageTransformHandler(
        transformClient(stored),
        new Map([[SES, state]]),
        logger,
        transformConfig(),
    )
    await handler(input, output)
    return output.messages
}

const tagOf = (rendered: any[], id: string): string | null => {
    const message = rendered.find((m) => m.info.id === id)
    for (const part of message?.parts ?? []) {
        const match = /<icm-id>(msg\d+)<\/icm-id>/.exec(part?.text ?? "")
        if (match) return match[1]
    }
    return null
}

// ===============================================================================================
// 1 — Record and turns: a notice is never a turn, an instruction or the first authored text
// ===============================================================================================

describe("CP-ctx-065 §4.5 — a stored notice is never a turn, an instruction or authored", () => {
    for (const kind of ["event", "context"] as const) {
        it(`a raw and a TAGGED ${kind} notice: visible, never a turn boundary, never authored`, () => {
            const raw = notice(`n_${kind}`, 150, kind)
            for (const message of [raw, tagged(raw, "msg0001")]) {
                assert.equal(
                    isVisibleHostUserMessage(message),
                    true,
                    "the model pays for it: it stays visible",
                )
                assert.equal(
                    message.info.agent,
                    "build",
                    "FIXTURE GUARD: the field test would pass on its own",
                )
                assert.equal(isIcmTurnBoundaryMessage(message), false)
                assert.equal(isUserAuthoredMessage(message), false)
            }
            // The tagged form carries a NON-synthetic part, so a part-only test would call it
            // authored. That is the reason the marker clause exists.
            assert.ok(tagged(raw, "msg0001").parts.some((p: any) => !p.synthetic && !p.ignored))
        })
    }

    it("CONFUSABLE: ordinary user text imitating the wrapper IS a turn and IS authored", () => {
        const fake = imitation("u_fake", 150)
        assert.equal(isNoticeMessage(fake), false)
        assert.equal(isIcmTurnBoundaryMessage(fake), true)
        assert.equal(isUserAuthoredMessage(fake), true)
        assert.equal(isProtectedUserMessage(fake), true, "held as the user's own words")
    })

    it("a compressed notice — the block carrier — is ICM's, carries no marker, and is no turn", () => {
        const raw = notice("n_ctx", 90, "context")
        const carrier = createSyntheticUserMessage(
            raw,
            "SUMMARY OF THE START STATE",
            undefined,
            "n_ctx",
        )
        assert.equal(isIcmGeneratedMessage(carrier), true)
        assert.equal(isNoticeMessage(carrier), false, "the block carries no notice marker")
        assert.equal((carrier.info as any).notice, undefined)
        assert.equal(isIcmTurnBoundaryMessage(carrier), false)
        assert.equal(isUserAuthoredMessage(carrier), false)
    })

    it("getLastUserMessage and the instruction skip notices; the real message stays current", () => {
        const history = [
            notice("n_ctx", 90, "context"),
            userMsg("u1", 100),
            asstMsg("a1", 200),
            notice("n_evt", 250, "event"),
        ]
        assert.equal(getLastUserMessage(history)?.info.id, "u1")
        assert.equal(getInstructionBeingExecuted(history)?.info.id, "u1")
        const taggedHistory = history.map((m, i) =>
            isNoticeMessage(m) ? tagged(m, `msg000${i}`) : m,
        )
        assert.equal(getLastUserMessage(taggedHistory)?.info.id, "u1")
        assert.equal(getInstructionBeingExecuted(taggedHistory)?.info.id, "u1")
        // POSITIVE CONTROL: a real user message after the notice does move both.
        const withNext = [...history, userMsg("u2", 300)]
        assert.equal(getLastUserMessage(withNext)?.info.id, "u2")
        assert.equal(getInstructionBeingExecuted(withNext)?.info.id, "u2")
    })

    it("a context-only view selects no instruction and no turn", () => {
        const only = [notice("n_ctx", 90, "context")]
        assert.equal(getInstructionBeingExecuted(only), null)
        assert.equal(getLastUserMessage(only), null)
        assert.equal(getInstructionBeingExecuted([tagged(only[0], "msg0000")]), null)
    })

    it("THE TRANSFORM: an event notice after a response is not a new turn; a real message is", async () => {
        const state = transformState()
        const history = [tUser("u1", 1), tAsst("a1", 2)]
        await transform(state, history)
        assert.equal(state.lastUserMessageId, "u1")

        await transform(state, [...history, tNotice("n_evt", 4, "event")])
        assert.equal(
            state.lastUserMessageId,
            "u1",
            "the notice did not become the latest user message",
        )
        assert.equal(state.isNewTurnThisStep, false, "and the step is not a turn start")

        // POSITIVE CONTROL: the same position taken by a real user message IS a new turn.
        await transform(state, [...history, tNotice("n_evt", 4, "event"), tUser("u2", 5)])
        assert.equal(state.lastUserMessageId, "u2")
        assert.equal(state.isNewTurnThisStep, true)
    })

    it("THE TRANSFORM: `historyHoldsNotice` is set every step from the loaded history", async () => {
        const state = transformState()
        await transform(state, [tUser("u1", 1), tAsst("a1", 2)])
        assert.equal(state.historyHoldsNotice, false)
        await transform(state, [tNotice("n_ctx", 0, "context"), tUser("u1", 1), tAsst("a1", 2)])
        assert.equal(state.historyHoldsNotice, true)
        // CONFUSABLE: an imitation wrapper in user text is not a stored notice.
        const fresh = transformState()
        await transform(fresh, [
            { ...tUser("u1", 1), parts: [text("u1", '<notice producer="icm">\nx\n</notice>')] },
            tAsst("a1", 2),
        ])
        assert.equal(fresh.historyHoldsNotice, false)
    })
})

// ===============================================================================================
// 2 — Protection: the context notice is held through the NEW predicate; event notices never
// ===============================================================================================

describe('CP-ctx-065 §4.3 / P24 — `"context"` notice protection', () => {
    // msg0000 n_ctx · msg0001 u_first · msg0002 a1 · msg0003 n_evt · msg0004 a2 · msg0005 u_current
    const conversation = (): any[] => [
        notice("n_ctx", 90, "context"),
        userMsg("u_first", 100),
        asstMsg("a1", 200),
        notice("n_evt", 250, "event"),
        asstMsg("a2", 300),
        userMsg("u_current", 400, "THE LIVE INSTRUCTION ".repeat(20)),
    ]

    it("the predicate: authored messages and context notices, never event notices", () => {
        const [ctx, first, , evt] = conversation()
        assert.equal(isProtectedUserMessage(ctx), true)
        assert.equal(isProtectedUserMessage(tagged(ctx, "msg0000")), true)
        assert.equal(isProtectedUserMessage(first), true)
        assert.equal(isProtectedUserMessage(evt), false)
        assert.equal(isProtectedUserMessage(tagged(evt, "msg0003")), false)
        assert.equal(isUserAuthoredMessage(ctx), false, "protection is NOT authorship")
    })

    it("a compress range carries the start state and the user message through; the event notice goes", async () => {
        const messages = conversation()
        const state = managementState(messages)
        const run = await runCompress(state, messages, managementConfig(), "msg0000", "msg0004")
        assert.equal(run.ok, true, run.error)
        const ids = stagedCompress(state).manageableMessageIds
        assert.equal(ids.includes("n_ctx"), false, "the context notice is held")
        assert.equal(ids.includes("u_first"), false, "the user message is held")
        assert.equal(ids.includes("n_evt"), true, "the event notice is ordinary history")
        assert.equal(ids.includes("a1"), true, "POSITIVE CONTROL: the range really was compressed")
    })

    it("promoting the start state by message ref grants it without the veto; a later compress takes it", async () => {
        const messages = conversation()
        const state = managementState(messages)
        const config = managementConfig()
        const result = await promote(state, config, messages, "msg0000")
        assert.equal(result.success, true, result.message)
        assert.equal(state.promotedCallIds.has(messageGrantKey("n_ctx")), true)

        const run = await runCompress(state, messages, config, "msg0000", "msg0002")
        assert.equal(run.ok, true, run.error)
        const ids = stagedCompress(state).manageableMessageIds
        assert.equal(ids.includes("n_ctx"), true, "the promoted start state is compressible")
        assert.equal(ids.includes("u_first"), false, "the unpromoted user message is still held")
    })

    it("CONFUSABLE: an event notice takes no message grant — there is nothing to release", async () => {
        const messages = conversation()
        const state = managementState(messages)
        const result = await promote(state, managementConfig(), messages, "msg0003")
        assert.equal(result.success, false)
        assert.match(result.message, /no promotable tool parts/)
        assert.equal(state.promotedCallIds.has(messageGrantKey("n_evt")), false)
    })

    it("the current-instruction veto still fires for the instruction, and only for it", async () => {
        const messages = conversation()
        const state = managementState(messages)
        const refused = await promote(state, managementConfig(), messages, "msg0005")
        assert.equal(
            refused.success,
            false,
            "POSITIVE CONTROL: the instruction is never promotable",
        )
        assert.equal(state.promotedCallIds.has(messageGrantKey("u_current")), false)
    })

    it("a context-only view: promotion succeeds (no instruction to protect) and selects no instruction", async () => {
        const messages = [notice("n_ctx", 90, "context")]
        const state = managementState(messages)
        const result = await promote(state, managementConfig(), messages, "msg0000")
        assert.equal(result.success, true, result.message)
        assert.equal(state.promotedCallIds.has(messageGrantKey("n_ctx")), true)
    })

    it("with `protectedUserMessages` off the start state is ordinary history", async () => {
        const messages = conversation()
        const state = managementState(messages)
        const run = await runCompress(
            state,
            messages,
            managementConfig({ protectedUserMessages: false }),
            "msg0000",
            "msg0004",
        )
        assert.equal(run.ok, true, run.error)
        const ids = stagedCompress(state).manageableMessageIds
        assert.equal(ids.includes("n_ctx"), true)
        assert.equal(ids.includes("u_first"), true)
    })
})

// ===============================================================================================
// 3 — A compressed block anchored where no turn-boundary user message precedes it
// ===============================================================================================

describe("CP-ctx-065 §4.3 (R25-01) — the compressed-block metadata donor", () => {
    it("unit: preceding user message first (unchanged); else the anchor; else the next turn", () => {
        const ctx = notice("n_ctx", 90, "context")
        const first = userMsg("u_first", 100)
        const reply = asstMsg("a1", 200)
        assert.equal(
            getCompressedBlockMetadataDonor([ctx, first, reply], 2)?.info.id,
            "u_first",
            "unchanged when one precedes",
        )
        assert.equal(
            getCompressedBlockMetadataDonor([ctx, first, reply], 0)?.info.id,
            "n_ctx",
            "the anchor lends its fields",
        )
        assert.equal(
            getLastUserMessage([ctx, first, reply], 0),
            null,
            "the old donor rule finds nothing here",
        )
        const bareAnchor = asstMsg("a0", 50)
        assert.equal(
            getCompressedBlockMetadataDonor([bareAnchor, first, reply], 0)?.info.id,
            "u_first",
            "else the next turn boundary",
        )
        assert.equal(
            getCompressedBlockMetadataDonor([bareAnchor, ctx], 0),
            null,
            "a notice after the anchor is never a donor",
        )
    })

    function startStateHistory(): any[] {
        return [notice("n_ctx", 90, "context"), userMsg("u_first", 100), asstMsg("a1", 200)]
    }
    function seeded(): any {
        const state: any = createSessionState()
        state.sessionId = SES
        seedCurrentLegacyBlocks(
            state,
            [{ blockId: 1, anchorMessageId: "n_ctx", summary: "SAMS START STATE, SUMMARISED" }],
            ["n_ctx"],
        )
        return state
    }
    const render = (state: any): any[] => {
        const rendered = startStateHistory()
        applyManagement(state, logger, deepCloneConfig(defaultConfig), rendered)
        return rendered
    }
    const assertOneSummaryInPlace = (rendered: any[], label: string): void => {
        const carriers = rendered.filter((m) => isIcmGeneratedMessage(m))
        assert.equal(carriers.length, 1, `${label}: exactly one summary`)
        assert.equal(
            rendered[0],
            carriers[0],
            `${label}: in the start state's place, before the user message`,
        )
        assert.match(JSON.stringify(carriers[0].parts), /SAMS START STATE, SUMMARISED/)
        assert.equal(isNoticeMessage(carriers[0]), false, `${label}: the block carries no marker`)
        assert.equal(
            rendered.some((m) => m.info.id === "n_ctx"),
            false,
            `${label}: the raw text is omitted`,
        )
        assert.equal(rendered[1].info.id, "u_first")
        assert.equal(
            getInstructionBeingExecuted(rendered)?.info.id,
            "u_first",
            `${label}: still the instruction`,
        )
        assert.equal(getLastUserMessage(rendered)?.info.id, "u_first", `${label}: still the turn`)
    }

    it("a start state compressed from its own position leaves exactly one summary in its place", () => {
        assertOneSummaryInPlace(render(seeded()), "live")
    })

    it("the same after a restart", async () => {
        // A REAL write into this file's isolated XDG root: the suite-wide stub writes nothing, and
        // a restore of nothing would assert nothing.
        __setPhysicalWriteForTests(null)
        try {
            const live = seeded()
            live.sessionId = "ses_cp065_block_restart"
            assert.equal(await saveSessionState(live, logger, startStateHistory()), true)
            const restored: any = createSessionState()
            restored.sessionId = live.sessionId
            assert.ok(
                await restoreFromPersistence(restored, live.sessionId, logger, startStateHistory()),
            )
            assertOneSummaryInPlace(render(restored), "restored")
        } finally {
            __setPhysicalWriteForTests(async () => {})
        }
    })

    it("CONFUSABLE: a range with an earlier user message renders as today", () => {
        const state: any = createSessionState()
        state.sessionId = SES
        seedCurrentLegacyBlocks(
            state,
            [{ blockId: 1, anchorMessageId: "a1", summary: "REPLY SUMMARY" }],
            ["a1"],
        )
        const rendered = startStateHistory()
        applyManagement(state, logger, deepCloneConfig(defaultConfig), rendered)
        const carrier = rendered.find((m) => isIcmGeneratedMessage(m))
        assert.ok(carrier)
        assert.equal(rendered.indexOf(carrier), 2, "after the user message, where the reply was")
        assert.equal(carrier.info.agent, "build")
    })
})

// ===============================================================================================
// 4 — P19: numbering rebuilt from the full stored history when a numbered message is gone
// ===============================================================================================

describe("CP-ctx-065 P19 — message numbering survives `/undo` exactly as a restart numbers it", () => {
    const before = (): any[] => [
        userMsg("u1", 1),
        asstMsg("a1", 2),
        userMsg("u2", 3),
        asstMsg("a2", 4),
    ]

    it("`/undo` then continued work then restart: every message keeps the number a restart gives it", () => {
        const state: any = createSessionState()
        assignMessageRefs(state, before())
        // `/undo` to u2 deletes u2 and a2; new work follows.
        const afterUndo = [userMsg("u1", 1), asstMsg("a1", 2), userMsg("u3", 5), asstMsg("a3", 6)]
        const rebuild = rebuildNumberingIfDeleted(state, afterUndo)
        assert.deepEqual(rebuild?.deleted.slice().sort(), ["a2", "u2"])
        assignMessageRefs(state, afterUndo)
        assert.equal(
            state.messageRefs.byRawId.get("u1"),
            "msg0000",
            "before the undo point: unchanged",
        )
        assert.equal(state.messageRefs.byRawId.get("a1"), "msg0001")
        assert.equal(state.messageRefs.byRawId.get("u3"), "msg0002", "the freed number is reused")
        assert.deepEqual(refsOf(state), restartedRefs(afterUndo), "running and restarted ICM agree")

        const continued = [...afterUndo, userMsg("u4", 7)]
        assert.equal(
            rebuildNumberingIfDeleted(state, continued),
            null,
            "nothing deleted: no rebuild",
        )
        assignMessageRefs(state, continued)
        assert.deepEqual(refsOf(state), restartedRefs(continued))
    })

    it("NEGATIVE CONTROL: without the rebuild the running numbering disagrees with a restart", () => {
        const state: any = createSessionState()
        assignMessageRefs(state, before())
        const afterUndo = [userMsg("u1", 1), asstMsg("a1", 2), userMsg("u3", 5)]
        assignMessageRefs(state, afterUndo)
        assert.notEqual(state.messageRefs.byRawId.get("u3"), restartedRefs(afterUndo).u3)
    })

    it("a kept closure record is renumbered as a restart numbers it", () => {
        const state: any = createSessionState()
        const original = [
            userMsg("u1", 1),
            asstMsg("a1", 2),
            userMsg("u2", 3),
            asstMsg("a2", 4),
            closureRecord("c1", 5),
            userMsg("u3", 6),
        ]
        assignMessageRefs(state, original)
        assert.equal(state.messageRefs.byRawId.get("c1"), "msg0004")
        // `/undo` to u2 deletes u2, a2 and u3 but KEEPS the complete closure record.
        const afterUndo = [
            userMsg("u1", 1),
            asstMsg("a1", 2),
            closureRecord("c1", 5),
            userMsg("u4", 7),
        ]
        rebuildNumberingIfDeleted(state, afterUndo)
        assignMessageRefs(state, afterUndo)
        assert.equal(state.messageRefs.byRawId.get("c1"), "msg0002")
        assert.deepEqual(refsOf(state), restartedRefs(afterUndo))
    })

    it("a single-message deletion (the unused delete route) renumbers later messages as a restart would", () => {
        const state: any = createSessionState()
        assignMessageRefs(state, before())
        const after = [userMsg("u1", 1), userMsg("u2", 3), asstMsg("a2", 4)]
        rebuildNumberingIfDeleted(state, after)
        assert.equal(state.messageRefs.byRawId.get("u2"), "msg0001")
        assert.deepEqual(refsOf(state), restartedRefs(after))
    })

    it("a narrowed history is never read as deletion; an empty one is no evidence", () => {
        const state: any = createSessionState()
        assignMessageRefs(state, before())
        const narrowed = [...compactionPair(10), userMsg("u5", 20)]
        assert.equal(isFullStoredHistory(narrowed), false)
        assert.equal(
            isFullStoredHistory(before()),
            true,
            "POSITIVE CONTROL: an ordinary history is full",
        )
        assert.deepEqual(findDeletedNumberedMessages(state, []), [])
        assert.equal(rebuildNumberingIfDeleted(state, []), null)
    })

    it("a rebuild during an open phase rekeys compound refs, drops the gone, leaves staged ops and grants", () => {
        const call = (id: string, callID: string, created: number): any =>
            asstMsg(id, created, [
                {
                    type: "tool",
                    id: `${id}_${callID}`,
                    callID,
                    tool: "read",
                    state: { status: "completed", input: {}, output: "OUT ".repeat(50) },
                },
            ])
        const history = [
            userMsg("u1", 1),
            call("a1", "call_aaaaaa111", 2),
            call("a2", "call_bbbbbb222", 3),
            call("a3", "call_cccccc333", 4),
        ]
        const state: any = createSessionState()
        assignMessageRefs(state, history)
        const key = (ref: string, callID: string): string =>
            `${ref}-${mintCallIdFragment(callID, [callID])}`
        state.manageableIdMap = new Map([
            [key("msg0001", "call_aaaaaa111"), "call_aaaaaa111"],
            [key("msg0002", "call_bbbbbb222"), "call_bbbbbb222"],
            [key("msg0003", "call_cccccc333"), "call_cccccc333"],
        ])
        state.asyncRegionListMap = new Map([
            [
                "msg0003-task_result",
                { regionKey: "rk3", messageRef: "msg0003", description: "d", tokens: 10 },
            ],
            [
                "msg0002-task_result",
                { regionKey: "rk2", messageRef: "msg0002", description: "d", tokens: 10 },
            ],
        ])
        state.promotedCallIds.add("call_cccccc333")
        state.promotedCallIds.add(messageGrantKey("a3"))
        const stagedBefore = [{ tool: "prune", targets: ["call_cccccc333"] }]
        state.stagedOps = structuredClone(stagedBefore)

        // a2 deleted (the delete route): a3 moves from msg0003 to msg0002.
        const after = [history[0], history[1], history[3]]
        const rebuild = rebuildNumberingIfDeleted(state, after)
        assert.ok(rebuild)
        assert.equal(state.messageRefs.byRawId.get("a3"), "msg0002")
        assert.deepEqual(
            [...state.manageableIdMap.entries()].sort(),
            [
                [key("msg0001", "call_aaaaaa111"), "call_aaaaaa111"],
                [key("msg0002", "call_cccccc333"), "call_cccccc333"],
            ].sort(),
            "same calls, new tags; the deleted message's entry is dropped",
        )
        assert.deepEqual([...state.asyncRegionListMap.keys()], ["msg0002-task_result"])
        assert.equal(
            state.asyncRegionListMap.get("msg0002-task_result").regionKey,
            "rk3",
            "the same region",
        )
        assert.equal(state.asyncRegionListMap.get("msg0002-task_result").messageRef, "msg0002")
        assert.equal(rebuild.droppedRefs, 2)
        assert.deepEqual(state.stagedOps, stagedBefore, "staged operations hold raw identities")
        assert.equal(state.promotedCallIds.has("call_cccccc333"), true)
        assert.equal(
            state.promotedCallIds.has(messageGrantKey("a3")),
            true,
            "grants hold raw identities",
        )
    })

    it("an entry whose CALL is gone from a surviving message is dropped (undo at a part boundary)", () => {
        const history = [
            userMsg("u1", 1),
            asstMsg("a1", 2, [
                {
                    type: "tool",
                    id: "p1",
                    callID: "call_kept00001",
                    tool: "read",
                    state: { status: "completed", input: {}, output: "x" },
                },
                {
                    type: "tool",
                    id: "p2",
                    callID: "call_gone00002",
                    tool: "read",
                    state: { status: "completed", input: {}, output: "y" },
                },
            ]),
            userMsg("u2", 3),
        ]
        const state: any = createSessionState()
        assignMessageRefs(state, history)
        const siblings = ["call_kept00001", "call_gone00002"]
        state.manageableIdMap = new Map([
            [`msg0001-${mintCallIdFragment("call_kept00001", siblings)}`, "call_kept00001"],
            [`msg0001-${mintCallIdFragment("call_gone00002", siblings)}`, "call_gone00002"],
        ])
        const after = [history[0], { ...history[1], parts: [history[1].parts[0]] }]
        rebuildNumberingIfDeleted(state, after)
        assert.deepEqual([...state.manageableIdMap.values()], ["call_kept00001"])
    })
})

describe("CP-ctx-065 P19 — the transform allocation site", () => {
    const full = (): any[] => [tUser("u1", 1), tAsst("a1", 2), tUser("u2", 3), tAsst("a2", 4)]

    it("`/undo` then new work: the real transform rebuilds before numbering, and tags agree with a restart", async () => {
        const state = transformState()
        await transform(state, full())
        assert.equal(state.messageRefs.byRawId.get("u2"), "msg0002")

        const afterUndo = [tUser("u1", 1), tAsst("a1", 2), tUser("u3", 5)]
        const rendered = await transform(state, afterUndo)
        assert.equal(state.messageRefs.byRawId.get("u3"), "msg0002")
        assert.equal(tagOf(rendered, "u3"), "msg0002", "the tag the model reads")

        const restarted = transformState()
        const restartedRender = await transform(restarted, afterUndo)
        assert.deepEqual(refsOf(state), refsOf(restarted))
        assert.equal(tagOf(restartedRender, "u3"), tagOf(rendered, "u3"))
    })

    it("CONFUSABLE: a partial view the host still stores in full is not deletion (old-host compaction request)", async () => {
        const state = transformState()
        await transform(state, full())
        await transform(state, [tUser("u1", 1), tAsst("a1", 2)], () => full())
        assert.equal(state.messageRefs.byRawId.get("u2"), "msg0002", "nothing renumbered")
    })

    it("reconcile: purpose, narrowing and corroboration decide; nothing is read on an ordinary step", async () => {
        const seeded = (): any => {
            const s: any = createSessionState()
            assignMessageRefs(s, full())
            return s
        }
        const head = [tUser("u1", 1), tAsst("a1", 2)]
        const throwing = async (): Promise<any[]> => {
            throw new Error("must not be read")
        }
        assert.deepEqual(await reconcileTransformNumbering(seeded(), full(), undefined, throwing), {
            kind: "unchanged",
        })
        assert.equal(
            (await reconcileTransformNumbering(seeded(), head, "compaction", throwing)).kind,
            "skipped",
        )
        assert.equal(
            ((await reconcileTransformNumbering(seeded(), head, "compaction", throwing)) as any)
                .reason,
            "compaction-request",
        )
        assert.equal(
            (await reconcileTransformNumbering(seeded(), head, "prompt", throwing)).kind,
            "rebuilt",
            "a prompt request's history is authoritative",
        )
        const narrowed = [...compactionPair(10), tUser("u5", 20)]
        assert.equal(
            ((await reconcileTransformNumbering(seeded(), narrowed, undefined, throwing)) as any)
                .reason,
            "narrowed-history",
        )
        assert.equal(
            (
                (await reconcileTransformNumbering(seeded(), head, undefined, async () =>
                    full(),
                )) as any
            ).reason,
            "not-corroborated",
        )
        assert.equal(
            ((await reconcileTransformNumbering(seeded(), head, undefined, throwing)) as any)
                .reason,
            "corroboration-failed",
        )
        assert.equal(
            ((await reconcileTransformNumbering(seeded(), head, undefined, async () => [])) as any)
                .reason,
            "corroboration-failed",
        )
        assert.equal(
            (await reconcileTransformNumbering(seeded(), head, undefined, async () => head)).kind,
            "rebuilt",
        )
    })

    it("a narrowed history never runs the compaction reset from this path", async () => {
        const s: any = createSessionState()
        assignMessageRefs(s, full())
        const refs = refsOf(s)
        const outcome = await reconcileTransformNumbering(
            s,
            [...compactionPair(10), tUser("u5", 20)],
            undefined,
            async () => [],
        )
        assert.equal(outcome.kind, "skipped")
        assert.deepEqual(refsOf(s), refs)
        assert.equal(
            s.lastCompaction,
            0,
            "the native-compaction reset is CP-ctx-068 R3's, not this rebuild's",
        )
    })
})

describe("CP-ctx-065 P19 — the compress allocation site", () => {
    it("compress run DURING response k numbers a notice written during k as a restart will", async () => {
        // Request k: the host has stored response k's record (a1) before the transform, and the
        // notice written while preparing k sorts after it.
        const atK = [userMsg("u1", 1), asstMsg("a1", 2), notice("n_k", 3, "event")]
        const state = managementState([userMsg("u1", 1), asstMsg("a1", 2)])
        await runCompress(state, atK, managementConfig(), "msg0001", "msg0001", "a1")
        assert.equal(state.messageRefs.byRawId.get("n_k"), "msg0002")
        assert.deepEqual(refsOf(state), restartedRefs(atK))
    })

    it("compress after `/undo` rebuilds from its fetch before resolving the range", async () => {
        const state = managementState([
            userMsg("u1", 1),
            asstMsg("a1", 2),
            userMsg("u2", 3),
            asstMsg("a2", 4),
        ])
        const afterUndo = [userMsg("u1", 1), asstMsg("a1", 2), userMsg("u3", 5), asstMsg("a3", 6)]
        const run = await runCompress(state, afterUndo, managementConfig(), "msg0001", "msg0001")
        assert.equal(run.ok, true, run.error)
        assert.equal(state.messageRefs.byRawId.get("u3"), "msg0002")
        assert.deepEqual(
            stagedCompress(state).manageableMessageIds,
            ["a1"],
            "msg0001 still names a1",
        )
        assert.deepEqual(refsOf(state), restartedRefs(afterUndo))
    })

    it("CONFUSABLE: a fetch holding a completed native compaction is not read as deletion", async () => {
        const state = managementState([
            userMsg("u1", 1),
            asstMsg("a1", 2),
            userMsg("u2", 3),
            asstMsg("a2", 4),
        ])
        const refs = refsOf(state)
        const narrowed = [...compactionPair(10), userMsg("u5", 20)]
        await runCompress(state, narrowed, managementConfig(), "msg0004", "msg0004")
        for (const [id, ref] of Object.entries(refs)) {
            assert.equal(state.messageRefs.byRawId.get(id), ref, `${id} keeps ${ref}`)
        }
    })
})

// ===============================================================================================
// 5 — The `notices` column, `/icm context`'s Notices row, and the first reading
// ===============================================================================================

const GOLDEN = JSON.parse(
    readFileSync(fileURLToPath(new URL("./cp065-golden-base.json", import.meta.url)), "utf8"),
)

/** Parse a rendered topology grid into `{ header: string[], rows: Record<column, cell>[] }`. */
function grid(block: string): { header: string[]; rows: Array<Record<string, string>> } {
    const lines = block.split("\n")
    const header = lines[1]
        .replace("│", " ")
        .split(/\s+/)
        .filter((t) => t && t !== "│" && t !== "band")
    const rows = lines.slice(2, 7).map((line) => {
        const cells = line
            .slice(16)
            .split(/\s+/)
            .filter((t) => t && t !== "│")
        return Object.fromEntries(header.map((name, i) => [name, cells[i]]))
    })
    return { header, rows }
}
const cellValue = (cell: string): number => (cell === "—" ? 0 : Number(cell.replace("~", "")))
const fixedOf = (block: string): number | null => {
    const match = /^fixed\s+~(\d+)\s/m.exec(block)
    return match ? Number(match[1]) : null
}
const count = (t: string): number => Math.ceil(t.length / 4)
const noticeTextOf = (m: any): string => m.parts[0].text

describe("CP-ctx-065 §7.4 — the map without the condition is byte-identical to the base", () => {
    it("GOLDEN: no stored notice, request-only delivery — map and `/icm context` bytes unchanged", async () => {
        const view = buildTopologyView(goldenAdapterInput({}))
        assert.equal(view.block, GOLDEN.plain.block)
        const messages = goldenConversation({})
        const state = goldenState()
        recordAliasProvenance(state, messages)
        const context = await captureIgnored((client) =>
            handleContextCommand({
                client,
                state,
                config: goldenConfig(),
                logger,
                sessionId: GOLDEN_SES,
                messages,
            }),
        )
        assert.equal(context, GOLDEN.plain.context)
    })

    it("the column renders once a notice is stored (delivery allowing), moving text without changing totals", () => {
        const view = buildTopologyView(
            goldenAdapterInput({ contextNotice: true, eventNotice: true }),
        )
        const now = grid(view.block)
        const base = grid(GOLDEN.noticesAtBase.block)
        assert.deepEqual(now.header.slice(0, 3), ["user", "notices", "assistant"], "after `user`")
        assert.equal(
            base.header.includes("notices"),
            false,
            "FIXTURE GUARD: the base had no column",
        )
        for (let band = 0; band < 5; band++) {
            assert.equal(
                cellValue(now.rows[band].user) + cellValue(now.rows[band].notices),
                cellValue(base.rows[band].user),
                `band ${band + 1}: user + notices equals the base's user`,
            )
            for (const column of base.header.filter((c) => c !== "user")) {
                assert.equal(
                    now.rows[band][column],
                    base.rows[band][column],
                    `band ${band + 1} ${column}`,
                )
            }
        }
        assert.ok(
            cellValue(now.rows[0].notices) > 0,
            "POSITIVE CONTROL: notice text is in its own column",
        )
    })

    it('under `"refuse"` the column and the Notices row render with no notice stored', async () => {
        const view = buildTopologyView(goldenAdapterInput({}, { noticeDelivery: "refuse" }))
        assert.equal(grid(view.block).header[1], "notices")
        assert.ok(grid(view.block).rows.every((row) => row.notices === "—"))
        const messages = goldenConversation({})
        const state = goldenState()
        recordAliasProvenance(state, messages)
        const breakdown = analyzeTokens(state, messages, { noticeDelivery: "refuse" })
        assert.equal(breakdown.notices, 0)
        const context = await captureIgnored((client) =>
            handleContextCommand({
                client,
                state,
                config: goldenConfig(),
                logger,
                sessionId: GOLDEN_SES,
                messages,
                noticeDelivery: "refuse",
            }),
        )
        assert.match(context, /^Notices\s+0\.0%/m)
    })
})

describe("CP-ctx-065 §7.4 — the first reading: each notice counted once, in Notices, not in `fixed`", () => {
    /** Small exact numbers: the first reading's input side is 900, so `fixed` renders unrounded. */
    function smallReading(input: any): any {
        for (const message of input.raw) {
            if (message.info.id === "a1")
                message.info.tokens = {
                    input: 900,
                    output: 500,
                    reasoning: 0,
                    cache: { read: 0, write: 0 },
                }
        }
        return input
    }
    const firstUser = "OPENING INSTRUCTION ".repeat(20)

    it("SAMS's start state, in the first request, is subtracted; an event notice stored after it is not", () => {
        const withContext = smallReading(goldenAdapterInput({ contextNotice: true }))
        const ctxText = noticeTextOf(withContext.raw.find((m: any) => m.info.id === "n_ctx"))
        assert.equal(
            fixedOf(buildTopologyView(withContext).block),
            900 - count(firstUser) - count(ctxText),
        )

        const withEvent = smallReading(goldenAdapterInput({ eventNotice: true }))
        assert.equal(
            fixedOf(buildTopologyView(withEvent).block),
            900 - count(firstUser),
            "first sent in the SECOND request",
        )

        const plain = smallReading(goldenAdapterInput({}))
        assert.equal(
            fixedOf(buildTopologyView(plain).block),
            900 - count(firstUser),
            "POSITIVE CONTROL",
        )
    })

    it("a single-step agent's last-step prompt, stored before its first response, is subtracted", () => {
        const input = smallReading(goldenAdapterInput({}))
        const lastStep = storedNotice(
            "n_last",
            150,
            "event",
            "LAST STEP PROMPT ".repeat(20),
            "opencode",
        )
        input.raw.splice(1, 0, lastStep)
        input.presented.splice(1, 0, structuredClone(lastStep))
        assert.equal(
            fixedOf(buildTopologyView(input).block),
            900 - count(firstUser) - count(noticeTextOf(lastStep)),
        )
    })

    it("a notice stored during a first request whose response failed without a reading is subtracted", () => {
        const input = smallReading(goldenAdapterInput({}))
        const failed = {
            info: {
                id: "a0",
                sessionID: GOLDEN_SES,
                role: "assistant",
                time: { created: 150 },
                error: { name: "APIError" },
            },
            parts: [],
        }
        const during = storedNotice("n_fail", 160, "event", "ICM PHASE LINE ".repeat(10))
        input.raw.splice(1, 0, failed, during)
        assert.equal(
            fixedOf(buildTopologyView(input).block),
            900 - count(firstUser) - count(noticeTextOf(during)),
        )
    })

    it("a notice that cannot be counted makes `fixed` unavailable, not wrong", () => {
        const input = smallReading(goldenAdapterInput({ contextNotice: true }))
        input.countText = (t: string) => (t.includes("SESSION START STATE") ? undefined : count(t))
        const view = buildTopologyView(input)
        assert.equal(view.fixedCause, FIXED_TIER_CAUSES.endpointUncountable)
        assert.equal(fixedOf(view.block), null)
        // POSITIVE CONTROL: the same counter failing only on text that is NOT a first-reading notice.
        const event = smallReading(goldenAdapterInput({ eventNotice: true }))
        event.countText = (t: string) => (t.includes("ICM PHASE LINE") ? undefined : count(t))
        assert.equal(buildTopologyView(event).fixedCause, undefined)
    })

    it("`/icm context`: System subtracts the start state; Assistant = total − System − User − Notices − Tools", () => {
        const plainMessages = goldenConversation({})
        const plainState = goldenState()
        recordAliasProvenance(plainState, plainMessages)
        const plain = analyzeTokens(plainState, plainMessages)

        const messages = goldenConversation({ contextNotice: true, eventNotice: true })
        const state = goldenState()
        recordAliasProvenance(state, messages)
        const breakdown = analyzeTokens(state, messages)
        assert.equal(plain.notices, null, "FIXTURE GUARD: no row without the condition")
        assert.ok(breakdown.notices !== null && breakdown.notices > 0)
        assert.equal(breakdown.user, plain.user, "notice text left User")
        assert.ok(breakdown.system < plain.system, "the start state left System")
        const plainWithCtx = goldenConversation({ contextNotice: true })
        const ctxState = goldenState()
        recordAliasProvenance(ctxState, plainWithCtx)
        const ctxOnly = analyzeTokens(ctxState, plainWithCtx)
        assert.equal(
            plain.system - ctxOnly.system,
            ctxOnly.notices,
            "removed from System exactly what Notices adds",
        )
        assert.equal(
            breakdown.assistant,
            Math.max(
                0,
                breakdown.total -
                    breakdown.system -
                    breakdown.user -
                    (breakdown.notices ?? 0) -
                    breakdown.tools,
            ),
        )
    })
})

// --- a counter that fails on demand (the cp058 instrument, reduced) ----------------------------

const THROW_ON = "%%COUNT-FAILS%%"
function failingRegistry(): OrdinaryCounterRegistry {
    const legacy: OrdinaryBodyCounter = createOrdinaryBodyCounter(
        { profileId: "cp065-instrument", algorithmRevision: "1", assetId: "asset-cp065" },
        (t: string) => {
            if (t.includes(THROW_ON)) throw new Error("injected count failure")
            return t.length === 0 ? 0 : Math.max(1, Math.ceil(t.length / 3))
        },
    )
    const same = (d: OrdinaryBodyCounterDescriptor) =>
        d.profileId === legacy.profileId &&
        d.algorithmRevision === legacy.algorithmRevision &&
        d.assetId === legacy.assetId
    return Object.freeze({
        legacy,
        synchronousFallbacks: () => Object.freeze([]),
        selectPreferred: () =>
            Object.freeze({
                counter: legacy,
                admission: "unavailable" as const,
                basis: "declared-fallback" as const,
                reason: "test registry",
                fallbackCause: "no-qualified-profile" as const,
                evidenceRef: null,
                classProxyId: null,
            }),
        resolvePreferred: () => legacy,
        resolveDescriptor: (d: OrdinaryBodyCounterDescriptor) => (same(d) ? legacy : null),
        describeDescriptor: (d: OrdinaryBodyCounterDescriptor) => (same(d) ? legacy : null),
        describeIdentity: () => null,
        isPrepared: () => true,
        prepareFor: async () => null,
        prepareDescriptor: async () => null,
    }) as any
}

describe("CP-ctx-065 §7.4 — a failed Notices count withholds the dependent totals", () => {
    const messages = (noticeBody: string): any[] => [
        storedNotice("n_ctx", 0, "context", noticeBody, "sams", FIELDS, "ses_test"),
        {
            info: { id: "u1", role: "user", sessionID: "ses_test", time: { created: 1 } },
            parts: [{ id: "u1-t", type: "text", messageID: "u1", text: "the opening prompt" }],
        },
    ]

    it("the all-or-none guard covers Notices", () => {
        const failing = createSessionState(failingRegistry())
        failing.sessionId = "ses_test"
        assert.equal(
            analyzeTokens(failing, messages(`start state ${THROW_ON}`)).categoriesUnavailable,
            COUNTER_CAUSES.countFailed,
        )

        const healthy = createSessionState(failingRegistry())
        healthy.sessionId = "ses_test"
        const ok = analyzeTokens(healthy, messages("start state"))
        assert.equal(ok.categoriesUnavailable, null, "POSITIVE CONTROL: the same report counts")
        assert.ok((ok.notices ?? 0) > 0)
    })
})

// ===============================================================================================
// 6 — §12.1 "First reading": do ICM's gates admit an application before the first positive
//     input-side reading? Ordinary entry only (the compact-manual-entry variant is added at
//     integration). RESULT RECORDED HERE: an output-only first response establishes the epoch and
//     an accepted reading, so BOTH explicit execution and overflow's queue application are admitted
//     before any positive input-side reading; an all-zero first response establishes no epoch, so
//     staging refuses.
// ===============================================================================================

describe("CP-ctx-065 §12.1 — first-reading matched controls through the real transform", () => {
    const shapes = {
        positiveInput: { input: 40_000, output: 500, reasoning: 0, cache: { read: 0, write: 0 } },
        allZero: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        outputOnly: { input: 0, output: 500, reasoning: 0, cache: { read: 0, write: 0 } },
    } as const
    const authoring = (): any =>
        tAsst("a2", 5, undefined, [
            { type: "step-start", id: "a2_ss" },
            {
                type: "tool",
                id: "p-cmp",
                callID: "c-cmp",
                tool: "compress",
                state: { status: "completed", input: {}, output: "" },
            },
            {
                type: "tool",
                id: "p-exec",
                callID: "c-exec",
                tool: "execute-management",
                state: { status: "completed", input: {}, output: "" },
            },
        ])

    async function afterFirstResponse(tokens: any): Promise<{ state: any; history: any[] }> {
        const state = transformState()
        await observeTestReadingRequest(state, "a1", IDENTITY)
        await observeTestReadingRequest(state, "a2", IDENTITY)
        const history = [
            tNotice("n_ctx", 0, "context"),
            tUser("u1", 1),
            tAsst("a1", 2, tokens),
            authoring(),
        ]
        await transform(state, history)
        // Entered the way `icm-cmd init-management` leaves a phase: activated, phase active.
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        return { state, history }
    }
    function stageNoticeCompress(state: any, history: any[]): void {
        stageOperation(state, {
            tool: "compress",
            anchorMessageId: "n_ctx",
            expandedSummary: "SHORT SUMMARY",
            consumedBlockIds: [],
            manageableToolIds: [],
            manageableMessageIds: ["n_ctx"],
            preserveCallIds: [],
            outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] },
            newSummaryTokens: 4,
            liveRemoved: 600,
            plannedDelta: 596,
            guardCurrentTurn: true,
            authoredKey: resolveAuthoredKey(history, "a2", "compress"),
            origins: new Map(),
        } as any)
    }
    async function execute(state: any, history: any[]): Promise<string> {
        const tool: any = createExecuteTool({
            client: transformClient(() => history),
            config: transformConfig(),
            workingDirectory: "",
            logger,
            getState: () => state,
        } as any)
        return tool.execute({}, { sessionID: SES, messageID: "a2", ask: async () => {} })
    }
    function overflowApply(state: any, history: any[]): any {
        const config = transformConfig()
        config.contextAwareness.overflowProtection = {
            ...config.contextAwareness.overflowProtection,
            safetyMargin: 60_000,
            operationalRoom: 12_000,
        }
        // The shipping overflow geometry (`user-message-management.test.ts`): trigger 190,000, count 200,000.
        state.overflowBoundEffects = null
        state.modelContextLimit = 250_000
        state.modelInputLimit = 0
        state.contextAwareness.usableCapacity = 218_000
        state.contextAwareness.lastTokenCount = 200_000
        return applyQueueOnOverflowPreflight(
            state,
            config,
            logger,
            structuredClone(history),
            new Set(),
        )
    }

    it("POSITIVE INPUT SIDE (the ordinary case): epoch, reading, and both applications admitted; `fixed` available", async () => {
        const explicit = await afterFirstResponse(shapes.positiveInput)
        assert.ok(explicit.state.ordinaryCounterEpoch)
        assert.equal(explicit.state.acceptedReadingBinding?.reading.messageId, "a1")
        stageNoticeCompress(explicit.state, explicit.history)
        assert.match(await execute(explicit.state, explicit.history), /^Executed: 1 op/)

        const overflow = await afterFirstResponse(shapes.positiveInput)
        stageNoticeCompress(overflow.state, overflow.history)
        assert.equal(overflowApply(overflow.state, overflow.history)?.opCount, 1)
    })

    it("ALL-ZERO USAGE: no epoch, so staging (and hence either application) refuses", async () => {
        const { state, history } = await afterFirstResponse(shapes.allZero)
        assert.equal(state.ordinaryCounterEpoch, null)
        assert.throws(
            () => stageNoticeCompress(state, history),
            /Ordinary counter epoch is not established/,
        )
    })

    it("OUTPUT ONLY, NO INPUT SIDE: the gates ADMIT an application before the first positive input-side reading", async () => {
        const explicit = await afterFirstResponse(shapes.outputOnly)
        assert.ok(
            explicit.state.ordinaryCounterEpoch,
            "an output-only reading establishes the epoch",
        )
        assert.equal(explicit.state.acceptedReadingBinding?.reading.messageId, "a1")
        stageNoticeCompress(explicit.state, explicit.history)
        assert.match(
            await execute(explicit.state, explicit.history),
            /^Executed: 1 op/,
            "explicit execution admitted",
        )

        const overflow = await afterFirstResponse(shapes.outputOnly)
        stageNoticeCompress(overflow.state, overflow.history)
        assert.equal(
            overflowApply(overflow.state, overflow.history)?.opCount,
            1,
            "overflow's queue application admitted",
        )
    })

    it("so the disclosed residual's sign follows the summary: smaller summary → `fixed` low, larger → high", () => {
        // The first positive input-side reading (a2) then measured the request with the SUMMARY in
        // the notice's place: SYSTEM + first user + summary. The subtraction still removes the raw
        // notice, read from stored history. A no-text output-only a1 isolates that one residual.
        // Kept under 1,000 so `fixed` renders unrounded (`~NNN`, not `~N.NK`).
        const SYSTEM = 600
        const firstUserText = "OPENING INSTRUCTION ".repeat(20)
        const ctx = storedNotice("n_ctx", 90, "context", "SESSION START STATE ".repeat(50))
        const residualFor = (summary: string): number => {
            const input = goldenAdapterInput({})
            const a1 = input.raw.find((m: any) => m.info.id === "a1")
            a1.info.tokens = { input: 0, output: 500, reasoning: 0, cache: { read: 0, write: 0 } }
            a1.parts = a1.parts.filter((p: any) => p.type === "step-finish")
            const a2 = input.raw.find((m: any) => m.info.id === "a2")
            a2.info.tokens = {
                input: SYSTEM + count(firstUserText) + count(summary),
                output: 700,
                reasoning: 0,
                cache: { read: 0, write: 0 },
            }
            input.raw.unshift(ctx)
            const fixed = fixedOf(buildTopologyView(input).block)
            assert.notEqual(fixed, null, "FIXTURE GUARD: the tier is derived")
            return (fixed as number) - SYSTEM
        }
        const noticeTokens = count(noticeTextOf(ctx))
        assert.equal(residualFor("S".repeat(40)), count("S".repeat(40)) - noticeTokens)
        assert.ok(residualFor("S".repeat(40)) < 0, "a summary smaller than the notice: `fixed` low")
        assert.ok(
            residualFor("L".repeat(2_000)) > 0,
            "a summary larger than the notice: `fixed` high",
        )
        assert.equal(residualFor("L".repeat(2_000)), count("L".repeat(2_000)) - noticeTokens)
    })
})
