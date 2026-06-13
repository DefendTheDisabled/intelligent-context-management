import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import { insertPruneToolContext } from "../lib/messages/inject.js"
import { createChatMessageTransformHandler } from "../lib/hooks.js"

// ================================================================
// CP-ICM-cache-injection-gating: event-gated context-status injection
//
// The bare ambient `[context: N%]` status line was the only per-step injection
// surface; injected every post-activation step it poisons OpenCode's tail cache
// breakpoints (no durable boundary forms in agentic loops → zero-read regime →
// full-context rewrites). This CP gates the status line to meaningful events so
// ordinary in-loop steps inject NOTHING (cache-clean), while preserving every
// notice — including the threshold notices emitted BY buildContextStatus.
// ================================================================

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }

// Full-ish config mirroring lib/config.ts defaultConfig (mirrors cli-gating.test.ts),
// with the new statusInjection knob exposed. Fresh object per call.
function makeConfig(statusInjection: "event-gated" | "every-step" = "event-gated"): any {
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
            statusInjection,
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

function makeAssistantMessage(id: string, parts: any[] = []): any {
    return {
        info: { id, sessionID: "ses_test", role: "assistant", time: { created: Date.now() } },
        parts,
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

// Activated, post-activation state at a given utilization (default 20% — well below
// all thresholds, so no threshold crossing). usableCapacity == contextLimit == 1M.
function makeActivatedState(tokens = 200_000): any {
    const state = createSessionState()
    state.contextAwareness.activated = true
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.contextAwareness.lastTokenCount = tokens
    state.contextAwareness.lastUsagePct = Math.round((tokens / 1_000_000) * 100)
    state.resolvedMode = "optimize"
    return state
}

function inLoopMessages(): any[] {
    return [makeUserMessage("u_loop"), makeAssistantMessage("a_loop", [])]
}

const STATUS = /\[context:/

// ================================================================
// (a) plain in-loop post-activation step → NO injection (the fix)
// ================================================================
describe("event-gated: plain in-loop step injects nothing (a)", () => {
    it("no event flags, sub-threshold → no status line, cache-clean step", () => {
        const state = makeActivatedState(200_000)
        const messages = inLoopMessages()
        insertPruneToolContext(state, makeConfig("event-gated"), noopLogger, messages)
        assert.doesNotMatch(
            collectInjectedText(messages),
            STATUS,
            "no status on plain in-loop step",
        )
        // No synthetic part appended at all (early return on empty contentParts).
        assert.equal(
            messages[1].parts.length,
            0,
            "no synthetic part appended to the assistant message",
        )
    })

    it("sub-threshold management NON-OP step (D2 — the S85 burn shape) → no injection", () => {
        // mode-optimize init-management-entered phase at sub-threshold; not the entry step,
        // list already injected, no op this step. This was exactly the per-step burn in S85.
        const state = makeActivatedState(200_000)
        state.contextAwareness.managementPhaseActive = true
        state.managementListInjected = true
        state.managementPhaseEntryThisStep = false
        state.phaseReason = "optimization-checkpoint"
        const messages = inLoopMessages()
        insertPruneToolContext(state, makeConfig("event-gated"), noopLogger, messages)
        assert.doesNotMatch(
            collectInjectedText(messages),
            STATUS,
            "status suppressed on management non-op step",
        )
        assert.doesNotMatch(
            collectInjectedText(messages),
            /<manageable-items>/,
            "list not re-injected (B4)",
        )
    })
})

// ================================================================
// (b) turn-start step → status injected (cache-free position)
// ================================================================
describe("event-gated: turn start injects status (b)", () => {
    it("isNewTurnThisStep → status line present", () => {
        const state = makeActivatedState(200_000)
        state.isNewTurnThisStep = true
        const messages = inLoopMessages()
        insertPruneToolContext(state, makeConfig("event-gated"), noopLogger, messages)
        assert.match(collectInjectedText(messages), STATUS, "status injected at turn start")
    })
})

// ================================================================
// (c) notice steps → status accompanies the notice
// ================================================================
describe("event-gated: status accompanies separate notices (c)", () => {
    it("assessment checkpoint (E.1) → status + E.1 notice", () => {
        const state = makeActivatedState(200_000)
        state.assessmentCheckpointActive = true
        state.assessmentStepCounter = 1
        state.checkpointEpoch = 1
        const messages = inLoopMessages()
        insertPruneToolContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, STATUS, "status accompanies E.1")
        assert.match(injected, /ASSESSMENT CHECKPOINT/, "E.1 notice present")
    })

    it("assessment complete (E.3) → status + E.3 notice", () => {
        const state = makeActivatedState(200_000)
        state.assessmentCompletePending = true
        const messages = inLoopMessages()
        insertPruneToolContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, STATUS, "status accompanies E.3")
        assert.match(injected, /Assessment complete/, "E.3 notice present")
    })

    it("cooldown / phase exit (E.4) → status + cooldown notice", () => {
        const state = makeActivatedState(200_000)
        state.contextAwareness.managementPhaseActive = true
        state.cooldownPending = true
        state.phaseHadManagementTool = true
        state.lastExitTier = 2
        state.phaseReason = "optimization-checkpoint"
        const messages = inLoopMessages()
        insertPruneToolContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, STATUS, "status accompanies cooldown")
        assert.match(injected, /Management cycle 1 complete/, "E.4 cooldown notice present")
    })

    it("E.12 reset-notice due → status + E.12 notice", () => {
        const state = makeActivatedState(200_000)
        state.contextAwareness.managementPhaseActive = true
        state.capacityManagementOccurred = true // optimize-mode E.12 precondition
        state.resetNoticeShown = false
        // Not the entry step and no op — ONLY isResetNoticeDue should drive injection.
        const messages = inLoopMessages()
        insertPruneToolContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, STATUS, "status accompanies E.12")
        assert.match(injected, /IN-SESSION RESET AVAILABLE/, "E.12 notice present")
        assert.equal(state.resetNoticeShown, true, "E.12 one-shot latch set")
    })
})

// ================================================================
// (d) post-management-op step → status with ~ estimate
// ================================================================
describe("event-gated: post-op step injects status with estimate (d)", () => {
    it("lastStepHadManagementTool → status present and marked approximate (~)", () => {
        const state = makeActivatedState(200_000)
        state.lastStepHadManagementTool = true
        const messages = inLoopMessages()
        insertPruneToolContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, STATUS, "status present after a management op")
        assert.match(injected, /\[context: ~/, "post-management estimate marked with ~")
    })

    it("CLI management event (promote, cliManagementOccurredLastStep) → status present", () => {
        const state = makeActivatedState(200_000)
        state.cliManagementOccurredLastStep = true
        const messages = inLoopMessages()
        insertPruneToolContext(state, makeConfig("event-gated"), noopLogger, messages)
        assert.match(
            collectInjectedText(messages),
            STATUS,
            "status present after a CLI management event",
        )
    })
})

// ================================================================
// (e) statusInjection: "every-step" → restores exact current behavior
// ================================================================
describe('"every-step" restores per-step injection (e)', () => {
    it("plain in-loop step DOES inject status under every-step (the rollback / CP-B test vector)", () => {
        const state = makeActivatedState(200_000)
        // identical state to test (a) — only the config differs
        const messages = inLoopMessages()
        insertPruneToolContext(state, makeConfig("every-step"), noopLogger, messages)
        assert.match(collectInjectedText(messages), STATUS, "every-step injects on a plain step")
    })

    it("event-gated vs every-step differ ONLY on plain steps (same state)", () => {
        const gated = inLoopMessages()
        insertPruneToolContext(
            makeActivatedState(200_000),
            makeConfig("event-gated"),
            noopLogger,
            gated,
        )
        const every = inLoopMessages()
        insertPruneToolContext(
            makeActivatedState(200_000),
            makeConfig("every-step"),
            noopLogger,
            every,
        )
        assert.doesNotMatch(collectInjectedText(gated), STATUS, "event-gated: silent")
        assert.match(collectInjectedText(every), STATUS, "every-step: present")
    })
})

// ================================================================
// (f) THRESHOLD-NOTICE PROTECTION (must-have #1) — the headline risk.
// The advisory/management-phase/critical notices are emitted BY buildContextStatus
// with *Shown latch side-effects. The predicate's `crossing` term MUST keep status
// injected on a crossing step under event-gated — the management-phase notice is the
// PRIMARY cyclic trigger. A bug here regresses the primary objective.
// ================================================================
describe("threshold-notice protection under event-gated (f / must-have #1)", () => {
    it("management-phase crossing fires the MANAGEMENT PHASE notice with NO event flags set", () => {
        const state = makeActivatedState(920_000) // 92% ≥ managementPhase 90, < critical 94
        // Deliberately set NO event flags — only the threshold crossing may trigger injection.
        assert.equal(
            state.contextAwareness.managementPhaseShown,
            false,
            "precondition: not yet shown",
        )
        const messages = inLoopMessages()
        insertPruneToolContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, STATUS, "status injected on the crossing step")
        assert.match(
            injected,
            /MANAGEMENT PHASE\. At a natural pause/,
            "management-phase notice fires (PRIMARY trigger)",
        )
        assert.equal(
            state.contextAwareness.managementPhaseShown,
            true,
            "latch set by buildContextStatus",
        )
    })

    it("critical crossing fires the near-limit notice under event-gated", () => {
        const state = makeActivatedState(950_000) // 95% ≥ critical 94
        const messages = inLoopMessages()
        insertPruneToolContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, STATUS, "status injected on critical crossing")
        assert.match(injected, /near usable context limit/, "near-limit (critical) notice fires")
        assert.equal(state.contextAwareness.criticalShown, true, "critical latch set")
    })

    it("advisory crossing fires the advisory notice under event-gated", () => {
        const state = makeActivatedState(880_000) // 88%
        const cfg = makeConfig("event-gated")
        cfg.contextAwareness.thresholds.advisory = 85 // enable advisory
        const messages = inLoopMessages()
        insertPruneToolContext(state, cfg, noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, STATUS, "status injected on advisory crossing")
        assert.match(injected, /advisory threshold/, "advisory notice fires")
    })

    it("latch integrity: a suppressed sub-threshold step does NOT consume the management-phase latch", () => {
        const state = makeActivatedState(200_000) // 20% — suppressed
        // Step 1: plain in-loop, suppressed. Must not call buildContextStatus / set latches.
        const m1 = inLoopMessages()
        insertPruneToolContext(state, makeConfig("event-gated"), noopLogger, m1)
        assert.doesNotMatch(collectInjectedText(m1), STATUS, "suppressed step: no status")
        assert.equal(
            state.contextAwareness.managementPhaseShown,
            false,
            "latch untouched by suppressed step",
        )

        // Step 2: now cross the threshold. The notice MUST still fire (latch was not consumed).
        state.contextAwareness.lastTokenCount = 920_000
        state.contextAwareness.lastUsagePct = 92
        const m2 = inLoopMessages()
        insertPruneToolContext(state, makeConfig("event-gated"), noopLogger, m2)
        assert.match(
            collectInjectedText(m2),
            /MANAGEMENT PHASE\. At a natural pause/,
            "notice still fires after a suppressed step",
        )
    })

    it("already-shown management-phase: subsequent above-threshold non-op step is suppressed (D2)", () => {
        const state = makeActivatedState(920_000) // 92%
        state.contextAwareness.managementPhaseActive = true
        state.contextAwareness.managementPhaseShown = true // already shown this crossing
        state.managementListInjected = true
        // not entry, no op, no cooldown → crossing false (already shown) → suppressed
        const messages = inLoopMessages()
        insertPruneToolContext(state, makeConfig("event-gated"), noopLogger, messages)
        assert.doesNotMatch(
            collectInjectedText(messages),
            STATUS,
            "no re-injection once the notice has shown",
        )
    })
})

// ================================================================
// H1 (audit) — direct-to-critical capacity entry while managementPhaseActive=true.
// buildContextStatus's critical branch sets managementPhaseShown ONLY if !managementPhaseActive,
// so a flat-OR `!managementPhaseShown` disjunct stayed true every step at >=critical →
// event-gated became every-step injection in the critical regime. The branch-prioritized
// predicate must yield `!criticalShown` at >=critical.
// ================================================================
describe("H1: direct-to-critical entry does not reintroduce per-step injection (audit)", () => {
    it("step 1 (critical entry) injects the critical notice; managementPhaseShown stays false", () => {
        const state = makeActivatedState(950_000) // 95% >= critical 94
        state.contextAwareness.managementPhaseActive = true // capacity entry already flipped it
        const messages = inLoopMessages()
        insertPruneToolContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, STATUS, "status injected on critical entry")
        assert.match(injected, /near usable context limit/, "critical notice fires")
        assert.equal(state.contextAwareness.criticalShown, true, "critical latch set")
        assert.equal(
            state.contextAwareness.managementPhaseShown,
            false,
            "buildContextStatus critical branch leaves managementPhaseShown false while phase active",
        )
    })

    it("step 2 (above critical, notice already shown) is SILENT under event-gated (the H1 regression)", () => {
        const state = makeActivatedState(950_000)
        state.contextAwareness.managementPhaseActive = true
        state.contextAwareness.criticalShown = true // critical notice already fired this crossing
        state.contextAwareness.managementPhaseShown = false // never consumed (the H1 trap)
        // No event flags. A flat-OR predicate would inject here; branch-priority must not.
        const messages = inLoopMessages()
        insertPruneToolContext(state, makeConfig("event-gated"), noopLogger, messages)
        assert.doesNotMatch(
            collectInjectedText(messages),
            STATUS,
            "no per-step injection once the critical notice has shown",
        )
    })

    it("step 3 (settles into [managementPhase, critical)) fires the management-phase notice", () => {
        // Utilization drops below critical; hooks re-arms criticalShown (simulated). managementPhaseShown
        // was never consumed, so the primary cyclic trigger still surfaces.
        const state = makeActivatedState(920_000) // 92% in [90, 94)
        state.contextAwareness.managementPhaseActive = true
        state.contextAwareness.criticalShown = false // re-armed below critical
        state.contextAwareness.managementPhaseShown = false
        const messages = inLoopMessages()
        insertPruneToolContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, STATUS, "status injected on settle-down")
        assert.match(
            injected,
            /MANAGEMENT PHASE\. At a natural pause/,
            "management-phase notice finally fires",
        )
        assert.equal(state.contextAwareness.managementPhaseShown, true, "management latch now set")
    })
})

// ================================================================
// (g) management-phase ENTRY step → status accompanies the manageable-items list
// (must-have #4: status accompanies every separate notice; entry via the dedicated flag)
// ================================================================
describe("management entry: status accompanies the manageable-items list (g)", () => {
    function entryState(): any {
        const state = makeActivatedState(200_000) // sub-threshold optimize entry (init-management)
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseEntryThisStep = true
        state.managementListInjected = false
        state.phaseReason = "optimization-checkpoint"
        const callID = "toolu_read1"
        const rawId = "raw_a1"
        state.toolParameters.set(callID, {
            tool: "read",
            parameters: { filePath: "/x" },
            step: 0,
            tokenCount: 100,
        })
        state.toolIdList = [callID]
        state.messageRefs.byRawId.set(rawId, "msg0001")
        state.messageRefs.byRef.set("msg0001", rawId)
        return { state, callID, rawId }
    }

    it("entry step injects BOTH the status line and the list", () => {
        const { state, callID, rawId } = entryState()
        const messages = [
            makeUserMessage("raw_u"),
            makeAssistantMessage(rawId, [
                {
                    type: "tool",
                    callID,
                    tool: "read",
                    state: { status: "completed", output: "file" },
                },
            ]),
        ]
        insertPruneToolContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, STATUS, "status accompanies the list at entry")
        assert.match(injected, /<manageable-items>/, "list injected at entry")
    })
})

// ================================================================
// hooks.ts flag-setting (must-have #2 entry detection, #3 isNewTurn unconditional)
// Drives the real transform handler. modelContextLimit is left undefined so
// updateContextUsage early-returns (does not mutate managementPhaseActive), letting
// us control phase state directly and observe the derived transient flags.
// ================================================================
describe("hooks: transform-handler flag plumbing (must-have #2/#3)", () => {
    function fakeLogger(): any {
        const l: any = { debug() {}, info() {}, warn() {}, error() {}, async saveContext() {} }
        l.forSession = () => l
        return l
    }
    function driver(state: any) {
        const sessions = new Map<string, any>([[state.sessionId, state]])
        return createChatMessageTransformHandler(
            {},
            sessions,
            fakeLogger(),
            makeConfig("event-gated"),
        )
    }

    it("#3: isNewTurnThisStep is set true on a turn change and self-resets (unconditional)", async () => {
        const state = createSessionState()
        state.sessionId = "ses_test"
        state.contextAwareness.activated = true
        // modelContextLimit undefined → updateContextUsage no-ops.
        const handler = driver(state)

        await handler({}, { messages: [makeUserMessage("u1"), makeAssistantMessage("a1")] })
        assert.equal(state.isNewTurnThisStep, false, "first turn (no prior user id) → false")

        await handler({}, { messages: [makeUserMessage("u2"), makeAssistantMessage("a2")] })
        assert.equal(state.isNewTurnThisStep, true, "new user message → true")

        await handler({}, { messages: [makeUserMessage("u2"), makeAssistantMessage("a3")] })
        assert.equal(state.isNewTurnThisStep, false, "same user message → self-resets to false")
    })

    it("#2: managementPhaseEntryThisStep is true on the first management step, false after", async () => {
        const state = createSessionState()
        state.sessionId = "ses_test"
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true // entered via init-management (prior hook)
        // modelContextLimit undefined → updateContextUsage no-ops, phase stays active across steps.
        const handler = driver(state)

        await handler({}, { messages: [makeUserMessage("u1"), makeAssistantMessage("a1")] })
        assert.equal(state.managementPhaseEntryThisStep, true, "first management step → entry")
        assert.equal(
            state.managementPhaseActiveLastStep,
            true,
            "last-step memory updated after inject",
        )

        await handler({}, { messages: [makeUserMessage("u1"), makeAssistantMessage("a2")] })
        assert.equal(
            state.managementPhaseEntryThisStep,
            false,
            "second management step → not entry",
        )
    })

    it("#2: work-phase steps never flag entry", async () => {
        const state = createSessionState()
        state.sessionId = "ses_test"
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = false
        const handler = driver(state)
        await handler({}, { messages: [makeUserMessage("u1"), makeAssistantMessage("a1")] })
        assert.equal(state.managementPhaseEntryThisStep, false, "work phase → no entry flag")
        assert.equal(state.managementPhaseActiveLastStep, false, "last-step memory stays false")
    })
})
