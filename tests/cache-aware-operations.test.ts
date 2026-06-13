import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import { insertPruneToolContext } from "../lib/messages/inject.js"
import { handlePromote } from "../lib/commands/promote.js"
import { createChatMessageTransformHandler, strategyMomentEligible } from "../lib/hooks.js"

// ================================================================
// CP-ICM-cache-aware-operations (CP-A2): historical-byte-mutation cache class.
// F3 — make management-operation cache cost visible (position hints).
// F4 — schedule the system's OWN auto-strategy marks at cache-coherent moments.
// Governing frame: inform judgment, NEVER prohibit; early-region management stays available.
// ================================================================

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }

function makeConfig(opts?: { positionHints?: boolean; coherentMoments?: boolean }): any {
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
        strategies: {
            deduplication: { enabled: true, protectedTools: [] },
            supersedeWrites: { enabled: false },
            purgeErrors: { enabled: true, turns: 4, protectedTools: [] },
            coherentMoments: opts?.coherentMoments ?? true,
        },
        protectedFilePatterns: [],
        protectedUserMessages: true,
        commands: { enabled: true, protectedTools: [] },
        stepProtection: { enabled: false, steps: 4 },
        hostPermissions: { agentToolPermissions: new Map() },
    }
}

function makeUserMessage(id: string): any {
    return {
        info: { id, sessionID: "ses_test", role: "user", time: { created: Date.now() } },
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
        state.managementListInjected = false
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
        insertPruneToolContext(state, makeConfig({ positionHints: true }), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, /msg0001-aaaaaa:.*\(pos ~20%\)/, "early item annotated ~20%")
        assert.match(injected, /msg0005-bbbbbb:.*\(pos ~100%\)/, "last item annotated ~100%")
    })

    it("positionHints=false → no hint (current format preserved, D2)", () => {
        const state = mgmtState()
        const messages = buildSetup(state)
        insertPruneToolContext(state, makeConfig({ positionHints: false }), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, /<manageable-items>/, "list still injected")
        assert.doesNotMatch(injected, /\(pos ~/, "no position hint when toggled off")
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
    })
})

// ================================================================
// F4 — coherent-moment gating of the automatic strategies
// ================================================================
describe("F4: strategyMomentEligible matrix", () => {
    function s(over: { mgmt?: boolean; turn?: boolean; op?: boolean }): any {
        const st = createSessionState()
        st.contextAwareness.managementPhaseActive = over.mgmt ?? false
        st.strategyTurnBoundaryThisStep = over.turn ?? false // strict boundary (audit MED-1)
        st.lastStepHadManagementTool = over.op ?? false
        return st
    }
    const on = makeConfig({ coherentMoments: true })
    const off = makeConfig({ coherentMoments: false })

    it("plain in-loop step (no flags) → NOT eligible", () => {
        assert.equal(strategyMomentEligible(s({}), on), false)
    })
    it("management phase → eligible", () => {
        assert.equal(strategyMomentEligible(s({ mgmt: true }), on), true)
    })
    it("turn boundary (strict) → eligible", () => {
        assert.equal(strategyMomentEligible(s({ turn: true }), on), true)
    })
    it("post-management-op → eligible", () => {
        assert.equal(strategyMomentEligible(s({ op: true }), on), true)
    })
    it("coherentMoments=false → always eligible (legacy every-step)", () => {
        assert.equal(strategyMomentEligible(s({}), off), true)
    })
    it("MED-1: broadened status flag alone does NOT make F4 eligible", () => {
        // isNewTurnThisStep true (A1 L1 restore broadening) but strict boundary false → NOT eligible.
        const st = s({})
        st.isNewTurnThisStep = true
        assert.equal(
            strategyMomentEligible(st, on),
            false,
            "F4 reads the strict strategyTurnBoundaryThisStep, not the broadened status flag",
        )
    })
})

describe("F4: strategy gating + prune-ungated in the real transform", () => {
    function fakeLogger(): any {
        const l: any = { debug() {}, info() {}, warn() {}, error() {}, async saveContext() {} }
        l.forSession = () => l
        return l
    }
    function driver(state: any, config: any): any {
        const sessions = new Map<string, any>([[state.sessionId, state]])
        return createChatMessageTransformHandler({}, sessions, fakeLogger(), config)
    }
    function cfg(coherentMoments: boolean): any {
        const c = makeConfig({ coherentMoments })
        c.contextAwareness.stepProtection = 0 // let the test tools be cached (no recency protection)
        return c
    }
    // user + assistant with two identical bash calls (a dedup pair: older one gets marked)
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
                        state: {
                            status: "completed",
                            input: { command: "echo same" },
                            output: "out",
                        },
                    },
                    {
                        type: "tool",
                        callID: "toolu_dup2",
                        tool: "bash",
                        state: {
                            status: "completed",
                            input: { command: "echo same" },
                            output: "out",
                        },
                    },
                ],
            },
        ]
    }
    function workPhaseState(): any {
        const state = createSessionState()
        state.sessionId = "ses_test"
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = false
        state.lastUserMessageId = "u0" // first call's user id → no turn change, not the L1 first-observed edge
        return state
    }

    it("dedup SKIPPED on a plain in-loop step, EXECUTED at the next eligible (turn) step — same item", async () => {
        const state = workPhaseState()
        const handler = driver(state, cfg(true))

        // Plain in-loop step (user id == lastUserMessageId → not a turn start, not management, not post-op)
        await handler({}, { messages: dupMessages("u0") })
        assert.equal(
            state.prune.toolIds.has("toolu_dup1"),
            false,
            "strategies skipped on the plain in-loop step (no mid-loop prefix break)",
        )

        // Eligible step (new user id → turn boundary)
        await handler({}, { messages: dupMessages("u1") })
        assert.equal(
            state.prune.toolIds.has("toolu_dup1"),
            true,
            "the SAME duplicate is marked once the coherent moment arrives",
        )
    })

    it("prune() stays UNGATED — a pre-existing prune mark is applied even on a gated plain step", async () => {
        const state = workPhaseState()
        state.prune.toolIds.add("toolu_pruneme") // a prior prune decision (a stub to re-apply)
        const handler = driver(state, cfg(true))
        const msgs = [makeUserMessage("u0"), makeAssistantTool("a1", "toolu_pruneme", "bash")]
        await handler({}, { messages: msgs })
        // Strategies were gated this step (plain), but prune ran and re-applied the stub:
        assert.match(
            collectInjectedText(msgs),
            /\[Output removed — information served its purpose\]/,
            "prune re-applied the stub despite the strategy guard (696-ungated guarantee)",
        )
    })

    it("coherentMoments=false → strategies run every step (legacy): dedup marks on a plain step", async () => {
        const state = workPhaseState()
        const handler = driver(state, cfg(false))
        await handler({}, { messages: dupMessages("u0") }) // plain step, but toggle off
        assert.equal(
            state.prune.toolIds.has("toolu_dup1"),
            true,
            "legacy behavior: strategies run on every step when coherentMoments is off",
        )
    })

    it("MED-1: restored-activated first step is NOT a strategy coherent moment (decoupled from A1's broadened status flag)", async () => {
        const state = workPhaseState()
        state.lastUserMessageId = null // restored across compaction → A1 L1 broadens the STATUS flag here
        const handler = driver(state, cfg(true))
        await handler({}, { messages: dupMessages("u0") })
        // A1 status behavior preserved: the first observed restored turn IS a status turn-start.
        assert.equal(state.isNewTurnThisStep, true, "status flag still broadened (A1 L1 intact)")
        // F4 decoupled: the STRICT turn boundary is false → not a strategy coherent moment.
        assert.equal(
            state.strategyTurnBoundaryThisStep,
            false,
            "strict boundary false on the first-observed restore step",
        )
        assert.equal(
            state.prune.toolIds.has("toolu_dup1"),
            false,
            "strategies skipped — no historical-byte mutation at a non-coherent restore step",
        )
    })
})
