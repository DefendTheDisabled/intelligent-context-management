import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState as createRawSessionState } from "../lib/state/state.js"
import { insertManagementContext } from "../lib/messages/inject.js"
import { capturePresentationCoordinate } from "../lib/messages/utils.js"
import { handlePromote } from "../lib/commands/promote.js"
import { createChatMessageTransformHandler } from "../lib/hooks.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { seedCurrentOutputRepresentation } from "./output-authority-fixtures.js"

// ================================================================
// CP-ICM-cache-aware-operations (CP-A2) F3 + post-excision regression.
// F3 — make management-operation cache cost visible (position hints):
//   F3a manageable-items list position annotation; D6 promote-confirmation hint.
// Post-excision (CP-ICM-remove-automatic-strategies): applyManagement() stays unconditional;
//   duplicate/errored tool calls route to manageable_items (no automatic strategies).
//
// TEST-HYGIENE NOTE: the local makeConfig() partial builder omits toggles that then read as
// undefined (e.g. positionHints), which is LEGACY here — NOT the production defaults. The
// "production default config path" suite at the bottom exercises F3a through
// deepCloneConfig(defaultConfig) to prove the default-ON position-hint path end-to-end.
// ================================================================

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }
const createSessionState = (): any => {
    const state = createRawSessionState()
    state.agentName = "test-agent"
    return state
}

function makeConfig(opts?: { positionHints?: boolean }): any {
    return {
        contextAwareness: {
            enabled: true,
            mode: "optimize",
            thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
            accumulationInterval: { cyclic: 0, optimize: 150_000 },
            assessmentStepLimit: 6,
            hardFloor: { enabled: true, retentionPct: 0.5 },
            promotion: { enabled: true },
            reset: { enabled: true, cyclicTriggerCount: 4 },
            sunsetSteps: 6,
            stepProtection: 4,
            modeAutoThreshold: 300_000,
            modelModes: {},
            agentModes: {},
            disabledAgents: [],
            statusInjection: "event-gated",
            positionHints: opts?.positionHints ?? true,
        },
        tools: {
            settings: {
                protectedTools: [
                    "task",
                    "write",
                    "edit",
                    "multiedit",
                    "apply_patch",
                    "skill",
                    "question",
                ],
            },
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

/**
 * `agent` and `model` are FIXTURE FAITHFULNESS, not decoration (CP-040 DR-1). ICM's turn
 * selector now asks `isIcmTurnBoundaryMessage`, and all TEN sites that persist a `SessionV1.User`
 * carry both fields (verified at `d8c23abcb`; the count was corrected from five, and
 * "constructions" dropped, at CP-040 DD-7 Revision 14 — two of the ten mint no literal `role`).
 */
const PROMPT_FIELDS = {
    agent: "build",
    model: { providerID: "anthropic", modelID: "claude-opus-5" },
}

function makeUserMessage(id: string): any {
    return {
        info: {
            id,
            sessionID: "ses_test",
            role: "user",
            time: { created: Date.now() },
            ...PROMPT_FIELDS,
        },
        parts: [
            {
                type: "text",
                text: "user turn",
                id: id + "_p",
                messageID: id,
                sessionID: "ses_test",
            },
        ],
    }
}
function makeAssistantTool(id: string, callID: string, tool = "bash", input: any = {}): any {
    return {
        info: { id, sessionID: "ses_test", role: "assistant", time: { created: Date.now() } },
        parts: [
            { type: "tool", callID, tool, state: { status: "completed", input, output: "out" } },
        ],
    }
}
function makeAssistantText(id: string): any {
    return {
        info: { id, sessionID: "ses_test", role: "assistant", time: { created: Date.now() } },
        parts: [
            { type: "text", text: "thinking", id: id + "_p", messageID: id, sessionID: "ses_test" },
        ],
    }
}
function collectInjectedText(messages: any[]): string {
    let out = ""
    for (const m of messages) {
        for (const p of m.parts || []) {
            if (typeof p.text === "string") out += "\n" + p.text
            if (p.state && typeof p.state.output === "string") out += "\n" + p.state.output
        }
    }
    return out
}

// ================================================================
// F3a — manageable-items list position annotation
// ================================================================
describe("F3a: manageable-items list position hints", () => {
    function mgmtState(): any {
        const state = createSessionState()
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseEntryThisStep = true // entry step (status accompanies list, production-realistic)
        state.phaseReason = "optimization-checkpoint"
        state.managementListInitialized = false
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.contextAwareness.lastTokenCount = 200_000
        state.contextAwareness.lastUsagePct = 20
        return state
    }
    // 6-message context: tool at index 1 → ~20%, tool at index 5 → ~100%.
    function buildSetup(state: any): any[] {
        const early = "toolu_aaaaaa"
        const late = "toolu_bbbbbb"
        state.toolParameters.set(early, {
            tool: "bash",
            parameters: { command: "echo early" },
            step: 0,
            tokenCount: 100,
        })
        state.toolParameters.set(late, {
            tool: "bash",
            parameters: { command: "echo late" },
            step: 0,
            tokenCount: 100,
        })
        state.toolIdList = [early, late]
        state.messageRefs.byRawId.set("a_early", "msg0001")
        state.messageRefs.byRef.set("msg0001", "a_early")
        state.messageRefs.byRawId.set("a_late", "msg0005")
        state.messageRefs.byRef.set("msg0005", "a_late")
        return [
            makeUserMessage("u0"),
            makeAssistantTool("a_early", early),
            makeUserMessage("u1"),
            makeAssistantText("a_mid"),
            makeUserMessage("u2"),
            makeAssistantTool("a_late", late),
        ]
    }

    it("appends a continuous (pos ~N%) — early item low %, last item high %", () => {
        const state = mgmtState()
        const messages = buildSetup(state)
        // CP-ctx-047 §3.6 — the ordinal now comes from the coordinate the transform captures, not
        // from the array this renderer is handed, so the fixture must capture one the way
        // production does. The PROPERTY under test is unchanged and both numbers below are
        // untouched: an early row reads low and the newest reads 100%. What guards it now is the
        // capture plus the pairing in `tests/cp047-one-coordinate.test.ts`, where this same array
        // renders with NO coordinate and gets no hint at all — which is what makes these two
        // numbers attributable to the coordinate rather than to the array.
        state.transformGeneration++
        capturePresentationCoordinate(state, messages)
        insertManagementContext(state, makeConfig({ positionHints: true }), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, /msg0001-aaaaaa:.*\(pos ~20%\)/, "early item annotated ~20%")
        assert.match(injected, /msg0005-bbbbbb:.*\(pos ~100%\)/, "last item annotated ~100%")
    })

    it("positionHints=false → no hint (current format preserved, D2)", () => {
        const state = mgmtState()
        const messages = buildSetup(state)
        // CP-ctx-047 §3.6 — capturing here is LOAD-BEARING, not symmetry with the test above.
        // Without a coordinate this assertion passes whether the toggle works or not, because an
        // absent coordinate suppresses the hint by itself; the toggle would then be credited for a
        // suppression it did not cause. Capturing one makes a hint genuinely available, so the
        // absence below is attributable to `positionHints: false` and to nothing else.
        state.transformGeneration++
        capturePresentationCoordinate(state, messages)
        insertManagementContext(state, makeConfig({ positionHints: false }), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, /<manageable-outputs>/, "list still injected")
        assert.doesNotMatch(injected, /\(pos ~/, "no position hint when toggled off")
        assert.doesNotMatch(injected, /\(pos unavailable\)/, "and no disclosure in its place")
    })
})

// ================================================================
// D6 — promote confirmation carries the position hint
// ================================================================
describe("D6: promote confirmation includes the position hint", () => {
    it("promote (CASE 3 protected item) confirmation line carries (pos ~N%)", async () => {
        const state = createSessionState()
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        const callID = "toolu_cccccc"
        const ref = "msg0003-cccccc"
        state.toolParameters.set(callID, {
            tool: "task",
            parameters: { description: "subagent" },
            step: 0,
            tokenCount: 500,
        })
        state.messageRefs.byRawId.set("a_task", "msg0003")
        state.messageRefs.byRef.set("msg0003", "a_task")
        const messages = [
            makeUserMessage("u0"),
            makeAssistantText("a_x"),
            makeUserMessage("u1"),
            makeAssistantTool("a_task", callID, "task"), // task at index 3 → ~100%
        ]
        // CP-ctx-047 §3.6 — promote no longer measures against the array it is handed; it reads
        // the coordinate the transform captured. Here the two coincide, which is why the ~100%
        // below is unchanged. The property that the two can DIVERGE — and that promote must follow
        // the presented order — is what `tests/cp047-one-coordinate.test.ts` now guards, with a
        // fixture whose raw and presented ordinals are deliberately different.
        state.transformGeneration++
        capturePresentationCoordinate(state, messages)
        const result = await handlePromote({
            client: {},
            state,
            config: makeConfig({ positionHints: true }),
            logger: noopLogger,
            sessionId: "ses_test",
            messages,
            args: [ref],
        })
        assert.equal(result.success, true, "promote accepted")
        assert.match(
            result.message,
            /msg0003-cccccc:.*\(pos ~100%\)/,
            "confirmation carries the position hint",
        )
    })

    it("positionHints=false → promote confirmation has no hint", async () => {
        const state = createSessionState()
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        const callID = "toolu_dddddd"
        const ref = "msg0001-dddddd"
        state.toolParameters.set(callID, { tool: "task", parameters: {}, step: 0, tokenCount: 200 })
        state.messageRefs.byRawId.set("a_t", "msg0001")
        state.messageRefs.byRef.set("msg0001", "a_t")
        const messages = [makeUserMessage("u0"), makeAssistantTool("a_t", callID, "task")]
        // CP-ctx-047 §3.6 — load-bearing for the same reason as the list toggle above: with no
        // coordinate this assertion passes regardless of the toggle, since promote would then
        // render `(pos unavailable)`, which `/\(pos ~/` does not match either. Capture one so a
        // hint is genuinely available, and assert BOTH forms are absent — otherwise the second
        // outcome hides behind the first.
        state.transformGeneration++
        capturePresentationCoordinate(state, messages)
        const result = await handlePromote({
            client: {},
            state,
            config: makeConfig({ positionHints: false }),
            logger: noopLogger,
            sessionId: "ses_test",
            messages,
            args: [ref],
        })
        assert.equal(result.success, true)
        assert.doesNotMatch(result.message, /\(pos ~/, "no hint when toggled off")
        assert.doesNotMatch(result.message, /\(pos unavailable\)/, "and no disclosure in its place")
    })
})

// ================================================================
// Post-excision (CP-ICM-remove-automatic-strategies): the three DCP-inherited
// automatic strategies (deduplication / supersede-writes / purge-errors) were
// removed. This section locks in the two surviving guarantees: (1) applyManagement() still
// re-applies EXISTING marks every step (byte-stable history); (2) duplicate /
// errored tool calls are no longer auto-pruned — they route to the agent via the
// manageable-items list for deliberate, in-phase assessment.
// ================================================================
describe("post-excision: applyManagement() unconditional; duplicates/errors route to manageable_items", () => {
    function fakeLogger(): any {
        const l: any = { debug() {}, info() {}, warn() {}, error() {}, async saveContext() {} }
        l.forSession = () => l
        return l
    }
    function driver(state: any, config: any): any {
        const sessions = new Map<string, any>([[state.sessionId, state]])
        return createChatMessageTransformHandler({}, sessions, fakeLogger(), config)
    }
    function workPhaseState(): any {
        const state = createSessionState()
        state.sessionId = "ses_test"
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = false
        state.lastUserMessageId = "u0" // plain in-loop step (no turn change)
        return state
    }
    // Two identical bash calls — the former dedup pair (older one used to get marked).
    function dupMessages(userId: string): any[] {
        return [
            makeUserMessage(userId),
            {
                info: {
                    id: "a_dup_" + userId,
                    sessionID: "ses_test",
                    role: "assistant",
                    time: { created: Date.now() },
                },
                parts: [
                    {
                        type: "tool",
                        callID: "toolu_dup1",
                        tool: "bash",
                        state: { status: "completed", input: { command: "echo same" }, output: "out" },
                    },
                    {
                        type: "tool",
                        callID: "toolu_dup2",
                        tool: "bash",
                        state: { status: "completed", input: { command: "echo same" }, output: "out" },
                    },
                ],
            },
        ]
    }

    it("applyManagement() re-applies an EXISTING management mark every step (unconditional, byte-stable)", async () => {
        const state = workPhaseState()
        seedCurrentOutputRepresentation(state, { callId: "toolu_pruneme" }) // a prior manual prune decision (a stub to re-apply)
        const handler = driver(state, makeConfig())
        const msgs = [makeUserMessage("u0"), makeAssistantTool("a1", "toolu_pruneme", "bash")]
        await handler({}, { messages: msgs })
        assert.match(
            collectInjectedText(msgs),
            /\[Output removed — information served its purpose\]/,
            "management re-applied the stub every step (no strategy guard remains)",
        )
    })

    it("a duplicate tool call is NOT auto-deduped at a coherent moment (strategies removed)", async () => {
        const state = workPhaseState()
        const config = makeConfig()
        config.contextAwareness.stepProtection = 0 // let the test tools be cached (no recency protection)
        const handler = driver(state, config)
        await handler({}, { messages: dupMessages("u0") }) // plain step
        await handler({}, { messages: dupMessages("u1") }) // turn boundary — the former dedup coherent moment
        assert.equal(
            Object.hasOwn(state.outputAuthority.outputs.revisions, "toolu_dup1"),
            false,
            "older duplicate is NOT auto-pruned — duplicates now route to agent assessment",
        )
    })

    it("a duplicate read and an aged errored read surface in manageable_items during management", () => {
        const state = createSessionState()
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseEntryThisStep = true
        state.phaseReason = "optimization-checkpoint"
        state.managementListInitialized = false
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.contextAwareness.lastTokenCount = 200_000
        state.contextAwareness.lastUsagePct = 20

        const read1 = "toolu_rd1111"
        const read2 = "toolu_rd2222" // identical params to read1 → former dedup target
        const errRead = "toolu_er3333" // errored read → former purgeErrors target
        state.toolParameters.set(read1, {
            tool: "read",
            parameters: { filePath: "/f.md" },
            step: 0,
            tokenCount: 100,
        })
        state.toolParameters.set(read2, {
            tool: "read",
            parameters: { filePath: "/f.md" },
            step: 0,
            tokenCount: 100,
        })
        state.toolParameters.set(errRead, {
            tool: "read",
            parameters: { filePath: "/missing.md" },
            status: "error",
            step: 0,
            tokenCount: 50,
        })
        state.toolIdList = [read1, read2, errRead]
        state.messageRefs.byRawId.set("a1", "msg0001")
        state.messageRefs.byRef.set("msg0001", "a1")
        state.messageRefs.byRawId.set("a2", "msg0002")
        state.messageRefs.byRef.set("msg0002", "a2")
        state.messageRefs.byRawId.set("a3", "msg0003")
        state.messageRefs.byRef.set("msg0003", "a3")
        const messages = [
            makeUserMessage("u0"),
            makeAssistantTool("a1", read1, "read"),
            makeAssistantTool("a2", read2, "read"),
            {
                info: {
                    id: "a3",
                    sessionID: "ses_test",
                    role: "assistant",
                    time: { created: Date.now() },
                },
                parts: [
                    {
                        type: "tool",
                        callID: errRead,
                        tool: "read",
                        state: {
                            status: "error",
                            input: { filePath: "/missing.md" },
                            error: "File not found",
                        },
                    },
                ],
            },
        ]
        insertManagementContext(state, makeConfig(), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, /msg0002-/, "duplicate read surfaces (not auto-deduped)")
        assert.match(injected, /msg0003-/, "errored read surfaces (not auto-purged)")
        assert.equal(Object.hasOwn(state.outputAuthority.outputs.revisions, read1), false, "no auto-dedup revision")
        assert.equal(Object.hasOwn(state.outputAuthority.outputs.revisions, errRead), false, "no auto-purge revision")
    })
})


// ================================================================
// LOW-2 — production default config path (NOT a hand-built partial config).
// Proves positionHints is genuinely default-ON through the real config shape
// (deepCloneConfig(defaultConfig)) and that F3a works end-to-end under those defaults.
// ================================================================
describe("LOW-2: production default config path (deepCloneConfig(defaultConfig))", () => {
    it("default-ON F3a (list hint) works through the real default config", async () => {
        const cfg = deepCloneConfig(defaultConfig)
        // The toggle is genuinely ON from production defaults (not undefined-as-legacy):
        assert.equal(cfg.contextAwareness.positionHints, true, "positionHints default ON")
        cfg.contextAwareness.stepProtection = 0 // unrelated knob — let the test tools be cached

        // --- F3a through the real config: position hint renders in the list ---
        const ls = createSessionState()
        ls.contextAwareness.activated = true
        ls.contextAwareness.managementPhaseActive = true
        ls.managementPhaseEntryThisStep = true
        ls.phaseReason = "capacity-threshold"
        ls.managementListInitialized = false
        ls.modelContextLimit = 1_000_000
        ls.contextAwareness.usableCapacity = 1_000_000
        ls.contextAwareness.lastTokenCount = 200_000
        ls.contextAwareness.lastUsagePct = 20
        ls.toolParameters.set("toolu_aaaaaa", {
            tool: "bash",
            parameters: { command: "echo x" },
            step: 0,
            tokenCount: 100,
        })
        ls.toolIdList = ["toolu_aaaaaa"]
        ls.messageRefs.byRawId.set("a1", "msg0001")
        ls.messageRefs.byRef.set("msg0001", "a1")
        const lmsgs = [makeUserMessage("u0"), makeAssistantTool("a1", "toolu_aaaaaa", "bash")]
        // CP-ctx-047 §3.6 — the production path captures this in `hooks.ts` immediately before
        // injection; a fixture calling the renderer directly has to stand in for that. What this
        // test still uniquely guards is unchanged: that `positionHints` is genuinely default-ON
        // through the REAL config shape, not a hand-built partial. The end-to-end capture-and-read
        // through the actual transform handler is guarded separately in
        // `tests/cp047-one-coordinate.test.ts`.
        ls.transformGeneration++
        capturePresentationCoordinate(ls, lmsgs)
        insertManagementContext(ls, cfg, noopLogger, lmsgs)
        assert.match(
            collectInjectedText(lmsgs),
            /\(pos ~/,
            "F3a position hint present under production defaults",
        )
    })
})


