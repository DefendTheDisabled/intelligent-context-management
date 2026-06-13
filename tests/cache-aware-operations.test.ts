import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import { insertPruneToolContext } from "../lib/messages/inject.js"
import { handlePromote } from "../lib/commands/promote.js"
import { createChatMessageTransformHandler } from "../lib/hooks.js"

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
