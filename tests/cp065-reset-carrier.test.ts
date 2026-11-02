/**
 * CP-ctx-065 §6 — reset's method arrives in the result of the `icm-cmd reset` call that starts it,
 * in every mode, instead of being appended to the system prompt (§1.2 item 5; §8.6; P12; §10's
 * "Reset first-presentation failure under overflow" and "Reset authority, eligibility and
 * cleanup" rows; §12.1 gate "Reset").
 *
 * Three pieces share one record (`SessionState.resetCarrier`): the reset the IPC fence admitted
 * writes it; ICM's `tool.execute.after` handler appends the method to exactly that call's output;
 * the first preparation afterwards checks the result, with the method, is in the view ICM sends,
 * and otherwise ends the reset ELEVATION only. These tests drive the real handlers - the IPC
 * server, `handleReset`, the after-hook and the messages transform - with positive and
 * confusable negative controls. They are not the live host gate: §12.1 requires the real host and
 * plugins, which this suite does not run.
 *
 * Expected strings are written out from the CP rather than imported from the source, so a drift
 * on either side is caught.
 */
import { describe, it, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { createTestSessionState, establishExactOwningCurrency } from "./ordinary-epoch-fixture.js"
import { withLegacyProtection } from "./legacy-protection-fixture.js"
import { updateContextUsage } from "../lib/hooks.js"
import { createKernelStepFixture as createChatMessageTransformHandler } from "./kernel-step-fixture"
import { assignMessageRefs } from "./message-refs-fixture.js"
import { createPruneTool } from "../lib/tools/prune.js"
import { createExecuteTool } from "../lib/tools/execute.js"
import { createIcmIpcServer } from "../lib/ipc-server.js"
import { handleReset } from "../lib/commands/reset.js"
import { handleInitManagement } from "../lib/commands/init-management.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { __resetLanesForTests } from "../lib/state/mutation-lane.js"
import { stageOperation } from "../lib/state/staged-queue.js"
import { saveSessionState } from "../lib/state/persistence.js"
import { restoreFromPersistence } from "../lib/state/state.js"
import { RESET_INVOKER_GONE_TEXT, RESET_NOT_PRESENTED_TEXT } from "../lib/messages/inject.js"
import {
    checkResetFirstPresentation,
    createResetCarrierHandler,
    findResetPresentation,
    renderResetMethodBlock,
    resetInvokerEvidence,
} from "../lib/messages/reset-carrier.js"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8").replace(/\r\n/g, "\n")

const SES = "ses_cp065_reset"
const RESET_CALL = "call-reset"

// CP §8.6, PROPOSED — verbatim.
const HEADING = "ICM · Reset protocol."
const NOT_PRESENTED =
    "ICM · Reset inactive. Initial delivery of its protocol could not be confirmed. Reset protection grants and any remaining staged operations were cleared; applied changes were retained."
const NOT_PRESENTED_DIRECTIVE = `<system-reminder>\n${NOT_PRESENTED}\n</system-reminder>`
const INVOKER_GONE =
    "ICM · Reset inactive. Its initiating call could not be confirmed in this branch. Reset protection grants and staged operations were cleared."
const INVOKER_GONE_DIRECTIVE = `<system-reminder>\n${INVOKER_GONE}\n</system-reminder>`
// The reset-availability notice (E.12), withheld beside either disclosure.
const AVAILABLE = "IN-SESSION RESET AVAILABLE."
// The ordinary no-management close (E.4b) a phase without reset takes.
const NO_MANAGEMENT_CLOSE = "Management phase closed"
const OVERFLOW_HEAD = "OVERFLOW-THRESHOLD."
const LICENSED_CLOSE = "Management tools are licensed;"
const RESET_COMPLETED_CLOSE = "The reset completed and this management phase closed"

/** The block the carrier must append: canonical `reset.md` under §8.6's heading, wrapped. */
function expectedMethodBlock(): string {
    // The generator strips the latest-only source provenance; compare its whole payload, not
    // a comment that never reaches a provider. CP073 independently pins raw/generated parity.
    const method = read("lib/prompts/reset.md").replace(/^<!--[^\n]*-->\n/, "").trim()
    return `<system-reminder>\n${HEADING}\n\n${method}\n</system-reminder>`
}

// --- fixtures ----------------------------------------------------------------

function captureLogger(): any {
    const entries: { level: string; message: string; data?: any }[] = []
    const l: any = {
        entries,
        debug(message: string, data?: any) {
            entries.push({ level: "debug", message, data })
        },
        info(message: string, data?: any) {
            entries.push({ level: "info", message, data })
        },
        warn(message: string, data?: any) {
            entries.push({ level: "warn", message, data })
        },
        error(message: string, data?: any) {
            entries.push({ level: "error", message, data })
        },
        async saveContext() {},
    }
    l.forSession = () => l
    return l
}

const logged = (logger: any, message: string): any[] =>
    logger.entries.filter((e: any) => e.message === message)

/** A client that accepts user-facing warnings; the model catalog is left unavailable. */
function fakeClient(): any {
    return { session: { prompt: async () => {} } }
}

/**
 * Shipped defaults with `cp066-overflow-directive.test.ts`'s same-transform overflow settings:
 * auto-compaction off (the boundary is the model input limit), test-scale overflow margins, and
 * a token factor of 1 so the projection and the staged queue share one arithmetic.
 */
function transformConfig(mode = "cyclic", managementPhase?: number): any {
    const config: any = withLegacyProtection(deepCloneConfig(defaultConfig))
    config.compactionAuto = false
    config.contextAwareness.mode = mode
    if (managementPhase !== undefined) {
        config.contextAwareness.thresholds = {
            ...config.contextAwareness.thresholds,
            managementPhase,
        }
    }
    config.contextAwareness.stepProtection = 0
    config.contextAwareness.overflowProtection.safetyMargin = 2_000
    config.contextAwareness.overflowProtection.operationalRoom = 4_000
    config.contextAwareness.overflowProtection.deprioritizeBelowTokens = 100
    config.contextAwareness.overflowProtection.anthropicTokenFactor = 1
    return config
}

/** A session eligible for reset: activated, with capacity-conditioned management evidence. */
function sessionState(): any {
    const state: any = createTestSessionState()
    state.sessionId = SES
    state.agentName = "test-agent"
    state.contextAwareness.activated = true
    state.capacityManagementOccurred = true
    state.modelContextLimit = 1_000_000
    state.modelInputLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.lastUserMessageId = "u-current"
    return state
}

function userMessage(id: string, created: number): any {
    return {
        info: {
            id,
            sessionID: SES,
            role: "user",
            time: { created },
            agent: "build",
            model: { providerID: "anthropic", modelID: "claude-test" },
        },
        parts: [{ type: "text", text: "user turn", id: `${id}_p`, messageID: id, sessionID: SES }],
    }
}

function assistantMessage(id: string, created: number, parts: any[], extra: any = {}): any {
    return { info: { id, sessionID: SES, role: "assistant", time: { created }, ...extra }, parts }
}

/** The step's reading: a finished tool-calls step, so no turn boundary closes the phase. */
function readingMessage(id: string, created: number, total: number, reasoning: number): any {
    return assistantMessage(id, created, [{ type: "text", id: `prt_${id}`, text: "reading" }], {
        finish: "tool-calls",
        tokens: { input: total - 100, output: 100, reasoning, cache: { read: 0, write: 0 } },
    })
}

/** The reset call's stored part: completed with `output`, or failed before the hook ran. */
function resetPart(output: string | null, callID = RESET_CALL): any {
    const input = { command: "icm-cmd reset", description: "Start an in-session reset" }
    return {
        type: "tool",
        id: `prt_${callID}`,
        callID,
        tool: "bash",
        state:
            output === null
                ? { status: "error", input, error: "Error: spawn failed" }
                : { status: "completed", input, output, title: "icm-cmd reset", metadata: {} },
    }
}

function reliefPart(repetitions = 1_000): any {
    return {
        type: "tool",
        id: "prt_relief",
        callID: "call-relief",
        tool: "read",
        state: {
            status: "completed",
            input: { filePath: "/tmp/relief.txt" },
            output: "relief output ".repeat(repetitions),
        },
    }
}

/** user → the step that ran `icm-cmd reset` → the step's reading. */
function view(
    parts: any[],
    reading = { total: 300_000, reasoning: 0 },
    resetStepInfo: any = {},
): any[] {
    const base = Date.now()
    return [
        userMessage("u-current", base),
        assistantMessage("a-001", base + 1, parts, resetStepInfo),
        readingMessage("a-002", base + 2, reading.total, reading.reasoning),
    ]
}

function injectedText(messages: any[]): string {
    let out = ""
    for (const m of messages) {
        for (const p of m.parts || []) {
            if (typeof p.text === "string") out += "\n" + p.text
        }
    }
    return out
}

const occurrences = (text: string, needle: string): number => text.split(needle).length - 1

/**
 * The host sequence for one admitted reset: `handleReset` (as the fence dispatches it, with the
 * resolved invoker), then the CLI prints the handler's message as the Bash output, then ICM's
 * `tool.execute.after` handler sees that output. Returns the output as OpenCode would store it.
 */
async function startReset(
    state: any,
    config: any,
    logger: any,
    callId = RESET_CALL,
): Promise<string> {
    const invoker: any = { kind: "tool-call", messageId: "a-001", partId: `prt_${callId}`, callId }
    const result = await handleReset({
        client: {},
        state,
        config,
        logger,
        sessionId: SES,
        messages: [],
        invoker,
    })
    assert.equal(result.success, true, `precondition: the reset is admitted (${result.message})`)
    const output = { title: "icm-cmd reset", output: `${result.message}\n`, metadata: {} }
    await createResetCarrierHandler(new Map([[SES, state]]), logger)(
        { tool: "bash", sessionID: SES, callID: callId },
        output,
    )
    return output.output
}

let storedPreparation = 0
async function prepare(
    state: any,
    config: any,
    messages: any[],
    logger: any,
    input: any = {},
    client: any = fakeClient(),
): Promise<string> {
    // The stored producer does not append its notice to this request. This harness returns the
    // captured write beside the legacy carrier text so both transport paths prove the same
    // exact payload. It does not pretend the captured write was already in the model's view.
    const notices: string[] = []
    const transformInput = input.notices?.requestOnly === "refuse"
        ? {
              ...input,
              responseID: input.responseID ?? `r_reset_stored_${++storedPreparation}`,
              notices: { ...input.notices, store: input.notices.store ?? (async (notice: any) => {
                  notices.push(notice.text)
                  return "stored"
              }) },
          }
        : input
    const handler = createChatMessageTransformHandler(
        client,
        new Map([[SES, state]]),
        logger,
        config,
    )
    await handler(transformInput, { messages })
    return [injectedText(messages), ...notices].join("\n")
}

/** Compact needs stored delivery; under request-only delivery it resolves to optimize. */
const modeInput = (mode: string): any =>
    mode === "compact" ? { notices: { requestOnly: "refuse" } } : {}

/** A client whose storage answers the numbering reconcile's corroboration read. */
function storingClient(stored: () => any[]): any {
    return { session: { prompt: async () => {}, messages: async () => ({ data: stored() }) } }
}

/** An application needs a real accepted reading and the masses the prune producer prices. */
async function stageReliefPrune(
    state: any,
    config: any,
    logger: any,
    messages: any[],
): Promise<void> {
    const identity = { providerId: "anthropic", modelId: "claude-test", apiModelId: "claude-test" }
    for (const message of messages.filter((m) => m.info.role === "assistant")) {
        message.info.providerID = identity.providerId
        message.info.modelID = identity.modelId
    }
    await establishExactOwningCurrency(state, ["a-001", "a-002"], identity)
    state.modelLimitsFor = { ...identity }
    updateContextUsage(state, config, logger, messages, new Set(), false)
    assert.equal(
        state.acceptedReadingBinding?.reading.messageId,
        "a-002",
        "precondition: the production reading selector accepted the actual usage-bearing response",
    )
    assert.equal(
        state.contextAwareness.lastTokenCount,
        messages.at(-1).info.tokens.input + messages.at(-1).info.tokens.output,
        "precondition: the ordinary base agrees with that response, not a separately seeded scalar",
    )

    assignMessageRefs(state, messages)
    const ref = `${state.messageRefs.byRawId.get("a-001")}-call-r`
    state.manageableIdMap.set(ref, "call-relief")
    const callID = "call-prune"
    messages.at(-1).parts.push({
        type: "tool",
        id: "prt_call-prune",
        callID,
        tool: "prune",
        state: { status: "running", input: { ids: [ref] }, time: { start: Date.now() } },
    })
    await createPruneTool({
        client: storingClient(() => messages),
        config,
        logger,
        getState: () => state,
        workingDirectory: "",
    } as any).execute({ ids: [ref] }, { sessionID: SES, messageID: "a-002", callID } as any)
    const staged = state.stagedOps.at(-1)
    assert.equal(staged?.tool, "prune", "the real prune path staged the application")
    assert.ok(
        staged.targetMasses?.["call-relief"].ordinary > 0,
        "precondition: the selected counter priced the actual output's gross ordinary removal",
    )
    assert.equal(staged.origins.get("call-relief")?.originMessageId, "u-current")
    assert.ok(staged.plannedDelta > 0)
}

// --- multi-turn history, for cleanup (QF-4) and retargeted phases -----------------------------

const B = 1_700_000_000_000
const textPart = (id: string, text: string): any => ({ type: "text", id: `prt_${id}`, text })

/** A finished tool-calls step carrying `parts`, with its own reading. */
function step(id: string, created: number, parts: any[], total = 300_000): any {
    return assistantMessage(id, created, parts, {
        finish: "tool-calls",
        tokens: { input: total - 100, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
    })
}

const INIT_INVOKER: any = {
    kind: "tool-call",
    messageId: "a-a",
    partId: "prt_call-init",
    callId: "call-init",
}

function initPart(): any {
    const input = { command: "icm-cmd init-management", description: "Enter management" }
    return {
        type: "tool",
        id: "prt_call-init",
        callID: "call-init",
        tool: "bash",
        state: {
            status: "completed",
            input,
            output: "Management phase initiated.\n",
            title: "icm-cmd init-management",
            metadata: {},
        },
    }
}

/** Earlier work - with the relief read, so a staged prune has a target that outlives the undo. */
const turn0 = (): any[] => [userMessage("u-0", B), step("a-0", B + 1, [reliefPart()])]
/** The turn that ran `icm-cmd init-management`. */
const turnA = (): any[] => [userMessage("u-a", B + 10), step("a-a", B + 11, [initPart()])]
/** The turn that ran `icm-cmd reset` (the same IDs `startReset`'s invoker names). */
const turnB = (resetParts: any[]): any[] => [
    userMessage("u-current", B + 20),
    assistantMessage("a-001", B + 21, resetParts),
    readingMessage("a-002", B + 22, 300_000, 0),
]
const laterTurn = (): any[] => [
    userMessage("u-later", B + 30),
    step("a-later", B + 31, [textPart("a-later", "later work")]),
]
/** The user's prompt after an `/undo`. */
const nextPrompt = (): any[] => [userMessage("u-next", B + 40)]

/** A completed native compaction, as `findLatestCompletedCompaction` recognises it. */
const compactionPair = (created: number): any[] => [
    {
        info: {
            id: "u_compact",
            sessionID: SES,
            role: "user",
            time: { created },
            agent: "build",
            model: { providerID: "anthropic", modelID: "claude-test" },
        },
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
        parts: [textPart("a_summary", "COMPACTION SUMMARY")],
    },
]

async function enterInitManagement(state: any, config: any, logger: any): Promise<void> {
    const result = await handleInitManagement({
        client: {},
        state,
        config,
        logger,
        sessionId: SES,
        messages: [],
        invoker: INIT_INVOKER,
    })
    assert.equal(result.success, true, `precondition: init-management admitted (${result.message})`)
    assert.equal(state.phaseReason, "optimization-checkpoint")
}

/**
 * An optimize session whose reset settled first presentation on a full history: optionally begun
 * inside an `init-management` phase (turn A), with turn B's reset call holding the method.
 */
async function settledReset(
    config: any,
    logger: any,
    init = false,
): Promise<{ state: any; full: () => any[] }> {
    const state = sessionState()
    if (init) await enterInitManagement(state, config, logger)
    const stored = await startReset(state, config, logger)
    const full = (): any[] => [...turn0(), ...(init ? turnA() : []), ...turnB([resetPart(stored)])]
    // Explicit retained-kernel setup for lifetime-policy cases, not a claim that
    // the removed v1 host installs this step. Native normal delivery is tested below.
    checkResetFirstPresentation(state, config, logger, full())
    await prepare(state, config, full(), logger, { purpose: "prompt" })
    assert.equal(logged(logger, "Reset protocol presented").length, 1, "precondition: presented")
    assert.equal(state.resetActive, true, "precondition: the reset stands")
    return { state, full }
}

// --- IPC harness (as `invoker-fence.test.ts`: the real request path, `Bun.serve` stubbed) -----

interface Harness {
    request: (body: unknown) => Promise<Response>
    stop: () => void
}

function startHarness(state: any, messages: any[], config: any): Harness {
    const priorBun = (globalThis as any).Bun
    const box: { fetch: ((req: Request) => Response | Promise<Response>) | null } = { fetch: null }
    ;(globalThis as any).Bun = {
        serve(options: any) {
            box.fetch = options.fetch
            return { port: 9999, unref() {}, stop() {} }
        },
    }
    const server = createIcmIpcServer({
        client: { session: { messages: async () => ({ data: messages }) } },
        sessions: new Map([[SES, state]]),
        config,
        logger: captureLogger(),
    })
    const fetchHandler = box.fetch
    assert.ok(fetchHandler, "Bun.serve stub captured the fetch handler")
    return {
        request: (body: unknown) =>
            Promise.resolve(
                fetchHandler(
                    new Request("http://127.0.0.1:9999/command", {
                        method: "POST",
                        headers: {
                            authorization: `Bearer ${server.token}`,
                            "content-type": "application/json",
                        },
                        body: JSON.stringify(body),
                    }),
                ),
            ),
        stop: () => {
            ;(globalThis as any).Bun = priorBun
        },
    }
}

// =============================================================================================

describe("CP-ctx-065 §6 — the method block", () => {
    it("is canonical reset.md under §8.6's heading, inside the ICM directive wrapper, with LF line ends", () => {
        const block = renderResetMethodBlock()
        assert.equal(block, expectedMethodBlock())
        assert.ok(block.startsWith(`<system-reminder>\n${HEADING}\n\n## In-Session Reset\n`))
        assert.ok(!block.includes("\r"), "the same bytes on every checkout")
    })

    it("the §8.6 disclosure the source delivers is the CP's string", () => {
        assert.equal(`ICM · ${RESET_NOT_PRESENTED_TEXT}`, NOT_PRESENTED)
        assert.equal(`ICM · ${RESET_INVOKER_GONE_TEXT}`, INVOKER_GONE)
    })
})

describe("CP-ctx-065 §6 — ICM's tool.execute.after handler", () => {
    function carrierState(): any {
        const state = sessionState()
        state.resetActive = true
        state.allPromoted = true
        state.resetCarrier = {
            invoker: { kind: "tool-call", messageId: "a-001", partId: "prt_r", callId: RESET_CALL },
            appended: false,
            presentationPending: true,
            retargetedPhase: null,
        }
        return state
    }

    const hook = (state: any) => createResetCarrierHandler(new Map([[SES, state]]), captureLogger())
    const bashOutput = (output: any = "In-session reset initiated.\n") => ({
        title: "bash",
        output,
        metadata: {},
    })

    it("appends the method to the reset call's output exactly once", async () => {
        const state = carrierState()
        const output = bashOutput()
        await hook(state)({ tool: "bash", sessionID: SES, callID: RESET_CALL }, output)
        // The CLI's trailing newline plus one more: a blank line before the block.
        assert.equal(output.output, `In-session reset initiated.\n\n${expectedMethodBlock()}`)
        assert.equal(state.resetCarrier.appended, true)

        // The same call again (a second plugin trigger, a retry) adds nothing.
        await hook(state)({ tool: "bash", sessionID: SES, callID: RESET_CALL }, output)
        assert.equal(occurrences(output.output, HEADING), 1)
    })

    it("CONTROL: a non-reset Bash call in the same session is untouched; the reset call still gets the method", async () => {
        const state = carrierState()
        const other = bashOutput("git status\n")
        await hook(state)({ tool: "bash", sessionID: SES, callID: "call-other" }, other)
        assert.equal(other.output, "git status\n", "same tool, different call: nothing appended")
        assert.equal(state.resetCarrier.appended, false)

        const reset = bashOutput()
        await hook(state)({ tool: "bash", sessionID: SES, callID: RESET_CALL }, reset)
        assert.ok(reset.output.includes(HEADING), "the matching call is still served")
    })

    it("a session without a reset in flight is untouched, and one session's carrier does not reach another", async () => {
        const idle = sessionState()
        const busy = carrierState()
        const sessions = new Map<string, any>([
            [SES, idle],
            ["ses_other", busy],
        ])
        const output = bashOutput()
        await createResetCarrierHandler(sessions, captureLogger())(
            { tool: "bash", sessionID: SES, callID: RESET_CALL },
            output,
        )
        assert.equal(output.output, "In-session reset initiated.\n")
        assert.equal(busy.resetCarrier.appended, false)
    })

    it("declines once the episode ended before the call returned (a sibling completed or cancelled it)", async () => {
        const state = carrierState()
        state.resetActive = false
        const output = bashOutput()
        await hook(state)({ tool: "bash", sessionID: SES, callID: RESET_CALL }, output)
        assert.equal(output.output, "In-session reset initiated.\n")
        assert.equal(state.resetCarrier.appended, false)
    })

    it("keeps the call's own output intact: blank-line separation, no extra line after a trailing newline", async () => {
        const cases: [string, string][] = [
            ["", ""],
            ["done\n", "\n"],
            ["done", "\n\n"],
        ]
        for (const [base, separator] of cases) {
            const state = carrierState()
            const output = bashOutput(base)
            await hook(state)({ tool: "bash", sessionID: SES, callID: RESET_CALL }, output)
            assert.equal(
                output.output,
                `${base}${separator}${expectedMethodBlock()}`,
                JSON.stringify(base),
            )
        }
    })

    it("a non-text output is left as is", async () => {
        const state = carrierState()
        // Built directly: `bashOutput(undefined)` would take the default parameter.
        const output: any = { title: "bash", output: undefined, metadata: {} }
        await hook(state)({ tool: "bash", sessionID: SES, callID: RESET_CALL }, output)
        assert.equal(output.output, undefined)
        assert.equal(state.resetCarrier.appended, false)
    })
})

describe("CP-ctx-065 §6 — the carrier is written by the reset the IPC fence admitted", () => {
    let harness: Harness | null = null

    beforeEach(() => {
        __resetLanesForTests()
    })

    afterEach(() => {
        harness?.stop()
        harness = null
        __resetLanesForTests()
    })

    const fencedMessages = (callID: string): any[] => [
        assistantMessage("msg_a", Date.now(), [
            { type: "tool", id: "prt_bash_1", callID, tool: "bash", state: { status: "running" } },
        ]),
    ]

    it("an admitted reset names its fenced invoking call, and the after-hook appends to exactly that call", async () => {
        const state = sessionState()
        harness = startHarness(state, fencedMessages("call_bash_reset"), transformConfig())
        const response = await harness.request({
            command: "reset",
            args: [],
            sessionId: SES,
            invokerCallId: "call_bash_reset",
        })
        const body = (await response.json()) as any
        assert.equal(response.status, 200, body.message)
        assert.equal(body.success, true)
        assert.equal(state.resetActive, true, "immediate activation is unchanged")
        assert.deepEqual(state.resetCarrier, {
            invoker: {
                kind: "tool-call",
                messageId: "msg_a",
                partId: "prt_bash_1",
                callId: "call_bash_reset",
            },
            appended: false,
            presentationPending: true,
            retargetedPhase: null,
        })

        const output = { title: "icm-cmd reset", output: `${body.message}\n`, metadata: {} }
        await createResetCarrierHandler(new Map([[SES, state]]), captureLogger())(
            { tool: "bash", sessionID: SES, callID: "call_bash_reset" },
            output,
        )
        assert.equal(output.output, `${body.message}\n\n${expectedMethodBlock()}`)
    })

    it("CONTROL: a refused reset writes no carrier, and its call's output is untouched", async () => {
        const state = sessionState()
        state.contextAwareness.activated = false // eligibility requires activation
        harness = startHarness(state, fencedMessages("call_bash_reset"), transformConfig())
        const response = await harness.request({
            command: "reset",
            args: [],
            sessionId: SES,
            invokerCallId: "call_bash_reset",
        })
        const body = (await response.json()) as any
        assert.equal(body.success, false)
        assert.equal(state.resetActive, false)
        assert.equal(state.resetCarrier, null)

        const output = { title: "icm-cmd reset", output: `${body.message}\n`, metadata: {} }
        await createResetCarrierHandler(new Map([[SES, state]]), captureLogger())(
            { tool: "bash", sessionID: SES, callID: "call_bash_reset" },
            output,
        )
        assert.equal(output.output, `${body.message}\n`)
    })

    it("the system-prompt path no longer renders reset.md; the carrier owns it", () => {
        // CP-ctx-074 C-2: v1 entry registration assertion removed.
        // TODO(C-15): native v2 shell result registration/carrier integration.
        assert.ok(
            !read("lib/hooks.ts").includes("renderResetPrompt"),
            "hooks.ts renders no reset text",
        )
        // Positive control for the absence: the method still has a renderer, and it is the carrier's.
        assert.ok(read("lib/messages/reset-carrier.ts").includes("renderResetPrompt()"))
    })
})

describe("CP-ctx-065 §6 — the presentation verdict", () => {
    const invoker: any = {
        kind: "tool-call",
        messageId: "a-001",
        partId: `prt_${RESET_CALL}`,
        callId: RESET_CALL,
    }
    const withMethod = () => `In-session reset initiated.\n\n${expectedMethodBlock()}`

    it("finds the result with the method, and names each way it can be missing", () => {
        assert.deepEqual(findResetPresentation(view([resetPart(withMethod())]), invoker), {
            presented: true,
        })
        // CONFUSABLE CONTROL: a method-bearing call that reuses the ID in another message (routes
        // with message-scoped IDs) is not the recorded call - located by message and part, as the
        // QF-4 row locates it.
        const reused = [
            ...view([]),
            assistantMessage("a-x", Date.now() + 5, [resetPart(withMethod())]),
        ]
        assert.deepEqual(findResetPresentation(reused, invoker), {
            presented: false,
            cause: "call-absent",
        })
        assert.deepEqual(findResetPresentation(view([]), invoker), {
            presented: false,
            cause: "call-absent",
        })
        assert.deepEqual(findResetPresentation(view([resetPart(null)]), invoker), {
            presented: false,
            cause: "call-not-completed",
        })
        assert.deepEqual(
            findResetPresentation(view([resetPart("In-session reset initiated.\n")]), invoker),
            { presented: false, cause: "method-absent" },
        )
        const cleared = resetPart(withMethod())
        cleared.state.time = { start: 1, end: 2, compacted: 3 }
        assert.deepEqual(findResetPresentation(view([cleared]), invoker), {
            presented: false,
            cause: "result-cleared",
        })
    })

    it("an errored response is suppressed - unless it was aborted with more than step markers and reasoning", () => {
        const errored = view([resetPart(withMethod())], undefined, {
            error: { name: "APIError", data: { message: "overloaded" } },
        })
        assert.deepEqual(findResetPresentation(errored, invoker), {
            presented: false,
            cause: "errored-response-suppressed",
        })
        // CONFUSABLE CONTROL: also errored, but aborted with a tool part - OpenCode sends it.
        const aborted = view([resetPart(withMethod())], undefined, {
            error: { name: "MessageAbortedError", data: { message: "aborted" } },
        })
        assert.deepEqual(findResetPresentation(aborted, invoker), { presented: true })
    })

    it("with no reset in flight the check does nothing", () => {
        const state = sessionState()
        assert.equal(
            checkResetFirstPresentation(state, transformConfig(), captureLogger(), []),
            "none",
        )
    })
})

describe("CP-ctx-065 §6 — retained failure policy and actual Native first presentation", () => {
    for (const mode of ["optimize", "cyclic", "compact"]) {
        it(`SETTLED (${mode}): the result with the method is in the view - reset stays active and nothing is disclosed`, async () => {
            // R47: real Native producer, shell result, policy and first presentation.
            // This normal path does not settle the separate late-co-tenant ordering question.
            const { nativeResetScene } = await import("./native-reset-scene-fixture")
            const { texts } = await import("./host-v2-a3-phaseb-fixture")
            const f = await nativeResetScene(mode as any, RESET_CALL)
            try {
            const { h, state, stored } = f
            assert.equal(occurrences(stored, HEADING), 1, "the method rides the call's result")

            const current = await h.prepare("msg_reset_scene_first")
            const text = [...texts(current.event.tail ?? []), ...[...h.inbox.values()].map((item) => item.text)].join("\n")

            // The transform reads `resolvedMode ?? configuredMode`; without H4 only compact resolves
            // here (the system-prompt handler resolves the others).
            assert.equal(
                state.resolvedMode ?? state.enrolledContextAwareness?.configuredMode,
                mode,
                "precondition: the mode under test is the effective mode",
            )
            assert.equal(h.logs.filter((entry) => entry.message === "Reset protocol presented").length, 1)
            assert.ok(state.resetCarrier, "the actual presented reset keeps its invoker witness")
            assert.equal(state.resetCarrier.presentationPending, false, "the check is consumed")
            assert.equal(state.resetCarrier.invoker.callId, RESET_CALL, "QF-4 keeps watching it")
            assert.equal(state.resetActive, true)
            assert.equal(state.allPromoted, true)
            assert.equal(state.contextAwareness.managementPhaseActive, true)
            assert.equal(state.phaseReason, "in-session-reset")
            assert.ok(!text.includes(NOT_PRESENTED))
            assert.ok(!text.includes(HEADING), "ICM's notices do not repeat the method")
            } finally { await f.h.close() }
        })

        it(`PRE-HOOK FAILURE (${mode}): Bash failed before the hook - the elevation ends with §8.6's disclosure and the phase closes as it would without reset`, async () => {
            const config = transformConfig(mode)
            const logger = captureLogger()
            const state = sessionState()
            await startReset(state, config, logger)
            // A sibling call staged in the same step, after the reset was admitted.
            stageOperation(state, {
                tool: "prune",
                callIDs: ["call-relief"],
                plannedDelta: 3_000,
                origins: new Map(),
            })
            const cycleBefore = state.contextAwareness.managementCycleCount
            const resetCountBefore = state.resetCount

            const messages = view([reliefPart(), resetPart(null)])
            // R47: this is the retained FAILURE-POLICY component, not a recreated
            // host transformer. Native normal delivery is independently exercised
            // above; this direct decision does not accept late co-tenant ordering.
            checkResetFirstPresentation(state, config, logger, messages)
            const text = await prepare(state, config, messages, logger, modeInput(mode))

            // The transform reads `resolvedMode ?? configuredMode`; without H4 only compact resolves
            // here (the system-prompt handler resolves the others).
            assert.equal(
                state.resolvedMode ?? state.enrolledContextAwareness.configuredMode,
                mode,
                "precondition: the mode under test is the effective mode",
            )
            assert.ok(!text.includes(AVAILABLE), "no availability notice beside the disclosure")
            assert.equal(state.resetNoticeShown, false, "its latch stays unset")

            const ended = logged(logger, "Reset elevation ended - protocol not presented")
            assert.equal(ended.length, 1)
            assert.equal(ended[0].data.cause, "call-not-completed")
            assert.equal(ended[0].data.discardedOps, 1, "the staged operation was cleared")
            assert.equal(
                ended[0].data.phase,
                "closing",
                "30%: neither capacity nor overflow holds it",
            )
            assert.equal(state.resetActive, false)
            assert.equal(state.allPromoted, false)
            assert.equal(state.stagedOps.length, 0)
            assert.equal(state.contextAwareness.managementPhaseActive, false)
            assert.equal(state.resetCount, resetCountBefore, "no completion is recorded")
            assert.equal(
                state.contextAwareness.managementCycleCount,
                cycleBefore,
                "no cycle is credited",
            )

            assert.equal(occurrences(text, NOT_PRESENTED_DIRECTIVE), 1, "disclosed once, verbatim")
            assert.ok(text.includes(NO_MANAGEMENT_CLOSE), "the ordinary no-management close")
            assert.ok(
                text.indexOf(NOT_PRESENTED) < text.indexOf(NO_MANAGEMENT_CLOSE),
                "the disclosure explains the close that follows it",
            )
            assert.equal(logged(logger, "Context usage updated").length, 1, "one accounting pass")
        })
    }

    it("SUPPRESSED ERRORED RESPONSE: the method was appended but OpenCode drops the errored step - the elevation ends", async () => {
        const config = transformConfig()
        const logger = captureLogger()
        const state = sessionState()
        const stored = await startReset(state, config, logger)
        const messages = view([resetPart(stored)], undefined, {
            error: { name: "APIError", data: { message: "overloaded" } },
        })

        // Retained response-suppression policy; no Native final-order acceptance.
        checkResetFirstPresentation(state, config, logger, messages)
        const text = await prepare(state, config, messages, logger)

        const ended = logged(logger, "Reset elevation ended - protocol not presented")
        assert.equal(ended.length, 1)
        assert.equal(ended[0].data.cause, "errored-response-suppressed")
        assert.equal(ended[0].data.appended, true, "the hook ran; the response was suppressed")
        assert.equal(state.resetActive, false)
        assert.equal(occurrences(text, NOT_PRESENTED_DIRECTIVE), 1)
    })

    it("CONTROL: an aborted response that kept its tool part is sent - the reset settles", async () => {
        const config = transformConfig()
        const logger = captureLogger()
        const state = sessionState()
        const stored = await startReset(state, config, logger)
        const messages = view([resetPart(stored)], undefined, {
            error: { name: "MessageAbortedError", data: { message: "aborted" } },
        })

        checkResetFirstPresentation(state, config, logger, messages)
        const text = await prepare(state, config, messages, logger)

        assert.equal(logged(logger, "Reset protocol presented").length, 1)
        assert.equal(state.resetActive, true)
        assert.ok(!text.includes(NOT_PRESENTED))
    })

    for (const [label, managementPhase, holder] of [
        ["capacity holds the phase", undefined, "capacity-threshold"],
        ["overflow holds the phase (capacity phases off)", 0, "overflow"],
    ] as const) {
        it(`OVERFLOW-WITHHELD (${label}): the elevation ends, this preparation's overflow directive is still delivered, and the phase stays open`, async () => {
            const config = transformConfig("cyclic", managementPhase)
            const logger = captureLogger()
            const state = sessionState()
            const stored = await startReset(state, config, logger)
            // 850,000 + 148,500 of reasoning crosses the 998,000 trigger; the reset call's result
            // is the only text tool output, so overflow withholds it.
            const messages = view([resetPart(stored)], { total: 850_000, reasoning: 148_500 })

            const text = await prepare(state, config, messages, logger)

            assert.ok(
                state.overflowWithheldCallIds.has(RESET_CALL),
                "precondition: overflow withheld it",
            )
            const ended = logged(logger, "Reset elevation ended - protocol not presented")
            assert.equal(ended.length, 1)
            assert.equal(ended[0].data.cause, "method-absent")
            assert.equal(ended[0].data.phase, holder === "overflow" ? "overflow" : "capacity")
            assert.equal(state.resetActive, false)
            assert.equal(state.allPromoted, false)

            // This preparation's overflow facts survive the end of the elevation.
            assert.equal(state.overflowEventThisStep, true)
            assert.ok(state.lastOverflowProjection, "the projection is kept")
            assert.equal(state.contextAwareness.managementPhaseActive, true, "the phase stays open")
            assert.equal(state.phaseReason, holder, "decided as without reset")

            assert.equal(occurrences(text, OVERFLOW_HEAD), 1, "one overflow directive")
            // Scoped to the overflow block: capacity entry's own directive carries the same words.
            const overflowBlock = text.slice(text.indexOf(OVERFLOW_HEAD)).split("</system-reminder>")[0]
            assert.ok(overflowBlock.includes(LICENSED_CLOSE), "it truthfully says the tools are licensed")
            assert.ok(!text.includes(RESET_COMPLETED_CLOSE), "and does not claim a completed reset")
            assert.equal(occurrences(text, NOT_PRESENTED_DIRECTIVE), 1)
            assert.ok(!text.includes(NO_MANAGEMENT_CLOSE), "nothing closed the phase")
        })
    }

    it("APPLIED EDITS KEPT: overflow applies the queue without completing the reset, the result never arrived - edits stay, capacity holds the phase", async () => {
        const config = transformConfig()
        const logger = captureLogger()
        const state = sessionState()
        await startReset(state, config, logger)
        // 960,000 + 60,000 crosses the trigger. Price the real relief output rather than invent
        // a 30K planned delta; its application leaves the count above reset's completion target.
        const messages = view([reliefPart(10_000), resetPart(null)], {
            total: 960_000,
            reasoning: 60_000,
        })
        await stageReliefPrune(state, config, logger, messages)

        const text = await prepare(state, config, messages, logger)

        assert.equal(state.overflowQueueAppliedThisStep?.opCount, 1, "overflow applied the queue")
        assert.equal(state.overflowQueueAppliedThisStep?.completedReset, false)
        const ended = logged(logger, "Reset elevation ended - protocol not presented")
        assert.equal(ended.length, 1)
        assert.equal(ended[0].data.phase, "capacity")
        assert.equal(
            state.outputAuthority.outputs.revisions["call-relief"].revisions.at(-1).representation
                .kind,
            "prune",
            "the applied prune stays",
        )
        assert.equal(state.resetActive, false)
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.phaseReason, "capacity-threshold")
        assert.equal(occurrences(text, OVERFLOW_HEAD), 1)
        assert.equal(occurrences(text, NOT_PRESENTED_DIRECTIVE), 1)
    })

    it("STALE CHECK DROPPED: the same preparation's overflow apply completed the reset first - nothing is ended or disclosed", async () => {
        const config = transformConfig()
        const logger = captureLogger()
        const state = sessionState()
        await startReset(state, config, logger)
        const resetCountBefore = state.resetCount
        // The same view as the failure cases (the result never arrived), so only the episode's
        // end distinguishes "dropped" from "ended": 920,000 + 100,000 crosses the trigger, and
        // the selected counter prices enough actual relief for the apply to complete the reset.
        const messages = view([reliefPart(50_000), resetPart(null)], {
            total: 920_000,
            reasoning: 100_000,
        })
        await stageReliefPrune(state, config, logger, messages)

        const text = await prepare(state, config, messages, logger)

        assert.equal(state.overflowQueueAppliedThisStep?.completedReset, true, "precondition")
        assert.equal(state.resetCount, resetCountBefore + 1, "the completion stands")
        assert.equal(
            logged(logger, "Reset first-presentation check dropped - its episode already ended")
                .length,
            1,
        )
        assert.equal(logged(logger, "Reset elevation ended - protocol not presented").length, 0)
        assert.equal(state.resetCarrier, null)
        assert.ok(!text.includes(NOT_PRESENTED))
    })
})

describe("CP-ctx-065 §6 — an elevation that ends inside a phase reset did not open returns that phase", () => {
    it("RETARGETED (optimize): a failed first presentation inside an init-management phase gives it back its reason, open; no availability notice beside the disclosure, which keeps its ordinary later trigger", async () => {
        const config = transformConfig("optimize")
        const logger = captureLogger()
        const state = sessionState()
        await enterInitManagement(state, config, logger)
        state.managementPhaseActiveLastStep = true // the phase's entry preparation already ran
        await startReset(state, config, logger)
        assert.deepEqual(state.resetCarrier.retargetedPhase, {
            reason: "optimization-checkpoint",
        })
        stageOperation(state, {
            tool: "prune",
            callIDs: ["call-relief"],
            plannedDelta: 3_000,
            origins: new Map(),
        })
        const failed = (): any[] => [...turn0(), ...turnA(), ...turnB([resetPart(null)])]

        // Direct retarget/discard policy; Native command/capture is independently
        // exercised by the normal three-mode scene above and the Native CLI case.
        checkResetFirstPresentation(state, config, logger, failed())
        const text = await prepare(state, config, failed(), logger, { purpose: "prompt" })

        const ended = logged(logger, "Reset elevation ended - protocol not presented")
        assert.equal(ended.length, 1)
        assert.equal(ended[0].data.cause, "call-not-completed")
        assert.equal(ended[0].data.phase, "restored")
        assert.equal(ended[0].data.discardedOps, 1)
        assert.equal(state.resetActive, false)
        assert.equal(state.allPromoted, false)
        assert.equal(state.stagedOps.length, 0)
        assert.equal(
            state.contextAwareness.managementPhaseActive,
            true,
            "the agent's phase stays open",
        )
        assert.equal(state.phaseReason, "optimization-checkpoint", "with its own reason")
        assert.equal(state.initManagementUsedThisEpoch, true, "the entry it spent is this phase")
        assert.ok(state.initControlRecord, "the init-management record stands: its call survives")
        assert.equal(occurrences(text, NOT_PRESENTED_DIRECTIVE), 1)
        assert.ok(!text.includes(NO_MANAGEMENT_CLOSE), "nothing closed it")
        assert.ok(!text.includes(AVAILABLE), "no availability notice beside the disclosure")
        assert.equal(state.resetNoticeShown, false, "its latch stays unset")

        // The next preparation is the notice's ordinary trigger: the phase is open, reset eligible.
        const next = [...failed(), step("a-003", B + 23, [textPart("a-003", "work")])]
        const later = await prepare(state, config, next, logger, { purpose: "prompt" })
        assert.equal(occurrences(later, AVAILABLE), 1, "it appears at its ordinary later trigger")
        assert.equal(state.resetNoticeShown, true)
        assert.ok(!later.includes(NOT_PRESENTED), "the disclosure belonged to one preparation")
    })
})

describe("CP-038 QF-4's reset row — cleanup that removes reset's initiating call ends the elevation", () => {
    const GONE_LOG = "Reset elevation ended - its initiating call was removed by cleanup"

    it("UNDO PAST THE RESET CALL after first presentation: §8.6's string; the phase reset opened closes as it would without reset", async () => {
        const config = transformConfig("optimize")
        const logger = captureLogger()
        const { state } = await settledReset(config, logger)
        const resetCountBefore = state.resetCount

        const text = await prepare(state, config, [...turn0(), ...nextPrompt()], logger, {
            purpose: "prompt",
        })

        assert.equal(logged(logger, GONE_LOG).length, 1)
        assert.equal(state.resetActive, false)
        assert.equal(state.allPromoted, false)
        assert.equal(state.resetCarrier, null)
        assert.equal(state.contextAwareness.managementPhaseActive, false)
        assert.equal(state.resetCount, resetCountBefore, "no completion is recorded")
        assert.equal(occurrences(text, INVOKER_GONE_DIRECTIVE), 1, "disclosed once, verbatim")
        assert.ok(!text.includes(NOT_PRESENTED))
        assert.ok(text.includes(NO_MANAGEMENT_CLOSE), "the ordinary no-management close")
        assert.ok(text.indexOf(INVOKER_GONE) < text.indexOf(NO_MANAGEMENT_CLOSE))
        assert.ok(!text.includes(AVAILABLE))
        assert.equal(state.resetNoticeShown, false)
    })

    it("CONTROL: an undo that removes only later messages keeps the call - the reset is unchanged", async () => {
        const config = transformConfig("optimize")
        const logger = captureLogger()
        const { state, full } = await settledReset(config, logger)
        await prepare(state, config, [...full(), ...laterTurn()], logger, { purpose: "prompt" })

        const text = await prepare(state, config, [...full(), ...nextPrompt()], logger, {
            purpose: "prompt",
        })

        assert.equal(
            logged(logger, "Message numbering rebuilt from stored history").length,
            1,
            "precondition: this history IS evidence of deletion",
        )
        assert.equal(logged(logger, GONE_LOG).length, 0)
        assert.equal(state.resetActive, true)
        assert.equal(state.allPromoted, true)
        assert.equal(state.phaseReason, "in-session-reset")
        assert.ok(!text.includes("Reset inactive"))
    })

    it("NARROWED: a history native compaction narrowed is never evidence of deletion - the same undo leaves the reset standing", async () => {
        const config = transformConfig("optimize")
        const logger = captureLogger()
        const state = sessionState()
        // ICM already ran its compaction reset for that compaction; the reset began afterwards.
        state.lastCompaction = B - 99
        const stored = await startReset(state, config, logger)
        const compacted = (): any[] => compactionPair(B - 100)
        await prepare(
            state,
            config,
            [...compacted(), ...turn0(), ...turnB([resetPart(stored)])],
            logger,
            { purpose: "prompt" },
        )
        assert.equal(logged(logger, "Reset protocol presented").length, 1, "precondition")

        const text = await prepare(
            state,
            config,
            [...compacted(), ...turn0(), ...nextPrompt()],
            logger,
            { purpose: "prompt" },
        )

        assert.equal(logged(logger, GONE_LOG).length, 0)
        assert.equal(
            logged(logger, "Reset invoker not found; this history is not evidence of deletion")
                .length,
            1,
        )
        assert.equal(state.resetActive, true)
        assert.equal(state.allPromoted, true)
        assert.ok(!text.includes("Reset inactive"))
    })

    for (const corroborated of [true, false]) {
        it(`TODAY'S HOST (no purpose): a deletion host storage ${corroborated ? "confirms is evidence" : "contradicts is not"}`, async () => {
            const config = transformConfig("optimize")
            const logger = captureLogger()
            const { state, full } = await settledReset(config, logger)
            const afterUndo = (): any[] => [...turn0(), ...nextPrompt()]
            // The same transform view; only what host storage holds differs.
            const client = storingClient(corroborated ? afterUndo : full)

            const text = await prepare(state, config, afterUndo(), logger, {}, client)

            assert.equal(state.resetActive, !corroborated)
            assert.equal(logged(logger, GONE_LOG).length, corroborated ? 1 : 0)
            assert.equal(occurrences(text, INVOKER_GONE_DIRECTIVE), corroborated ? 1 : 0)
        })
    }

    it("the evidence rule: survival by the recorded part; absence counts only on a full history the host or storage confirms", () => {
        const invoker: any = {
            kind: "tool-call",
            messageId: "a-001",
            partId: "prt_call-reset",
            callId: RESET_CALL,
        }
        const withCall = [...turn0(), ...turnB([resetPart("x")])]
        const withoutPart = [...turn0(), ...turnB([textPart("a-001", "the call was cut")])]
        const gone = [...turn0(), ...nextPrompt()]
        const narrowed = [...compactionPair(B - 100), ...gone]
        // R47: the same evidence predicate consumes explicit host facts, never a numbering result.
        const rebuilt = (deleted: string[]) => ({ deletedMessageIds: deleted })
        const skipped = { partialView: true }

        assert.equal(resetInvokerEvidence(invoker, withCall, undefined, undefined), "survives")
        // A later call reusing the ID elsewhere does not unsettle the recorded boundary.
        const reused = [...withCall, step("a-x", B + 50, [resetPart("y")])]
        assert.equal(resetInvokerEvidence(invoker, reused, undefined, undefined), "survives")
        assert.equal(resetInvokerEvidence(invoker, withoutPart, undefined, undefined), "gone")
        assert.equal(resetInvokerEvidence(invoker, gone, undefined, "prompt"), "gone")
        assert.equal(resetInvokerEvidence(invoker, gone, rebuilt(["a-001"]), undefined), "gone")
        assert.equal(
            resetInvokerEvidence(invoker, gone, rebuilt(["u-later"]), undefined),
            "no-evidence",
        )
        assert.equal(resetInvokerEvidence(invoker, gone, skipped, undefined), "no-evidence")
        assert.equal(resetInvokerEvidence(invoker, gone, undefined, "compaction"), "no-evidence")
        assert.equal(resetInvokerEvidence(invoker, narrowed, undefined, "prompt"), "no-evidence")
        assert.equal(
            resetInvokerEvidence(
                invoker,
                [...compactionPair(B - 100), ...withoutPart],
                undefined,
                "prompt",
            ),
            "no-evidence",
        )
        // Audit S1 - storage's verdict on a pending call, read when no purpose was named. Storage
        // is the full stored history, so it decides where it answers; a failed read is no
        // evidence; a call in the view survives whatever storage says.
        assert.equal(
            resetInvokerEvidence(invoker, gone, undefined, undefined, "intact"),
            "no-evidence",
        )
        assert.equal(resetInvokerEvidence(invoker, gone, undefined, undefined, "gone"), "gone")
        assert.equal(resetInvokerEvidence(invoker, narrowed, undefined, undefined, "gone"), "gone")
        assert.equal(
            resetInvokerEvidence(invoker, gone, undefined, undefined, "unavailable"),
            "no-evidence",
        )
        assert.equal(
            resetInvokerEvidence(invoker, withCall, undefined, undefined, "gone"),
            "survives",
        )
    })
})

describe("CP-038 QF-4 — the reset row runs before the init-management row", () => {
    it("UNDO PAST BOTH CALLS: one coherent state - the elevation ends, the init-management phase reset retargeted closes, and its latch is restored", async () => {
        const config = transformConfig("optimize")
        const logger = captureLogger()
        const { state } = await settledReset(config, logger, true)
        assert.equal(state.initManagementUsedThisEpoch, true, "precondition")

        const text = await prepare(state, config, [...turn0(), ...nextPrompt()], logger, {
            purpose: "prompt",
        })

        assert.equal(state.resetActive, false)
        assert.equal(state.allPromoted, false)
        assert.equal(state.contextAwareness.managementPhaseActive, false, "no orphan phase")
        assert.equal(state.phaseReason, null)
        assert.equal(state.initControlRecord, null)
        assert.equal(state.initManagementUsedThisEpoch, false, "the pre-command latch is restored")
        assert.equal(occurrences(text, INVOKER_GONE_DIRECTIVE), 1)
        assert.ok(!text.includes(AVAILABLE))
    })

    it("UNDO PAST THE RESET CALL ONLY: the init-management phase gets its reason back and stays open; its record and spent latch stand", async () => {
        const config = transformConfig("optimize")
        const logger = captureLogger()
        const { state } = await settledReset(config, logger, true)

        const text = await prepare(
            state,
            config,
            [...turn0(), ...turnA(), ...nextPrompt()],
            logger,
            { purpose: "prompt" },
        )

        assert.equal(state.resetActive, false)
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.phaseReason, "optimization-checkpoint")
        assert.ok(state.initControlRecord)
        assert.equal(state.initManagementUsedThisEpoch, true)
        assert.equal(occurrences(text, INVOKER_GONE_DIRECTIVE), 1)
        assert.ok(!text.includes(NO_MANAGEMENT_CLOSE))
        assert.ok(!text.includes(AVAILABLE), "no availability notice beside the disclosure")
        assert.equal(state.resetNoticeShown, false)
    })
})

describe("CP-ctx-065 §6 — a partial view defers the first-presentation check", () => {
    it("a native-compaction request the host names defers the check; the next prompt settles it", async () => {
        const config = transformConfig()
        const logger = captureLogger()
        const state = sessionState()
        const stored = await startReset(state, config, logger)

        // The summarizer's view: the older head of history, without the reset step.
        await prepare(state, config, [...turn0()], logger, { purpose: "compaction" })

        assert.equal(
            logged(logger, "Reset first-presentation check deferred - partial history view").length,
            1,
        )
        assert.equal(state.resetActive, true)
        assert.equal(state.resetCarrier.presentationPending, true)

        await prepare(state, config, [...turn0(), ...turnB([resetPart(stored)])], logger, {
            purpose: "prompt",
        })
        assert.equal(logged(logger, "Reset protocol presented").length, 1)
        assert.equal(state.resetActive, true)
    })

    for (const stillStored of [true, false]) {
        it(`OLD HOST (no purpose): a head view whose missing messages storage ${stillStored ? "still holds is partial - deferred" : "no longer holds is not - the call is gone, so the QF-4 row ends it"}`, async () => {
            const config = transformConfig()
            const logger = captureLogger()
            const state = sessionState()
            const turnX = (): any[] => [
                userMessage("u-x", B + 5),
                step("a-x", B + 6, [textPart("a-x", "earlier")]),
            ]
            await prepare(state, config, [...turn0(), ...turnX()], logger, { purpose: "prompt" })
            const stored = await startReset(state, config, logger)
            const storage = stillStored
                ? (): any[] => [...turn0(), ...turnX(), ...turnB([resetPart(stored)])]
                : (): any[] => [...turn0()]

            const text = await prepare(
                state,
                config,
                [...turn0()],
                logger,
                {},
                storingClient(storage),
            )

            assert.equal(state.resetActive, stillStored)
            assert.equal(
                logged(logger, "Reset first-presentation check deferred - partial history view")
                    .length,
                stillStored ? 1 : 0,
            )
            // Storage holds no reset call: the QF-4 row and the check judge one verdict, and the
            // row, which runs first, ends the episode with its own disclosure.
            assert.equal(occurrences(text, INVOKER_GONE_DIRECTIVE), stillStored ? 0 : 1)
            assert.equal(occurrences(text, NOT_PRESENTED_DIRECTIVE), 0)
        })
    }
})

/** A storing client that counts its reads; `stored` null makes every read fail. */
function countingClient(stored: (() => any[]) | null): { client: any; reads: () => number } {
    let reads = 0
    const client = {
        session: {
            prompt: async () => {},
            messages: async () => {
                reads++
                if (!stored) throw new Error("storage unavailable")
                return { data: stored() }
            },
        },
    }
    return { client, reads: () => reads }
}

describe("audit S1 - a legacy head view that drops no numbered message", () => {
    const DEFERRED_OUTSIDE = "Reset first-presentation check deferred - call outside this view"
    const NOT_EVIDENCE = "Reset invoker not found; this history is not evidence of deletion"
    const GONE_LOG = "Reset elevation ended - its initiating call was removed by cleanup"

    /**
     * The audit's fixture: the head is numbered, then the reset runs and its result is stored in
     * a new message; the next transform is passed only the numbered head, `{}` input, as the
     * legacy native compactor passes `selected.head`. Every numbered message survives, so the
     * numbering reconcile reads nothing.
     */
    async function headOnly(storage: ((stored: string) => any[]) | null, input: any = {}) {
        const config = transformConfig()
        const logger = captureLogger()
        const state = sessionState()
        await prepare(state, config, [...turn0()], logger, { purpose: "prompt" })
        const stored = await startReset(state, config, logger)
        const counting = countingClient(storage ? () => storage(stored) : null)
        const text = await prepare(state, config, [...turn0()], logger, input, counting.client)
        return { config, logger, state, stored, counting, text }
    }
    const fullHistory = (stored: string): any[] => [...turn0(), ...turnB([resetPart(stored)])]

    it("STORED INTACT: the call lies outside this view - the check waits, nothing ends, and the next full view settles it", async () => {
        const { config, logger, state, stored, counting, text } = await headOnly(fullHistory)

        assert.equal(counting.reads(), 1, "one read, for the one pending call")
        assert.equal(logged(logger, "Message numbering rebuilt from stored history").length, 0)
        assert.equal(state.resetActive, true)
        assert.equal(state.allPromoted, true)
        assert.equal(state.resetCarrier.presentationPending, true)
        assert.equal(state.resetEndThisPreparation, null)
        assert.equal(logged(logger, DEFERRED_OUTSIDE).length, 1)
        // The two predicates agree on this view: the QF-4 row read the same verdict and declined.
        assert.equal(logged(logger, NOT_EVIDENCE).at(-1)?.data?.stored, "intact")
        assert.ok(!text.includes("Reset inactive"))

        await prepare(state, config, fullHistory(stored), logger, {}, counting.client)
        assert.equal(logged(logger, "Reset protocol presented").length, 1)
        assert.equal(counting.reads(), 1, "the call in view needs no read")
        assert.equal(state.resetActive, true)
    })

    it("STORED GONE: storage no longer holds the call - the elevation ends", async () => {
        const { logger, state, counting, text } = await headOnly(() => [...turn0()])

        assert.equal(counting.reads(), 1)
        assert.equal(state.resetActive, false)
        assert.equal(state.allPromoted, false)
        assert.equal(state.resetCarrier, null)
        assert.equal(logged(logger, GONE_LOG).length, 1)
        assert.equal(logged(logger, DEFERRED_OUTSIDE).length, 0)
        assert.equal(occurrences(text, INVOKER_GONE_DIRECTIVE), 1)
        assert.equal(occurrences(text, NOT_PRESENTED_DIRECTIVE), 0)
        assert.ok(!text.includes(AVAILABLE))
    })

    it("CONTROL: a failed storage read is no evidence - the check waits rather than ending a healthy reset", async () => {
        const { logger, state, counting, text } = await headOnly(null)

        assert.equal(counting.reads(), 1)
        assert.equal(state.resetActive, true)
        assert.equal(state.resetCarrier.presentationPending, true)
        assert.equal(logged(logger, DEFERRED_OUTSIDE).at(-1)?.data?.stored, "unavailable")
        assert.ok(!text.includes("Reset inactive"))
    })

    it("NAMED COMPACTION: the same head with the purpose named waits as before, without a read", async () => {
        const { logger, state, counting } = await headOnly(fullHistory, { purpose: "compaction" })

        assert.equal(counting.reads(), 0)
        assert.equal(state.resetActive, true)
        assert.equal(state.resetCarrier.presentationPending, true)
        assert.equal(
            logged(logger, "Reset first-presentation check deferred - partial history view").length,
            1,
        )
    })

    it("NAMED PROMPT: the complete view settles, without a read", async () => {
        const config = transformConfig()
        const logger = captureLogger()
        const state = sessionState()
        await prepare(state, config, [...turn0()], logger, { purpose: "prompt" })
        const stored = await startReset(state, config, logger)
        const counting = countingClient(() => fullHistory(stored))

        await prepare(
            state,
            config,
            fullHistory(stored),
            logger,
            { purpose: "prompt" },
            counting.client,
        )

        assert.equal(counting.reads(), 0)
        assert.equal(logged(logger, "Reset protocol presented").length, 1)
        assert.equal(state.resetActive, true)
        assert.equal(state.resetCarrier.presentationPending, false)
    })
})

describe("CP-ctx-065 §6 — restart", () => {
    it("ends the reset phase; a fresh eligible reset starts a new episode with a new method-bearing result", async () => {
        const config = transformConfig()
        const logger = captureLogger()
        const live = sessionState()
        const first = await startReset(live, config, logger, "call-reset-1")
        const messages = view([resetPart(first, "call-reset-1")])
        assert.equal(await saveSessionState(live, logger, messages), true)

        const restored: any = createTestSessionState()
        restored.sessionId = SES
        restored.agentName = "test-agent"
        assert.ok(await restoreFromPersistence(restored, SES, logger, messages))
        assert.equal(
            restored.contextAwareness.managementPhaseActive,
            false,
            "phases are not restored",
        )
        assert.equal(restored.resetActive, false)
        assert.equal(restored.allPromoted, false)
        assert.equal(restored.resetCarrier, null)

        // The old call's result is ordinary tool history; a late hook for it gets nothing new.
        const late = { title: "icm-cmd reset", output: "late\n", metadata: {} }
        await createResetCarrierHandler(new Map([[SES, restored]]), logger)(
            { tool: "bash", sessionID: SES, callID: "call-reset-1" },
            late,
        )
        assert.equal(late.output, "late\n")

        restored.modelContextLimit = 1_000_000
        restored.modelInputLimit = 1_000_000
        restored.contextAwareness.usableCapacity = 1_000_000
        const second = await startReset(restored, config, logger, "call-reset-2")
        assert.equal(restored.resetActive, true)
        assert.equal(restored.resetCarrier.invoker.callId, "call-reset-2")
        assert.equal(occurrences(second, HEADING), 1, "a new method-bearing result")
    })
})

// --- §12.1 coverage-map rows Z3 and Z4: ICM level, with a fake H2 notice writer -------------

/** A fake H2 writer under `"refuse"`: it accepts and records every stored notice. */
function noticeWriter(): { input: any; writes: any[] } {
    const writes: any[] = []
    return {
        writes,
        input: {
            notices: {
                requestOnly: "refuse",
                store: async (notice: any) => {
                    writes.push(notice)
                    return "stored"
                },
            },
        },
    }
}

// CP §8.11's stored variant - wording a request-only directive never carries.
const STORED_LICENSED_CLOSE = "When ICM wrote this, management tools were licensed;"
const STORED_AS_OF = "All of this is as of that request;"
const STORED_QUEUE_APPLIED = "was applied first, leaving nothing staged."
const ENDED_LOG = "Reset elevation ended - protocol not presented"
const DROPPED_LOG = "Reset first-presentation check dropped - its episode already ended"

/**
 * The overflow directive's own block within a composed notice. An ordinary capacity entry
 * directive in the same notice also says "Management tools are licensed;", so the wording
 * checks read this block alone.
 */
function overflowBlock(text: string): string {
    const start = text.indexOf(OVERFLOW_HEAD)
    if (start < 0) return ""
    const end = text.indexOf("</system-reminder>", start)
    return text.slice(start, end < 0 ? undefined : end)
}

describe("§12.1 Z3 - the reset result withheld by overflow, under stored delivery", () => {
    for (const [label, managementPhase, holder] of [
        [
            "capacity holds the phase, after overflow applied the queue",
            undefined,
            "capacity-threshold",
        ],
        ["overflow holds the phase, capacity phases off", 0, "overflow"],
    ] as const) {
        it(`ONE STORED NOTICE carries the disclosure and §8.11's stored overflow directive; no request-only tail; applied edits, the count and the held phase stay (${label})`, async () => {
            const config = transformConfig("cyclic", managementPhase)
            const logger = captureLogger()
            const state = sessionState()
            const stored = await startReset(state, config, logger)
            const appliesQueue = holder === "capacity-threshold"
            // Over the 998,000 trigger. With the queue, the applied relief prune still leaves the
            // projection over it and the count above reset's completion target; either way the
            // reset call's result is the only withholdable text tool output.
            const messages = appliesQueue
                ? view([reliefPart(10_000), resetPart(stored)], {
                      total: 960_000,
                      reasoning: 100_000,
                  })
                : view([resetPart(stored)], { total: 850_000, reasoning: 148_500 })
            if (appliesQueue) await stageReliefPrune(state, config, logger, messages)
            const resetCountBefore = state.resetCount
            const cycleBefore = state.contextAwareness.managementCycleCount
            const messageCount = messages.length
            const writer = noticeWriter()

            await prepare(state, config, messages, logger, writer.input)

            // The input this row names: overflow actually withheld the reset result, here.
            assert.ok(state.overflowWithheldCallIds.has(RESET_CALL), "precondition: withheld")
            const ended = logged(logger, ENDED_LOG)
            assert.equal(ended.length, 1)
            assert.equal(ended[0].data.cause, "method-absent")

            // ONE composed stored notice carries both, the disclosure first.
            assert.equal(writer.writes.length, 1, "one store for this preparation")
            const notice = writer.writes[0]
            assert.equal(notice.producer, "icm")
            assert.equal(notice.kind, "event")
            assert.equal(occurrences(notice.text, NOT_PRESENTED_DIRECTIVE), 1)
            assert.equal(occurrences(notice.text, OVERFLOW_HEAD), 1)
            assert.ok(notice.text.indexOf(NOT_PRESENTED) < notice.text.indexOf(OVERFLOW_HEAD))
            const directive = overflowBlock(notice.text)
            assert.ok(
                directive.includes(`bash (call ${RESET_CALL})`),
                "it lists the withheld result",
            )
            assert.ok(directive.includes(STORED_AS_OF), "§8.11's as-of sentence")
            assert.ok(directive.includes(STORED_LICENSED_CLOSE), "§8.11's stored closing line")
            assert.ok(!directive.includes(LICENSED_CLOSE), "not the request-only closing line")
            assert.ok(!directive.includes(RESET_COMPLETED_CLOSE))
            assert.ok(!notice.text.includes(AVAILABLE), "no availability notice beside it")
            assert.ok(!notice.text.includes(NO_MANAGEMENT_CLOSE), "nothing closed the phase")
            assert.ok(notice.text.includes("ICM · MANAGEMENT PHASE · cycle"), "the phase line")
            assert.ok(!notice.text.includes("· reset"), "decided as without reset")
            assert.equal(notice.text.includes("· overflow"), holder === "overflow")

            // No request-only tail: nothing was appended to, or written into, the request.
            assert.equal(messages.length, messageCount)
            const requestText = injectedText(messages)
            assert.ok(!requestText.includes("Reset inactive"))
            assert.ok(!requestText.includes(OVERFLOW_HEAD))

            // Applied edits and the count stay; the phase stays held by capacity or overflow.
            assert.equal(state.resetCount, resetCountBefore, "no completion is recorded")
            assert.equal(state.contextAwareness.managementCycleCount, cycleBefore)
            if (appliesQueue) {
                assert.equal(state.overflowQueueAppliedThisStep?.opCount, 1, "precondition")
                assert.equal(state.overflowQueueAppliedThisStep?.completedReset, false)
                assert.ok(directive.includes(STORED_QUEUE_APPLIED), "§8.11's queue line")
                assert.equal(
                    state.outputAuthority.outputs.revisions["call-relief"].revisions.at(-1)
                        .representation.kind,
                    "prune",
                    "the applied prune stays",
                )
            }
            assert.equal(state.resetActive, false)
            assert.equal(state.allPromoted, false)
            assert.equal(state.overflowEventThisStep, true)
            assert.ok(state.lastOverflowProjection, "the projection is kept")
            assert.equal(state.contextAwareness.managementPhaseActive, true)
            assert.equal(state.phaseReason, holder)
        })
    }
})

describe("§12.1 Z4 - a cancelled episode's pending first-presentation check", () => {
    /**
     * Compact under stored delivery, resolved by a real preparation, then an admitted reset whose
     * call failed before the hook: its first presentation is still pending, and a check that ran
     * on this view would end the elevation and disclose.
     */
    async function pendingCompactReset(logger: any): Promise<{ config: any; state: any }> {
        const config = transformConfig("compact")
        const state = sessionState()
        await prepare(state, config, view([]), logger, modeInput("compact"))
        assert.equal(state.resolvedMode, "compact", "precondition: compact is the effective mode")
        await startReset(state, config, logger)
        assert.equal(state.resetCarrier.presentationPending, true, "precondition: check pending")
        return { config, state }
    }

    it("CANCELLED BY THE COMPACT EMPTY EXECUTE: the next real preparation drops the check - no false disclosure, no accounting change, no failure log", async () => {
        const logger = captureLogger()
        const { config, state } = await pendingCompactReset(logger)
        // The real cancellation: execute-management with an empty queue below compact capacity
        // closes the reset phase as an unapplied cancellation, between preparations.
        const executed = await (
            createExecuteTool({
                client: fakeClient(),
                config,
                logger,
                getState: () => state,
                workingDirectory: "",
            } as any) as any
        ).execute({}, { sessionID: SES, messageID: "a-001", callID: "call-exec" })
        assert.equal(executed, "Queue is empty — management phase closed.")
        assert.equal(state.resetActive, false, "precondition: the episode was cancelled")
        assert.equal(state.resetCarrier?.presentationPending, true, "precondition: still pending")
        const resetCountBefore = state.resetCount
        const cycleBefore = state.contextAwareness.managementCycleCount
        const evidenceBefore = state.capacityManagementOccurred
        const accountingBefore = logged(logger, "Context usage updated").length
        const mark = logger.entries.length

        const text = await prepare(
            state,
            config,
            view([resetPart(null)]),
            logger,
            modeInput("compact"),
        )

        assert.equal(logged(logger, DROPPED_LOG).length, 1, "the check is dropped")
        assert.equal(logged(logger, ENDED_LOG).length, 0, "no failure log")
        assert.equal(state.resetCarrier, null)
        assert.ok(!text.includes("Reset inactive"), "no false disclosure")
        assert.equal(state.resetCount, resetCountBefore)
        assert.equal(state.contextAwareness.managementCycleCount, cycleBefore)
        assert.equal(state.capacityManagementOccurred, evidenceBefore)
        assert.equal(
            logged(logger, "Context usage updated").length,
            accountingBefore + 1,
            "one ordinary accounting pass",
        )
        assert.deepEqual(
            logger.entries.slice(mark).filter((e: any) => e.level === "error"),
            [],
        )
        assert.equal(state.contextAwareness.managementPhaseActive, false)
    })

    it("CONTROL: the same preparation with the episode still active runs the check - it ends the elevation and discloses", async () => {
        const logger = captureLogger()
        const { config, state } = await pendingCompactReset(logger)

        const text = await prepare(
            state,
            config,
            view([resetPart(null)]),
            logger,
            modeInput("compact"),
        )

        assert.equal(logged(logger, DROPPED_LOG).length, 0)
        const ended = logged(logger, ENDED_LOG)
        assert.equal(ended.length, 1, "the check ran")
        assert.equal(ended[0].data.cause, "call-not-completed")
        assert.equal(state.resetActive, false)
        assert.equal(occurrences(text, NOT_PRESENTED_DIRECTIVE), 1)
    })
})
