/**
 * CP-ctx-066 P6(a) — T1 and T7: what `icm-cmd enumerate` says about an output inside the step hold,
 * read after the REAL transform rather than from a spine a test assembled for itself.
 *
 * THE DEFECT T1 PINS. The transform takes its one step chronology from `output.messages` before
 * management is applied, and `applyManagement` then replaces the array's contents with copies in
 * which every tool part is a new object. The spine looked each part up in that chronology BY
 * OBJECT, so every lookup missed: no occurrence carried a step, `toolAuthority`'s step arm never
 * fired, and a held output — never cached, because the hold keeps it out of the tool cache — fell
 * through to the evicted-address row. The spine's own unit test passed because it built the
 * chronology and the spine from the same array. So these cases drive the real handler through the
 * seam `cp047-transform-join.test.ts` uses, and read enumerate's rows.
 *
 * THE POPULATION T7 PINS. Once the step arm fires it meets a second population: an output cached
 * while still inside the hold — admitted during an in-session reset, which bypasses the hold, or
 * before an undo rewound the step count, which every transform recomputes from the transcript. The
 * cache does not re-age an entry once admitted, so the body tools accept such an output as they
 * accept any cached one, while compress still holds its message. Its row reports only that
 * compress hold (CP-ctx-066 §4.2 item 4, EP-14).
 */
import { describe, it, after } from "node:test"
import assert from "node:assert/strict"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createChatMessageTransformHandler } from "../lib/hooks.js"
import { cancelUnappliedReset } from "../lib/state/phase-lifecycle.js"
import { __setPhysicalWriteForTests } from "../lib/state/persistence.js"
import { handleEnumerate } from "../lib/commands/enumerate.js"
import { createPruneTool } from "../lib/tools/prune.js"
import { createDistillTool } from "../lib/tools/distill.js"
import { createCompressTool } from "../lib/tools/compress.js"
import { createTestSessionState } from "./ordinary-epoch-fixture.js"

const TEST_XDG = join(tmpdir(), `icm-cp066-step-hold-${process.pid}-${Date.now()}`)
process.env.XDG_DATA_HOME = TEST_XDG
after(async () => {
    await rm(TEST_XDG, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})
__setPhysicalWriteForTests(async () => {})
after(() => __setPhysicalWriteForTests(null))

const SES = "ses_cp066_step_hold"
const PROVIDER = "provider-a"
const MODEL = "model-a"

function captureLogger(): any {
    const entries: any[] = []
    const logger: any = {
        entries,
        debug(message: string, details?: any) {
            entries.push({ level: "debug", message, details })
        },
        info(message: string, details?: any) {
            entries.push({ level: "info", message, details })
        },
        warn(message: string, details?: any) {
            entries.push({ level: "warn", message, details })
        },
        error(message: string, details?: any) {
            entries.push({ level: "error", message, details })
        },
        async saveContext() {},
    }
    logger.forSession = () => logger
    return logger
}

/** The transform only reads `client.config.providers`; the body tools and compress read session storage. */
function clientFor(raw: () => any[]): any {
    return {
        config: {
            providers: async () => ({
                data: {
                    providers: [
                        {
                            id: PROVIDER,
                            models: { [MODEL]: { limit: { context: 1_000_000, output: 32_000 } } },
                        },
                    ],
                },
                request: {},
                response: {},
            }),
        },
        session: { messages: async () => ({ data: raw() }), prompt: async () => {} },
        tui: { showToast: async () => {} },
    }
}

/** `cp047-transform-join.test.ts`'s configuration: step protection 4, and `read` is unprotected. */
function config(): any {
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
            stepProtection: 4,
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
                reRunSafeTools: ["read", "grep", "glob", "list"],
                excludedTools: [],
            },
        },
        tools: {
            settings: { protectedTools: ["task", "write", "edit", "question"] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: ["task"] },
            prune: { permission: "allow" },
        },
        protectedFilePatterns: [],
        protectedUserMessages: true,
        commands: { enabled: true, protectedTools: [] },
        stepProtection: { enabled: false, steps: 4 },
        hostPermissions: { agentToolPermissions: new Map() },
    }
}

/** Enter a management phase the way `icm-cmd init-management` leaves one: agent-initiated. */
function enterManagement(s: any): void {
    s.contextAwareness.managementPhaseActive = true
    s.contextAwareness.managementPhaseShown = true
    s.phaseReason = "agent-initiated"
}

/**
 * The suite's steady-state session (`ordinary-epoch-fixture.ts`): an established ordinary counter
 * epoch and a current request that matches it, so the body tools can stage. The transform here
 * runs no accounting — the catalog below is `cp047-transform-join.test.ts`'s, which hydration
 * declines — so that epoch stands, and no turn-end rule closes the phase under the rows.
 */
function managementState(): any {
    const s: any = createTestSessionState()
    s.sessionId = SES
    s.agentName = "test-agent"
    s.modelId = "enrollment-model"
    s.enrolledContextAwareness = Object.freeze({
        configuredMode: "optimize",
        modeSource: "global",
        thresholds: Object.freeze({ advisory: 0, managementPhase: 90, critical: 94 }),
        accumulationInterval: Object.freeze({ cyclic: 0, optimize: 175_000 }),
    })
    s.contextAwareness.activated = true
    s.resolvedMode = "optimize"
    enterManagement(s)
    return s
}

const user = (id: string, created: number, text: string): any => ({
    info: {
        id,
        sessionID: SES,
        role: "user",
        time: { created },
        agent: "test-agent",
        model: { providerID: PROVIDER, modelID: MODEL },
    },
    parts: [{ type: "text", text, id: `${id}_t`, messageID: id, sessionID: SES }],
})

/** One LLM step: a `step-start`, its content, a `step-finish`. `reading` carries the usage. */
const assistant = (id: string, created: number, content: any[], reading = false): any => ({
    info: {
        id,
        sessionID: SES,
        role: "assistant",
        providerID: PROVIDER,
        modelID: MODEL,
        time: reading ? { created, completed: created } : { created },
        ...(reading
            ? {
                  finish: "stop",
                  tokens: {
                      input: 40_000,
                      output: 500,
                      reasoning: 0,
                      cache: { read: 0, write: 12_000 },
                  },
              }
            : {}),
    },
    parts: [
        { type: "step-start", id: `${id}_ss`, messageID: id, sessionID: SES },
        ...content,
        { type: "step-finish", id: `${id}_sf`, messageID: id, sessionID: SES },
    ],
})

const prose = (messageId: string): any => ({
    type: "text",
    text: "working through the task ".repeat(8),
    id: `${messageId}_x`,
    messageID: messageId,
    sessionID: SES,
})

const read = (messageId: string, callID: string, file: string): any => ({
    type: "tool",
    id: `${messageId}_${callID}`,
    callID,
    tool: "read",
    messageID: messageId,
    sessionID: SES,
    state: {
        status: "completed",
        input: { filePath: file },
        output: `CONTENT OF ${file} `.repeat(60),
    },
})

const edit = (messageId: string, callID: string, file: string): any => ({
    type: "tool",
    id: `${messageId}_${callID}`,
    callID,
    tool: "edit",
    messageID: messageId,
    sessionID: SES,
    state: {
        status: "completed",
        input: {
            filePath: file,
            oldString: "the old text ".repeat(20),
            newString: "the new text ".repeat(20),
        },
        output: "Edit applied successfully.",
    },
})

/** A fresh host array per call: the transform appends carriers to, and rewrites, the array it gets. */
async function transform(state: any, messages: any[]): Promise<void> {
    const handler = createChatMessageTransformHandler(
        clientFor(() => messages),
        new Map([[SES, state]]),
        captureLogger(),
        config(),
    )
    await handler({}, { messages })
}

/**
 * Guard every row assertion against an empty or stale browse: the step must have been a
 * MANAGEMENT render that published an available spine for THIS transform, holding the outputs the
 * rows are about. Without it a browse over nothing would satisfy every negative below.
 */
function assertManagementRender(state: any, callIds: string[]): void {
    assert.equal(
        state.contextAwareness.managementPhaseActive,
        true,
        "FIXTURE GUARD: still in a management phase",
    )
    const spine = state.observationSpine
    assert.equal(
        spine?.kind,
        "available",
        "FIXTURE GUARD: this transform published an available spine",
    )
    assert.equal(
        spine.transformGeneration,
        state.transformGeneration,
        "FIXTURE GUARD: the spine is this transform's, not an earlier one's",
    )
    const tools = new Set(
        spine.occurrences.filter((o: any) => o.kind === "tool").map((o: any) => o.callId),
    )
    for (const callId of callIds) {
        assert.ok(tools.has(callId), `FIXTURE GUARD: the spine holds an occurrence for ${callId}`)
    }
}

function enumerate(state: any, args: string[]): string {
    const result = handleEnumerate({ state, config: config(), logger: captureLogger(), args })
    assert.equal(result.success, true, `enumerate refused: ${result.message}`)
    assert.ok(!result.message.startsWith("enumerate unavailable"), result.message)
    return result.message
}

function rowStartingWith(page: string, prefix: string): string {
    const rows = page.split("\n").filter((line) => line.startsWith(prefix))
    assert.equal(rows.length, 1, `exactly one row starts with "${prefix}" in:\n${page}`)
    return rows[0]
}

const refOf = (state: any, messageId: string): string => {
    const ref = state.messageRefs.byRawId.get(messageId)
    assert.ok(ref, `FIXTURE GUARD: ${messageId} was given a message ref`)
    return ref
}

// ============================================================================================
// T1 — the step hold through the real transform.
// ============================================================================================

const EVICTED = "call_evictd000001"
const CACHED = "call_cachdd000002"
const HELD = "call_heldnw000003"

/**
 * Six steps. The two older `read` outputs sit at steps 1 and 2, four or more steps old, so the
 * transform caches them; the newest sits at step 6, the current step, inside the four-step hold.
 */
function t1Conversation(): any[] {
    return [
        user("u1", 1, "OPENING ".repeat(30)),
        assistant("a1", 2, [read("a1", EVICTED, "evicted.txt")], true),
        assistant("a2", 3, [read("a2", CACHED, "cached.txt")]),
        assistant("a3", 4, [prose("a3")]),
        assistant("a4", 5, [prose("a4")]),
        assistant("a5", 6, [prose("a5")]),
        user("u2", 7, "CONTINUE ".repeat(30)),
        assistant("a6", 8, [read("a6", HELD, "held.txt")]),
    ]
}

let t1: Promise<{ state: any; tools: string; messages: string }> | undefined
function renderT1(): Promise<{ state: any; tools: string; messages: string }> {
    t1 ??= (async () => {
        const state = managementState()
        await transform(state, t1Conversation())
        assertManagementRender(state, [EVICTED, CACHED, HELD])
        assert.equal(state.currentStep, 6, "PREMISE: six steps, counted by the transform")
        assert.equal(
            state.toolParameters.has(HELD),
            false,
            "PREMISE: the held output was never cached",
        )
        assert.equal(
            state.toolParameters.get(CACHED)?.step,
            2,
            "PREMISE: the older output was cached at its step",
        )
        assert.equal(state.toolParameters.get(EVICTED)?.step, 1, "PREMISE: so was the oldest")
        // FIFO eviction's own effect: the entry, and with it the tool name, is gone.
        state.toolParameters.delete(EVICTED)
        return { state, tools: enumerate(state, ["tools"]), messages: enumerate(state, []) }
    })()
    return t1
}

describe("CP-ctx-066 T1 — enumerate reports a step-held output as step-held", () => {
    it("the held output's row reads `protected: all (step)`, not `no ref (address evicted)`", async () => {
        const { state, tools } = await renderT1()
        const row = rowStartingWith(tools, `${refOf(state, "a6")}-`)
        assert.ok(row.includes("protected: all (step)"), `held row: ${row}`)
        assert.ok(!row.includes("no ref (address evicted)"), `held row: ${row}`)
    })

    it("its message's row reads `protected: compress`", async () => {
        const { state, messages } = await renderT1()
        const row = rowStartingWith(messages, `${refOf(state, "a6")}  `)
        assert.ok(row.includes("protected: compress"), `held message row: ${row}`)
        // CONTROL: the older output's message holds nothing, so the field is not constant.
        const control = rowStartingWith(messages, `${refOf(state, "a2")}  `)
        assert.ok(!control.includes("protected:"), `unheld message row: ${control}`)
    })

    it("an older cached output keeps its tool label and claims no hold", async () => {
        const { state, tools } = await renderT1()
        const row = rowStartingWith(tools, `${refOf(state, "a2")}-`)
        assert.ok(row.includes("read (cached.txt)"), `cached row: ${row}`)
        assert.ok(!row.includes("protected:"), `cached row: ${row}`)
        assert.ok(!row.includes("no ref"), `cached row: ${row}`)
    })

    it("NEGATIVE CONTROL: an older output whose cache entry was evicted still reads `no ref (address evicted)`", async () => {
        const { state, tools } = await renderT1()
        const row = rowStartingWith(tools, `${refOf(state, "a1")}-`)
        assert.ok(row.includes("no ref (address evicted)"), `evicted row: ${row}`)
        assert.ok(!row.includes("(step)"), `evicted row: ${row}`)
    })

    it("a held `edit` output reads `protected: prune/compress (step)`: extract-distill does not apply to its form", async () => {
        // CP §8 T1's parenthetical: the step arm claims every operation that APPLIES to the form,
        // and an edit output has no distillable body.
        const HELD_EDIT = "call_heldedit00007"
        const state = managementState()
        const messages = t1Conversation()
        messages[messages.length - 1] = assistant("a6", 8, [edit("a6", HELD_EDIT, "held.txt")])
        await transform(state, messages)
        assertManagementRender(state, [HELD_EDIT])
        assert.equal(
            state.toolParameters.has(HELD_EDIT),
            false,
            "PREMISE: the held output was never cached",
        )
        const row = rowStartingWith(enumerate(state, ["tools"]), `${refOf(state, "a6")}-`)
        assert.ok(row.includes("protected: prune/compress (step)"), `held edit row: ${row}`)
    })
})

// ============================================================================================
// T7 — an output cached while still inside the hold.
// ============================================================================================

const SURVIVOR = "call_survvr000004"
const FRESH = "call_freshh000005"

/** The survivor is the newest output, at step 3, when the reset's transform caches it. */
function t7DuringReset(): any[] {
    return [
        user("u1", 1, "OPENING ".repeat(30)),
        assistant("a1", 2, [prose("a1")], true),
        assistant("a2", 3, [prose("a2")]),
        user("u2", 4, "CONTINUE ".repeat(30)),
        assistant("a3", 5, [read("a3", SURVIVOR, "survivor.txt")]),
    ]
}

/** One step later: the survivor is one step old, and a fresh output arrives at the current step. */
function t7AfterReset(): any[] {
    return [...t7DuringReset(), assistant("a4", 6, [read("a4", FRESH, "fresh.txt")])]
}

/**
 * Enter a reset, let the transform cache the newest output under the reset's bypass, end the reset
 * as `cancelUnappliedReset` does, then open another management phase and render it within four
 * steps. `resetActive` is set directly, as `cp058-l9r-anchor-message-admission.test.ts` does:
 * `icm-cmd reset`'s eligibility predicate is not what these cases are about.
 */
async function renderT7(): Promise<{ state: any; raw: () => any[] }> {
    const state = managementState()
    state.resetActive = true
    await transform(state, t7DuringReset())
    assert.equal(
        state.toolParameters.has(SURVIVOR),
        true,
        "PREMISE: the reset bypass cached the newest output",
    )

    cancelUnappliedReset(state)
    assert.equal(state.resetActive, false, "PREMISE: the reset ended")
    assert.equal(
        state.contextAwareness.managementPhaseActive,
        false,
        "PREMISE: and its phase closed",
    )
    enterManagement(state)
    await transform(state, t7AfterReset())

    assertManagementRender(state, [SURVIVOR, FRESH])
    assert.equal(state.currentStep, 4, "PREMISE: four steps")
    assert.equal(
        state.toolParameters.has(SURVIVOR),
        true,
        "PREMISE: the cache does not re-age an admitted entry",
    )
    assert.equal(
        state.toolParameters.has(FRESH),
        false,
        "PREMISE: the fresh output was never cached",
    )
    return { state, raw: t7AfterReset }
}

function toolContext(state: any, raw: () => any[]): any {
    return {
        client: clientFor(raw),
        config: config(),
        logger: captureLogger(),
        workingDirectory: "",
        getState: () => state,
    }
}

const invocation = (callID: string): any => ({
    sessionID: SES,
    messageID: "",
    callID,
    agent: "test-agent",
    directory: "",
    worktree: "",
    abort: new AbortController().signal,
    metadata() {},
    ask: async () => {},
})

/** The ref the phase's address map admitted for a call ID — the one the body tools resolve. */
function admittedRef(state: any, callID: string): string {
    const ref = [...state.manageableIdMap].find(([, mapped]) => mapped === callID)?.[0]
    assert.ok(ref, `PREMISE: the management phase admitted ${callID} to its address map`)
    return ref
}

describe("CP-ctx-066 T7 — an output cached inside the hold (a reset survivor)", () => {
    it("enumerate reports only its compress hold: `protected: compress (step)`", async () => {
        const { state } = await renderT7()
        const row = rowStartingWith(enumerate(state, ["tools"]), `${refOf(state, "a3")}-`)
        assert.ok(row.includes("protected: compress (step)"), `survivor row: ${row}`)
    })

    it("NEGATIVE CONTROL: a held output that was never cached still reads `protected: all (step)`", async () => {
        const { state } = await renderT7()
        const row = rowStartingWith(enumerate(state, ["tools"]), `${refOf(state, "a4")}-`)
        assert.ok(row.includes("protected: all (step)"), `fresh row: ${row}`)
    })

    it("prune stages it through the real tool", async () => {
        const { state, raw } = await renderT7()
        await createPruneTool(toolContext(state, raw)).execute(
            { ids: [admittedRef(state, SURVIVOR)] },
            invocation("call_prune_invocation"),
        )
        const staged = state.stagedOps.filter((op: any) => op.tool === "prune")
        assert.equal(staged.length, 1, "one prune staged")
        assert.deepEqual(staged[0].callIDs, [SURVIVOR])
    })

    it("extract-distill stages it through the real tool", async () => {
        const { state, raw } = await renderT7()
        const result = await createDistillTool(toolContext(state, raw)).execute(
            {
                targets: [
                    {
                        id: admittedRef(state, SURVIVOR),
                        distillation: "The survivor's content, distilled.",
                    },
                ],
            },
            invocation("call_distill_invocation"),
        )
        assert.match(String(result), /^Queued extract-distill for 1 target\(s\):/, String(result))
        assert.equal(state.stagedOps.filter((op: any) => op.tool === "extract-distill").length, 1)
    })

    it("compress refuses its message", async () => {
        const { state, raw } = await renderT7()
        const messageRef = refOf(state, "a3")
        await assert.rejects(
            () =>
                createCompressTool(toolContext(state, raw)).execute(
                    {
                        topic: "Survivor",
                        content: {
                            startId: messageRef,
                            endId: messageRef,
                            summary: "A summary of the survivor.",
                        },
                    },
                    invocation("call_compress_invocation"),
                ),
            (error: any) => {
                assert.match(String(error?.message), /^Nothing to compress in range/)
                return true
            },
        )
        assert.equal(state.stagedOps.length, 0, "a refusal stages nothing")
    })

    it("the undo path: an output cached before `/undo` rewound the step count reads `protected: compress (step)`", async () => {
        // ICM has no undo hook: a host revert deletes the reverted messages, and the next transform
        // recomputes the step count from the shorter transcript it is given. So the undo is
        // reproduced by handing the transform that shorter transcript.
        const UNDONE = "call_undone000006"
        const beforeUndo = (): any[] => [
            user("u1", 1, "OPENING ".repeat(30)),
            assistant("a1", 2, [prose("a1")], true),
            user("u2", 3, "CONTINUE ".repeat(30)),
            assistant("a2", 4, [read("a2", UNDONE, "undone.txt")]),
            user("u3", 5, "A LATER REQUEST ".repeat(20)),
            assistant("a3", 6, [prose("a3")]),
            assistant("a4", 7, [prose("a4")]),
            assistant("a5", 8, [prose("a5")]),
            assistant("a6", 9, [prose("a6")]),
        ]
        const afterUndo = (): any[] => beforeUndo().slice(0, 4)

        const state = managementState()
        await transform(state, beforeUndo())
        assert.equal(state.currentStep, 6, "PREMISE: six steps before the undo")
        assert.equal(
            state.toolParameters.get(UNDONE)?.step,
            2,
            "PREMISE: cached once four steps old",
        )

        await transform(state, afterUndo())
        assertManagementRender(state, [UNDONE])
        assert.equal(state.currentStep, 2, "PREMISE: the undo rewound the step count")
        assert.equal(state.toolParameters.has(UNDONE), true, "PREMISE: the cache kept the entry")

        const row = rowStartingWith(enumerate(state, ["tools"]), `${refOf(state, "a2")}-`)
        assert.ok(row.includes("protected: compress (step)"), `undone row: ${row}`)
    })
})
