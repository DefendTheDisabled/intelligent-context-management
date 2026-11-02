import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createTestSessionState as createRawSessionState, establishTestOrdinaryEpoch, establishTestAcceptedReading } from "./ordinary-epoch-fixture.js"
import { formatContextFigure, insertManagementContext } from "../lib/messages/inject.js"
import {
    observeTerminalAssistant,
    updateContextUsage,
} from "../lib/hooks.js"
import { createKernelStepFixture as createChatMessageTransformHandler } from "./kernel-step-fixture"
import { handleReset } from "../lib/commands/reset.js"
import { handleContextStatus } from "../lib/commands/context-status.js"
import { stageOperation } from "../lib/state/staged-queue.js"
import { evaluateExitCondition } from "../lib/state/phase-transitions.js"
import { isIgnoredUserMessage } from "../lib/messages/utils.js"
import { getLastUserMessage } from "../lib/shared-utils.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { buildOrdinaryCounterEpoch } from "../lib/state/ordinary-counter-epoch.js"
import type { ExitTier } from "../lib/state/types.js"

// ================================================================
// CP-ICM-cache-injection-gating: event-gated context-status injection
//
// The bare ambient `[context: ...]` status line was the only per-step injection
// surface; injected every post-activation step it poisons OpenCode's tail cache
// breakpoints (no durable boundary forms in agentic loops → zero-read regime →
// full-context rewrites). This CP gates the status line to meaningful events so
// ordinary in-loop steps inject NOTHING (cache-clean), while preserving every
// notice — including the threshold notices emitted BY buildContextStatus.
// ================================================================

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }
const createSessionState = (): any => {
    const state = createRawSessionState()
    state.agentName = "test-agent"
    return state
}

/**
 * DERIVED from `defaultConfig`, not mirrored by hand (see `cli-gating.test.ts` for the full
 * statement of why). Fresh object per call — `deepCloneConfig` isolates nested structures, so
 * the per-call mutation below cannot leak between callers.
 *
 * Every assignment here is a value that GENUINELY differs from the shipped default; everything
 * the predecessor literal spelled out beyond these was a restatement, and what it omitted
 * (`positionHints`, `capacityListRefresh`, `manageableListCap`, `topologyAtCheckpoint`, `agentOverrides`,
 * `debug`, `snapshots`, `snapshotRetention`, `manageNotification`, `manageNotificationType`)
 * was the latent throw. Its own top-level `stepProtection` was byte-identical to the default
 * and is simply gone.
 *
 * The divergences are preserved EXACTLY rather than normalised, so this conversion is
 * behaviour-identical: a test-integrity change must not quietly move what these tests
 * exercise.
 *
 * WHAT WAS CHECKED, AND WHAT IT SHOWED. Every divergence below was mutation-tested during the
 * conversion, and NONE is observed by any assertion in this file — reverting the three overflow
 * margins TOGETHER to their shipped values leaves all 120 tests green, as does restoring
 * `commands.protectedTools`. They are kept regardless, because non-observation is a fact about
 * today's assertions rather than a licence to change a fixture's meaning. Recorded plainly so
 * the next reader inherits the evidence instead of the confident rationale that was here first.
 */
function makeConfig(statusInjection: "event-gated" | "every-step" = "event-gated"): any {
    const config: any = deepCloneConfig(defaultConfig)
    // Diverges from the shipped default (`cyclic`). Preserved, not proven needed — see above.
    config.contextAwareness.mode = "optimize"
    // The knob under test, and the one assignment that IS load-bearing. Its default is already
    // `event-gated`, so only `every-step` diverges.
    config.contextAwareness.statusInjection = statusInjection
    // Test-scale overflow margins carried over from the predecessor literal (shipped values are
    // 4000 / 12000 / 8000). Preserved, not proven needed — see above.
    config.contextAwareness.overflowProtection.safetyMargin = 2_000
    config.contextAwareness.overflowProtection.operationalRoom = 4_000
    config.contextAwareness.overflowProtection.deprioritizeBelowTokens = 100
    // Diverges from the shipped default (the seven-tool list). Preserved, not proven needed;
    // adjudicating the divergence belongs to a lane that can change coverage.
    config.commands.protectedTools = []
    return config
}

function makeUserMessage(id: string): any {
    return {
        info: {
            id,
            sessionID: "ses_test",
            role: "user",
            time: { created: Date.now() },
            agent: "build",
            model: { providerID: "test", modelID: "test-model" },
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

function makeAssistantMessage(id: string, parts: any[] = []): any {
    return {
        info: { id, sessionID: "ses_test", role: "assistant", time: { created: Date.now() } },
        parts,
    }
}

function makeAssistantWithTokens(id: string, total: number, parts: any[] = []): any {
    return {
        info: {
            id,
            sessionID: "ses_test",
            role: "assistant",
            time: { created: Date.now() },
            tokens: { input: total - 100, output: 100, cache: { read: 0, write: 0 } },
        },
        parts,
    }
}

function makeToolPart(callID: string, tool: string, output: string, extraState: any = {}): any {
    return {
        type: "tool",
        callID,
        tool,
        state: { status: "completed", input: { path: "/tmp/file" }, output, ...extraState },
    }
}

function fakePromptClient(): { client: any; prompts: any[] } {
    const prompts: any[] = []
    return {
        prompts,
        client: {
            session: {
                prompt: async (payload: any) => {
                    prompts.push(payload)
                },
            },
        },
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
    state.contextAwareness.lastTokenCountProvenance = "measured"
    state.contextAwareness.lastUsagePct = Math.round((tokens / 1_000_000) * 100)
    state.resolvedMode = "optimize"
    return state
}

function inLoopMessages(): any[] {
    return [makeUserMessage("u_loop"), makeAssistantMessage("a_loop", [])]
}

const STATUS = /\[context:/
const WARNING_COMPACTION_ON =
    "[ICM] OpenCode auto-compaction detected; it needs to be disabled for ICM to function optimally. If left enabled, it will reduce agent context windows and degrade ICM performance."
const bigOutput = (words: number) => "overflow output ".repeat(words)

function captureLogger(): any {
    const entries: { level: string; message: string; data?: any }[] = []
    const l: any = {
        entries,
        debug(message: string, data?: any) { entries.push({ level: "debug", message, data }) },
        info(message: string, data?: any) { entries.push({ level: "info", message, data }) },
        warn(message: string, data?: any) { entries.push({ level: "warn", message, data }) },
        error(message: string, data?: any) { entries.push({ level: "error", message, data }) },
    }
    l.forSession = () => l
    return l
}

// ================================================================
// (a) plain in-loop post-activation step → NO injection (the fix)
// ================================================================
describe("event-gated: plain in-loop step injects nothing (a)", () => {
    it("no event flags, sub-threshold → no status line, cache-clean step", () => {
        const state = makeActivatedState(200_000)
        const messages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        assert.doesNotMatch(
            collectInjectedText(messages),
            STATUS,
            "no status on plain in-loop step",
        )
        // CP-ICM-injection-redesign (B5/§8.6): nothing is appended to the ASSISTANT message
        // (the Session-30 "tool_use without tool_result" crash class). Post-activation the
        // byte-stable phase indicator U1 now rides a separate trailing USER message (validated
        // in the "Option-2 vehicle" suite below); there is no longer an empty-contentParts early
        // return, but the assistant tail stays untouched.
        assert.equal(
            messages[1].parts.length,
            0,
            "no synthetic part appended to the assistant message",
        )
    })

    it("sub-threshold management non-op step (S85 burn shape) → no VOLATILE injection; durable base persists (B6)", () => {
        // mode-optimize init-management-entered phase at sub-threshold; not the entry step, no op
        // this step. S85's per-step burn was VOLATILE status injection — that must stay suppressed.
        // B6 additionally re-emits the BYTE-STABLE durable base every step (cache-safe), which does
        // NOT reintroduce the burn.
        const state = makeActivatedState(200_000)
        state.contextAwareness.managementPhaseActive = true
        state.managementListInitialized = true
        state.managementPhaseEntryThisStep = false
        state.phaseReason = "optimization-checkpoint"
        const messages = inLoopMessages()
        const logger = captureLogger()
        insertManagementContext(state, makeConfig("event-gated"), logger, messages)
        // DISPOSITION (CP-ctx-047 §3.4). This asserted NO figure on a management non-op step.
        // The figure now rides the U1 carrier on EVERY management step, by design.
        //
        // OBSERVE THE PATH, NOT THE OUTPUT. §3.4 routes BOTH the event-gated status and the
        // carrier's own pure figure into U1, so output alone can no longer tell them apart - and
        // the property these tests exist for is precisely that the VOLATILE path stayed silent.
        // `buildContextStatus` logs "Context status injected" only when the event gate opened, so
        // its absence is the surviving proof that no volatile injection occurred.
        assert.equal(
            logger.entries.some((e: any) => e.message === "Context status injected"),
            false,
            "the volatile/event-gated path did NOT fire (S85's burn stays suppressed)",
        )
        //
        // WHAT IT GUARDED: S85's per-step burn - unbounded volatile tail growth, the M1 cache
        // collapse. WHY SUPERSEDED: OpenCode marks the request-only tail ephemeral and excludes
        // it from breakpoint selection, so tail content is bounded to its own tokens with NO
        // prefix cascade; frequency therefore does not compound (CP-047 §8.5 owns the grounding
        // §6.2/§6.4/§6.6 correction). WHAT GUARDS IT NOW: the MEASURED 3,000-token allowance in
        // `tests/cp047-carrier-allowance.test.ts` - three counter arms with real numbers. A
        // measured per-request bound replaces a categorical prohibition, which is why this is an
        // upgrade rather than a removal. LIMIT: that bound is per request, not cumulative across
        // a phase; §3.2/§3.3 accept the recurring cost deliberately.
        //
        // The test stays discriminating by asserting the CARRIER specifically: a figure wrongly
        // routed back to the volatile bucket fails here.
        assert.match(
            collectInjectedText([messages[2]]),
            STATUS,
            "§3.4: the figure rides the U1 carrier every management step",
        )
        // B6: the durable base IS re-emitted every management step — here the starvation guard,
        // since entryListLines is empty in this fixture.
        //
        // CP-ctx-047 step 6: the surface moves from the retired list wrapper to the 3.5
        // population footer, which is what this fixture's wrapper was actually carrying — the
        // comment above already says so ("here the starvation guard, since entryListLines is
        // empty"). NOT `<context-topology>`: that block is pre-rendered by the TRANSFORM and
        // passed into `insertManagementContext` as its last argument, so a fixture calling the
        // four-argument form never renders one and asserting it would fail for the wrong reason.
        //
        // The property is the one that mattered and is unchanged: this step is a NON-OP for the
        // VOLATILE bucket, yet the durable management content still rides. A regression that
        // stopped emitting it, or that routed it into the volatile bucket, still fails here.
        assert.match(
            collectInjectedText(messages),
            /No tool outputs or Task callback regions currently eligible for extract-distill or prune\./,
            "durable base persists every management step (B6)",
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
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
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
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, STATUS, "status accompanies E.1")
        assert.match(injected, /ASSESSMENT CHECKPOINT/, "E.1 notice present")
    })

    it("assessment complete (E.3) → status + E.3 notice", () => {
        const state = makeActivatedState(200_000)
        state.assessmentCompletePending = true
        const messages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, STATUS, "status accompanies E.3")
        assert.match(
            injected,
            /ASSESSMENT CHECKPOINT CLOSED/,
            "E.3 → concluding variant (b) present",
        )
    })

    it("cooldown / phase exit (E.4) → status + cooldown notice", () => {
        const state = makeActivatedState(200_000)
        state.contextAwareness.managementPhaseActive = true
        state.cooldownPending = true
        state.phaseHadManagementTool = true
        state.lastExitTier = 2
        state.phaseReason = "optimization-checkpoint"
        const messages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, STATUS, "status accompanies cooldown")
        assert.match(injected, /Management complete/, "E.4 → concluding variant (a) present")
    })

    it("E.12 reset-notice due → status + E.12 notice", () => {
        const state = makeActivatedState(200_000)
        state.contextAwareness.managementPhaseActive = true
        state.capacityManagementOccurred = true // optimize-mode E.12 precondition
        state.resetNoticeShown = false
        // Not the entry step and no op — ONLY isResetNoticeDue should drive injection.
        const messages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, STATUS, "status accompanies E.12")
        assert.match(injected, /IN-SESSION RESET AVAILABLE/, "E.12 notice present")
        assert.match(
            injected,
            /`icm-cmd reset`/,
            "E.12 teaches the canonical reset invocation",
        )
        // CP-036 §7.1/§7.6. The old regex pinned the surrounding phrasing ("CLI command"),
        // which §7.1 rewrote; the INVOCATION is what the stated purpose is about, and it is
        // unchanged. Pinning the contract instead of the prose: E.12 may not attribute a
        // plateau or claim prior cycles — both were false even under the repaired evidence
        // rule, where ONE qualifying apply suffices (DD-4).
        assert.doesNotMatch(
            injected,
            /optimization-plateau|multiple optimization cycles/,
            "E.12 must not attribute a plateau or claim prior optimization cycles",
        )
        // CP-037 A-9. E.12's closure clause is BOUNDED to management method. The universal it
        // replaced — "every other management rule stays as configured" — became false once
        // `allPromoted` gained user-message reach, and nothing else in this file would catch
        // its restoration: the assertions above pin the notice's presence and its plateau
        // contract, both of which survive the old wording intact.
        assert.match(
            injected,
            /how you manage is otherwise exactly as configured/,
            "E.12 states the bounded closure clause",
        )
        assert.doesNotMatch(
            injected,
            /every other management rule stays as configured/,
            "E.12 must not reassert the retired universal — allPromoted now lifts a fourth rule",
        )
        // M-2 (Stage B audit-remediation): the E.12 directive no longer self-contradicts its
        // <system-reminder>/`ICM ·` vehicle label — the old "not a directive" sentence is gone.
        // §7.1 retired the sentence this pinned ("Resetting is optional — your assessment
        // decides whether to invoke it."), but not its job. The positive half re-points at the
        // sentence that now carries it, and carries it harder: availability is a mechanical
        // fact, not a recommendation (DD-4). The `not a directive` guard below is untouched —
        // it is the half that actually protects M-2, and it still passes.
        assert.match(
            injected,
            /Availability is mechanical; it does not establish that reset is warranted\./,
            "E.12 reset wording is directive-consistent",
        )
        // §7.6 — E.12 may not present reset as superior to a fresh orientation. The compare-
        // alternatives beat belongs at the DECISION moment, which is this notice.
        assert.match(
            injected,
            /carrying the work to a fresh session/,
            "E.12 weighs reset against ordinary management and a fresh session",
        )
        assert.doesNotMatch(
            injected,
            /not a directive/,
            "E.12 no longer disclaims the directive vehicle it rides",
        )
        assert.equal(state.resetNoticeShown, true, "E.12 one-shot latch set")
    })
})

describe("discard-on-close notices for queued-but-unexecuted management", () => {
    function queuedCooldownState(exitTier: 2 | 3, op: "prune" | "extract-distill" = "prune"): any {
        const state = makeActivatedState(200_000)
        state.contextAwareness.managementPhaseActive = true
        state.cooldownPending = true
        state.phaseHadManagementTool = false
        state.lastExitTier = exitTier
        // Tier-2 cooldowns carry the admitted terminal grade through overflow.
        state.turnBoundaryVoluntary = exitTier === 2
        state.phaseReason = "optimization-checkpoint"
        stageOperation(
            state,
            op === "prune"
                ? { tool: "prune", callIDs: ["call-queued"], plannedDelta: 123, origins: new Map() }
                : {
                      tool: "extract-distill",
                      callID: "call-queued",
                      replacementText: "queued text",
                      originalTokens: 200,
                      replacementTokens: 77,
                      plannedDelta: 123,
                      origins: new Map(),
                  },
        )
        return state
    }

    function assertDiscarded(state: any, injected: string, logger: any): void {
        assert.equal(state.stagedOps.length, 0, "queue cleared at phase close")
        assert.equal(state.stagedPrimaryTargets.size, 0, "staged targets cleared")
        assert.equal(state.executeCompletedPendingExit, false, "execute close flag cleared")
        assert.equal(Object.hasOwn(state.outputAuthority.outputs.revisions, "call-queued"), false, "queued records were not applied")
        // CP-ctx-062 R05: the exclusivity suffix is deleted, not reworded — overflow preflight can
        // also apply a staged queue, so "applies only when you execute it" was false. The count
        // and the discard fact stay; the negative keeps the retired claim from returning.
        assert.match(injected, /1 queued operation\(s\) were discarded unexecuted\./)
        assert.doesNotMatch(injected, /queued work applies only when you execute it/)
        assert.ok(
            logger.entries.some(
                (entry: any) =>
                    (entry.message === "Queue discarded at phase close" ||
                        entry.message === "Queue discarded at reset cancellation") &&
                    entry.data?.count === 1 &&
                    entry.data?.plannedTokens === 123,
            ),
            "debug log captures count and planned tokens",
        )
    }

    it("Tier 2 turn-end close discards queue with E.4b and no cycle increment", () => {
        const state = queuedCooldownState(2, "prune")
        const logger = captureLogger()
        const messages = inLoopMessages()

        insertManagementContext(state, makeConfig("event-gated"), logger, messages)
        const injected = collectInjectedText(messages)

        assert.match(injected, /Management phase closed — no management this cycle/)
        assert.equal(state.contextAwareness.managementCycleCount, 0)
        assertDiscarded(state, injected, logger)
        assert.doesNotMatch(injected, /Discarded extract-distill text remains/)
    })

    it("Tier 3 sunset close includes the extract-distill recovery clause", () => {
        const state = queuedCooldownState(3, "extract-distill")
        const logger = captureLogger()
        const messages = inLoopMessages()

        insertManagementContext(state, makeConfig("event-gated"), logger, messages)
        const injected = collectInjectedText(messages)

        assert.match(injected, /Management phase closed — no management this cycle/)
        assertDiscarded(state, injected, logger)
        assert.match(injected, /Discarded extract-distill text remains in your transcript/)
        assert.ok(
            logger.entries.some(
                (entry: any) =>
                    entry.message === "Queue discarded at phase close" && entry.data?.hadDistill === true,
            ),
            "debug log captures hadDistill",
        )
    })

    it("a genuine sunset close renders ordinary feedback, never the retired floor notice", () => {
        const state = queuedCooldownState(3, "prune")
        const logger = captureLogger()
        const messages = inLoopMessages()

        insertManagementContext(state, makeConfig("event-gated"), logger, messages)
        const injected = collectInjectedText(messages)

        assert.match(injected, /Management phase closed — no management this cycle/)
        assert.doesNotMatch(injected, /per-cycle retention floor/)
        assertDiscarded(state, injected, logger)
    })

    it("unapplied reset Grade-V close cancels and discards a pre-reset queue", () => {
        const state = queuedCooldownState(2, "extract-distill")
        state.resetActive = true
        state.contextAwareness.managementCycleCount = 3
        const logger = captureLogger()
        const messages = inLoopMessages()

        insertManagementContext(state, makeConfig("event-gated"), logger, messages)
        const injected = collectInjectedText(messages)

        // CP-036 §7.4 — this branch pins the RESET cancellation, which now says so. It used to
        // reuse E.4b's generic no-tool close, true of an ordinary phase but silent on the fact
        // the agent most needs: the reset ended with nothing applied and nothing recorded.
        // E.4b's own sites (the `reset: false` closes in this file) keep the generic string and
        // are deliberately untouched — that they still pass is what shows the edit was scoped
        // to the reset branch rather than to the shared literal.
        assert.match(
            injected,
            // CP-036 construal fix: the regex is EXTENDED to cover the availability clause.
            // It matched a prefix, so it would have kept passing after the notice changed —
            // pinning bytes that no longer describe the shipped string while the load-bearing
            // clause went unasserted. These two assertions exist to pin the notice's text, so
            // they must fail if that text regresses.
            /The in-session reset closed without an applied management queue — no reset was recorded, and reset remains available on the same terms/,
        )
        assert.doesNotMatch(injected, /Management complete/)
        assert.equal(state.resetActive, false)
        assert.equal(state.resetCount, 0)
        assert.equal(state.contextAwareness.managementCycleCount, 3)
        assertDiscarded(state, injected, logger)
        assert.match(injected, /Discarded extract-distill text remains in your transcript/)
    })
})

// ================================================================
// CP-042: post-overflow terminal disposition and reset routing
// ================================================================
describe("CP-042 post-overflow A/Q/R disposition matrix", () => {
    type Grade = "V" | "I"

    function dispositionState(input: {
        grade: Grade
        applied: boolean
        queued: boolean
        retry: boolean
        reset: boolean
        exitTier?: Exclude<ExitTier, null>
        tokens?: number
    }): any {
        const state = makeActivatedState(input.tokens ?? 700_000)
        state.contextAwareness.managementPhaseActive = true
        state.phaseReason = input.reset ? "reset" : "optimization-checkpoint"
        state.cooldownPending = true
        state.lastExitTier = input.exitTier ?? 2
        state.turnBoundaryVoluntary = input.grade === "V"
        state.phaseHadManagementTool = input.applied
        state.lastManagementSucceeded = input.applied
        state.turnHasUnresolvedManagementRetry = input.retry
        state.stepsSinceManagement = 5
        state.resetActive = input.reset
        state.allPromoted = input.reset
        state.contextAwareness.managementCycleCount = input.reset ? 3 : 0
        if (input.queued) {
            stageOperation(state, {
                tool: "prune",
                callIDs: ["call-matrix"],
                plannedDelta: 123,
                origins: new Map(),
            })
        }
        return state
    }

    function advanceTwoLaterTransitionSteps(state: any): void {
        for (const expectedStep of [1, 2]) {
            const result = evaluateExitCondition({
                thresholdPct: 70,
                managementPhaseThreshold: 90,
                turnBoundaryExit: state.turnBoundaryExit,
                turnBoundaryGeneration: state.turnBoundaryGeneration,
                turnBoundaryVoluntary: state.turnBoundaryVoluntary,
                managementActivityGeneration: state.managementActivityGeneration,
                lastStepHadManagementTool: false,
                lastManagementSucceeded: state.lastManagementSucceeded,
                stepsSinceManagement: state.stepsSinceManagement,
                sunsetTurns: 6,
                cliManagementOccurred: false,
                executeCompleted: state.executeCompletedPendingExit,
                stagedOpsEmpty: state.stagedOps.length === 0,
            })
            assert.equal(result.shouldExit, false)
            assert.equal(result.exitTier, null)
            state.stepsSinceManagement = result.newStepsSinceManagement
            assert.equal(state.stepsSinceManagement, expectedStep)
        }
    }

    for (const reset of [false, true]) {
        for (const grade of ["V", "I"] as const) {
            for (const applied of [false, true]) {
                for (const queued of [false, true]) {
                    for (const retry of [false, true]) {
                        const shouldHold =
                            (!applied && !queued && retry) ||
                            (grade === "I" && queued) ||
                            (reset && applied && queued)
                        const label = `${reset ? "reset" : "ordinary"} ${grade} A${Number(applied)} Q${Number(queued)} R${Number(retry)} → ${shouldHold ? "hold" : "close"}`

                        it(label, () => {
                            const state = dispositionState({
                                grade,
                                applied,
                                queued,
                                retry,
                                reset,
                            })
                            const messages = inLoopMessages()
                            insertManagementContext(
                                state,
                                makeConfig("event-gated"),
                                captureLogger(),
                                messages,
                            )
                            const injected = collectInjectedText(messages)

                            assert.equal(
                                state.contextAwareness.managementPhaseActive,
                                shouldHold,
                            )
                            assert.equal(state.cooldownPending, false)
                            assert.equal(state.lastExitTier, null)
                            assert.equal(state.turnBoundaryExit, false)
                            assert.equal(state.turnBoundaryGeneration, null)
                            assert.equal(state.turnBoundaryVoluntary, false)
                            assert.equal(
                                state.turnHasUnresolvedManagementRetry,
                                false,
                                "the ended terminal turn consumes predecision retry evidence",
                            )
                            assert.equal(state.stagedOps.length, shouldHold && queued ? 1 : 0)

                            if (shouldHold) {
                                assert.equal(state.stepsSinceManagement, 0)
                                assert.doesNotMatch(injected, /queued operation\(s\) were discarded/)
                                if (reset) assert.equal(state.resetActive, true)
                            } else if (queued) {
                                assert.match(injected, /queued operation\(s\) were discarded/)
                            }

                            if (reset && !shouldHold) {
                                assert.equal(state.resetActive, false)
                                if (applied) {
                                    assert.equal(state.resetCount, 1, "A,!Q completes reset")
                                    assert.equal(state.contextAwareness.managementCycleCount, 0)
                                    assert.match(injected, /Management complete/)
                                } else {
                                    assert.equal(state.resetCount, 0, "!A closes as cancellation")
                                    assert.equal(state.contextAwareness.managementCycleCount, 3)
                                    // CP-036 §7.4 — every `reset && !applied` row in this matrix
                                    // closes as a RESET cancellation and now says so. §14.1
                                    // forbids an unapplied close emitting completion wording;
                                    // the pair below asserts both halves.
                                    assert.match(
                                        injected,
                                        // CP-036 construal fix: the regex is EXTENDED to cover the availability clause.
            // It matched a prefix, so it would have kept passing after the notice changed —
            // pinning bytes that no longer describe the shipped string while the load-bearing
            // clause went unasserted. These two assertions exist to pin the notice's text, so
            // they must fail if that text regresses.
            /The in-session reset closed without an applied management queue — no reset was recorded, and reset remains available on the same terms/,
                                    )
                                    assert.doesNotMatch(injected, /Management complete/)
                                }
                            }
                        })
                    }
                }
            }
        }
    }

    it("post-overflow PATH A uses canonical D, preserves queue, and clears ended-turn retry", () => {
        const state = dispositionState({
            grade: "V",
            applied: false,
            queued: true,
            retry: true,
            reset: false,
            tokens: 900_000,
        })
        state.lastOverflowProjection = {
            projectedTokens: 100,
            triggerThreshold: 998_000,
            recoveryTarget: 994_000,
            effectiveBoundary: 1_000_000,
            withheldTokens: 0,
            withheldCount: 0,
            eligibleCount: 0,
            withholdingCapped: false,
            headroomAfter: 999_900,
            outcome: "not-triggered",
        }
        const messages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), captureLogger(), messages)

        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.stagedOps.length, 1)
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
        assert.equal(state.cooldownPending, false)
        assert.equal(state.lastExitTier, null)
        assert.doesNotMatch(collectInjectedText(messages), /queued operation\(s\) were discarded/)
        advanceTwoLaterTransitionSteps(state)
    })

    for (const caller of ["retry", "indeterminate-queue", "reset-tail"] as const) {
        it(`${caller} stay-open route survives two later transition evaluations`, () => {
            const state = dispositionState({
                grade: caller === "indeterminate-queue" ? "I" : "V",
                applied: caller === "reset-tail",
                queued: caller !== "retry",
                retry: caller === "retry",
                reset: caller === "reset-tail",
            })
            insertManagementContext(
                state,
                makeConfig("event-gated"),
                captureLogger(),
                inLoopMessages(),
            )
            assert.equal(state.contextAwareness.managementPhaseActive, true)
            assert.equal(state.stepsSinceManagement, 0)
            advanceTwoLaterTransitionSteps(state)
        })
    }

    for (const exitTier of [0, 3] as const) {
        it(`post-overflow PATH A unwinds provisional Tier ${exitTier} and preserves nonterminal retry`, () => {
            const state = dispositionState({
                grade: "V",
                applied: exitTier === 0,
                queued: false,
                retry: true,
                reset: false,
                exitTier,
                tokens: 900_000,
            })
            const messages = inLoopMessages()
            insertManagementContext(
                state,
                makeConfig("event-gated"),
                captureLogger(),
                messages,
            )
            assert.equal(state.contextAwareness.managementPhaseActive, true)
            assert.equal(state.cooldownPending, false)
            assert.equal(state.lastExitTier, null)
            assert.equal(state.stepsSinceManagement, 0)
            assert.equal(state.turnHasUnresolvedManagementRetry, true)
            assert.doesNotMatch(
                collectInjectedText(messages),
                /Management phase closed|Management complete|queued operation\(s\) were discarded/,
            )
        })
    }

    it("a high overflow projection cannot veto closure when canonical D is below threshold", () => {
        const state = dispositionState({
            grade: "V",
            applied: false,
            queued: true,
            retry: false,
            reset: false,
            tokens: 700_000,
        })
        state.lastOverflowProjection = {
            projectedTokens: 999_999,
            triggerThreshold: 998_000,
            recoveryTarget: 994_000,
            effectiveBoundary: 1_000_000,
            withheldTokens: 0,
            withheldCount: 0,
            eligibleCount: 0,
            withholdingCapped: false,
            headroomAfter: 1,
            outcome: "prevention-failed",
        }
        const messages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), captureLogger(), messages)

        assert.equal(state.contextAwareness.managementPhaseActive, false)
        assert.equal(state.stagedOps.length, 0)
        assert.match(collectInjectedText(messages), /queued operation\(s\) were discarded/)
    })

    for (const row of [
        { tokens: 894_999, expectedActive: false, label: ".49 rounds below" },
        { tokens: 895_000, expectedActive: true, label: ".50 rounds to threshold" },
    ]) {
        it(`canonical integer rounding: ${row.label}`, () => {
            const state = dispositionState({
                grade: "V",
                applied: false,
                queued: false,
                retry: false,
                reset: false,
                tokens: row.tokens,
            })
            insertManagementContext(
                state,
                makeConfig("event-gated"),
                captureLogger(),
                inLoopMessages(),
            )
            assert.equal(
                state.contextAwareness.managementPhaseActive,
                row.expectedActive,
            )
        })
    }

    for (const reason of ["inactive", "unenrolled", "all-disabled"] as const) {
        it(`${reason} early return unwinds once and remains stable on the next step`, () => {
            const state = dispositionState({
                grade: "V",
                applied: false,
                queued: true,
                retry: true,
                reset: false,
            })
            const config = makeConfig("event-gated")
            if (reason === "inactive") state.contextAwareness.activated = false
            if (reason === "unenrolled") {
                state.agentName = undefined
                state.enrolledContextAwareness = undefined
            }
            if (reason === "all-disabled") {
                config.contextAwareness.enabled = false
                config.tools.prune.permission = "deny"
                config.tools.distill.permission = "deny"
                config.tools.compress.permission = "deny"
            }

            insertManagementContext(state, config, captureLogger(), inLoopMessages())
            assert.equal(state.contextAwareness.managementPhaseActive, true)
            assert.equal(state.cooldownPending, false)
            assert.equal(state.lastExitTier, null)
            assert.equal(state.stepsSinceManagement, 0)
            assert.equal(state.stagedOps.length, 1)
            assert.equal(state.turnHasUnresolvedManagementRetry, true)
            assert.equal(state.turnBoundaryVoluntary, false)

            const afterFirst = {
                active: state.contextAwareness.managementPhaseActive,
                cooldown: state.cooldownPending,
                tier: state.lastExitTier,
                steps: state.stepsSinceManagement,
                queue: state.stagedOps.length,
                retry: state.turnHasUnresolvedManagementRetry,
            }
            insertManagementContext(state, config, captureLogger(), inLoopMessages())
            assert.deepEqual(
                {
                    active: state.contextAwareness.managementPhaseActive,
                    cooldown: state.cooldownPending,
                    tier: state.lastExitTier,
                    steps: state.stepsSinceManagement,
                    queue: state.stagedOps.length,
                    retry: state.turnHasUnresolvedManagementRetry,
                },
                afterFirst,
            )
            advanceTwoLaterTransitionSteps(state)
        })
    }

    it("provider-executed stop flows through observation, Tier 2 admission, and I+Q HOLD", () => {
        const state = makeActivatedState(700_000)
        state.contextAwareness.managementPhaseActive = true
        state.phaseReason = "optimization-checkpoint"
        stageOperation(state, {
            tool: "prune",
            callIDs: ["call-provider"],
            plannedDelta: 100,
            origins: new Map(),
        })
        const providerTool = {
            type: "tool",
            callID: "call-provider",
            tool: "provider-search",
            metadata: { providerExecuted: true },
            state: { status: "completed", input: {}, output: "provider result" },
        }
        const terminal = makeAssistantWithTokens("a-provider-stop", 700_000, [providerTool])
        terminal.info.finish = "stop"
        const messages = [makeUserMessage("u-provider-0"), terminal, makeUserMessage("u-provider-1")]
        const config = makeConfig("event-gated")
        const logger = captureLogger()

        const observed = observeTerminalAssistant(state, messages, logger)
        assert.equal(observed.grade, "I")
        assert.equal(state.turnBoundaryGeneration, state.managementActivityGeneration)
        updateContextUsage(state, config, logger, messages, new Set<string>(), true)
        assert.equal(state.cooldownPending, true)
        assert.equal(state.lastExitTier, 2)
        insertManagementContext(state, config, logger, messages)

        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.stagedOps.length, 1)
        assert.equal(state.cooldownPending, false)
        assert.equal(state.lastExitTier, null)
        assert.doesNotMatch(collectInjectedText(messages), /queued operation\(s\) were discarded/)
        advanceTwoLaterTransitionSteps(state)
    })

    it("an early return clears an unadmitted raw boundary even without cooldown", () => {
        const state = makeActivatedState(700_000)
        state.contextAwareness.activated = false
        state.contextAwareness.managementPhaseActive = true
        state.turnBoundaryExit = true
        state.turnBoundaryGeneration = 7
        state.turnBoundaryVoluntary = true

        insertManagementContext(state, makeConfig("event-gated"), captureLogger(), inLoopMessages())
        assert.equal(state.turnBoundaryExit, false)
        assert.equal(state.turnBoundaryGeneration, null)
        assert.equal(state.turnBoundaryVoluntary, false)
        assert.equal(state.cooldownPending, false)
    })

    it("awareness-enabled all-tools-denied mode still executes a pending close", () => {
        const state = dispositionState({
            grade: "V",
            applied: false,
            queued: false,
            retry: false,
            reset: false,
        })
        const config = makeConfig("event-gated")
        config.tools.prune.permission = "deny"
        config.tools.distill.permission = "deny"
        config.tools.compress.permission = "deny"
        const messages = inLoopMessages()

        insertManagementContext(state, config, captureLogger(), messages)
        assert.equal(state.contextAwareness.managementPhaseActive, false)
        assert.match(
            collectInjectedText(messages),
            /Management phase closed — no management this cycle/,
        )
    })

    it("retry row reads R before clearing it, then a later clean terminal closes", () => {
        const state = dispositionState({
            grade: "V",
            applied: false,
            queued: false,
            retry: true,
            reset: false,
        })
        const config = makeConfig("event-gated")
        insertManagementContext(state, config, captureLogger(), inLoopMessages())
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.turnHasUnresolvedManagementRetry, false)

        state.cooldownPending = true
        state.lastExitTier = 2
        state.turnBoundaryVoluntary = true
        const secondMessages = inLoopMessages()
        insertManagementContext(state, config, captureLogger(), secondMessages)
        assert.equal(state.contextAwareness.managementPhaseActive, false)
        assert.match(
            collectInjectedText(secondMessages),
            /Management phase closed — no management this cycle/,
        )
    })

    it("Tier 3 applied reset with a newer tail holds without discarding", () => {
        const state = dispositionState({
            grade: "V",
            applied: true,
            queued: true,
            retry: true,
            reset: true,
            exitTier: 3,
        })
        const messages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), captureLogger(), messages)

        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.resetActive, true)
        assert.equal(state.stagedOps.length, 1)
        assert.equal(state.turnHasUnresolvedManagementRetry, true)
        assert.equal(state.stepsSinceManagement, 0)
        assert.doesNotMatch(collectInjectedText(messages), /queued operation\(s\) were discarded/)
        advanceTwoLaterTransitionSteps(state)
    })

    it("Tier 3 unapplied reset cancels and discards", () => {
        const state = dispositionState({
            grade: "V",
            applied: false,
            queued: true,
            retry: true,
            reset: true,
            exitTier: 3,
        })
        const messages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), captureLogger(), messages)

        assert.equal(state.contextAwareness.managementPhaseActive, false)
        assert.equal(state.resetActive, false)
        assert.equal(state.resetCount, 0)
        assert.equal(state.contextAwareness.managementCycleCount, 3)
        assert.equal(state.stagedOps.length, 0)
        assert.match(collectInjectedText(messages), /queued operation\(s\) were discarded/)
    })

    it("Tier 3 applied reset with no tail completes at site-b", () => {
        const state = dispositionState({
            grade: "V",
            applied: true,
            queued: false,
            retry: true,
            reset: true,
            exitTier: 3,
        })
        const messages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), captureLogger(), messages)

        assert.equal(state.contextAwareness.managementPhaseActive, false)
        assert.equal(state.resetActive, false)
        assert.equal(state.resetCount, 1)
        assert.match(collectInjectedText(messages), /Management complete/)
    })

    it("retry evidence does not veto independently binding Tier 3", () => {
        const state = dispositionState({
            grade: "V",
            applied: false,
            queued: false,
            retry: true,
            reset: false,
            exitTier: 3,
        })
        state.initManagementUsedThisEpoch = true
        const messages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), captureLogger(), messages)

        assert.equal(state.contextAwareness.managementPhaseActive, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
        assert.equal(
            state.initManagementUsedThisEpoch,
            true,
            "length/retry does not refund the same-epoch grant",
        )
    })
})

// ================================================================
// (d) management-tool step → status event; provenance independently controls estimate marker
// ================================================================
describe("event-gated: management-tool step injects status (d)", () => {
    it("lastStepHadManagementTool triggers status but does not mark a measured count derived", () => {
        const state = makeActivatedState(200_000)
        state.lastStepHadManagementTool = true
        const messages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, STATUS, "status present after a management op")
        assert.doesNotMatch(injected, /\[context: ~/, "tool presence does not relabel a measured count")

        state.contextAwareness.lastTokenCountProvenance = "derived"
        const derivedMessages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, derivedMessages)
        const derived = collectInjectedText(derivedMessages)
        assert.match(derived, /\[context: ~/, "derived count is marked with ~")
        assert.match(derived, /ICM-derived estimate/, "suffix names the count's provenance")
    })

    it("CLI management event (managementStatusDueThisStep; promote/reset) → status present", () => {
        // The predicate reads managementStatusDueThisStep, NOT cliManagementOccurredLastStep
        // (audit M1: the latter is consumed by updateContextUsage before inject). Real-pipeline
        // ordering for both flags is covered by the transform-integration tests below.
        const state = makeActivatedState(200_000)
        state.managementStatusDueThisStep = true
        const messages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        assert.match(
            collectInjectedText(messages),
            STATUS,
            "status present after a CLI management event",
        )
    })
})

describe("CP-045 context-status read remains injection-neutral", () => {
    it("does not arm a volatile status injection on the following ordinary step", () => {
        const state = makeActivatedState(200_000)
        const config = makeConfig("event-gated")

        const result = handleContextStatus({ state, config })
        assert.equal(result.success, true)
        assert.match(
            result.message,
            /^ICM · WORK PHASE\nICM · \[context:/,
            "the pull itself returns the live phase and a context figure",
        )
        assert.equal(state.managementStatusDueThisStep, false)

        const messages = inLoopMessages()
        insertManagementContext(state, config, noopLogger, messages)
        assert.doesNotMatch(
            collectInjectedText(messages),
            STATUS,
            "the read-only pull does not create a follow-on U2 status event",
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
        insertManagementContext(state, makeConfig("every-step"), noopLogger, messages)
        assert.match(collectInjectedText(messages), STATUS, "every-step injects on a plain step")
    })

    it("event-gated vs every-step differ ONLY on plain steps (same state)", () => {
        const gated = inLoopMessages()
        insertManagementContext(
            makeActivatedState(200_000),
            makeConfig("event-gated"),
            noopLogger,
            gated,
        )
        const every = inLoopMessages()
        insertManagementContext(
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
describe("CP-045 PT-4 byte-exact buildContextStatus composition", () => {
    const injectStatus = (state: any, config: any): string => {
        const messages = inLoopMessages()
        insertManagementContext(state, config, noopLogger, messages)
        // CP-ctx-062 DD-2: every injected status carries the `ICM ·` label, so the capture
        // requires it - an unlabelled status is counted as no status at all.
        const statuses = collectInjectedText(messages).match(/ICM · \[context:[^\n]+\]/g) ?? []
        assert.equal(statuses.length, 1, "real injection path emits exactly one context status")
        return statuses[0]
    }

    it("pins the critical first-fire branch byte-exactly", () => {
        const state = makeActivatedState(950_000)
        const status = injectStatus(state, makeConfig("event-gated"))

        assert.equal(
            status,
            // CP-ctx-060 BLOCK 25 — the gloss goes; `model input limit` is defined at
            // `system.md:113`, outside every conditional tag, so it renders wherever this fires.
            "ICM · [context: 950.0K/1000.0K tokens (95%) | ~50.0K before model input limit — approaching the model input limit. Consider whether any completed work can be optimized now — to keep your context serving the work ahead, and to recover capacity. Otherwise, continue with your task.]",
        )
        assert.equal(state.contextAwareness.criticalShown, true)
    })

    it("pins the critical re-shown branch to the plain figure", () => {
        const state = makeActivatedState(950_000)
        const config = makeConfig("event-gated")
        state.contextAwareness.criticalShown = true
        state.isNewTurnThisStep = true

        assert.equal(injectStatus(state, config), formatContextFigure(state, config))
    })

    it("pins the management-phase threshold branch to the plain figure", () => {
        const state = makeActivatedState(920_000)
        const config = makeConfig("event-gated")
        const expected = formatContextFigure(state, config)

        assert.equal(injectStatus(state, config), expected)
        assert.equal(state.contextAwareness.managementPhaseShown, true)
    })

    it("pins the advisory composition byte-exactly, including the complete figureBody", () => {
        const state = makeActivatedState(880_000)
        const config = makeConfig("event-gated")
        config.contextAwareness.thresholds.advisory = 85
        const figure = formatContextFigure(state, config)
        const status = injectStatus(state, config)
        const advisorySeparator = " — context approaching the advisory threshold."

        assert.equal(
            status,
            // CP-ctx-060 BLOCK 26 — the WHOLE headroom sentence goes. Note the PAIRED POSITIVE
            // visible right here in the same string: the prefix still carries
            // `~120.0K before model input limit`, computed from the same
            // `getRemainingBeforeCompaction` call. The agent was reading ONE quantity twice, in
            // two grammars; the deletion removes the duplicate, not the figure.
            "ICM · [context: 880.0K/1000.0K tokens (88%) | ~120.0K before model input limit — context approaching the advisory threshold. Consider whether your current context allocation serves your goals.]",
        )
        assert.equal(
            status.slice(0, status.indexOf(advisorySeparator)),
            figure.slice(0, -1),
            "the advisory prefix is the complete pure figure with only its closing bracket removed",
        )
        assert.equal(state.contextAwareness.advisoryShown, true)
    })

    it("pins the ordinary plain branch byte-exactly", () => {
        const state = makeActivatedState(200_000)
        state.isNewTurnThisStep = true

        assert.equal(
            injectStatus(state, makeConfig("event-gated")),
            "ICM · [context: 200.0K/1000.0K tokens (20%) | ~800.0K before model input limit]",
        )
    })

    it("pins every empty branch to no injected context status", () => {
        const cases: { label: string; state: any; config: any }[] = []

        const disabled = makeActivatedState(200_000)
        const disabledConfig = makeConfig("event-gated")
        disabledConfig.contextAwareness.enabled = false
        cases.push({ label: "disabled", state: disabled, config: disabledConfig })

        const noCount = makeActivatedState(200_000)
        noCount.contextAwareness.lastTokenCount = null
        cases.push({ label: "no token count", state: noCount, config: makeConfig("event-gated") })

        const noPct = makeActivatedState(200_000)
        noPct.contextAwareness.lastUsagePct = null
        cases.push({ label: "no usage percentage", state: noPct, config: makeConfig("event-gated") })

        const noLimit = makeActivatedState(200_000)
        noLimit.modelContextLimit = undefined
        cases.push({ label: "no model limit", state: noLimit, config: makeConfig("event-gated") })

        const zeroLimit = makeActivatedState(200_000)
        zeroLimit.modelContextLimit = 0
        cases.push({ label: "zero model limit", state: zeroLimit, config: makeConfig("event-gated") })

        for (const testCase of cases) {
            testCase.state.isNewTurnThisStep = true
            const messages = inLoopMessages()
            insertManagementContext(testCase.state, testCase.config, noopLogger, messages)
            assert.doesNotMatch(
                collectInjectedText(messages),
                STATUS,
                `${testCase.label}: no status`,
            )
        }
    })
})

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
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, STATUS, "status injected on the crossing step")
        // Pass 2b: the management-entry imperative moved to the standalone directive; the
        // management-tier STATUS is now a plain bracket. The latch (asserted below) is the
        // evidence the management-tier branch fired on the crossing.
        assert.doesNotMatch(
            injected,
            /At a natural pause/,
            "no embedded entry imperative in the status (moved to the directive)",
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
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, STATUS, "status injected on critical crossing")
        assert.match(injected, /approaching the model input limit/, "near-limit (critical) notice fires")
        assert.match(injected, /before model input limit/, "remaining suffix names the protected boundary")
        assert.doesNotMatch(injected, /before compaction/, "retired compaction suffix absent")
        assert.equal(state.contextAwareness.criticalShown, true, "critical latch set")
    })

    it("advisory crossing fires the advisory notice under event-gated", () => {
        const state = makeActivatedState(880_000) // 88%
        const cfg = makeConfig("event-gated")
        cfg.contextAwareness.thresholds.advisory = 85 // enable advisory
        const messages = inLoopMessages()
        insertManagementContext(state, cfg, noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, STATUS, "status injected on advisory crossing")
        assert.match(injected, /advisory threshold/, "advisory notice fires")
        // BLOCK 26 — the figure keeps its single home in the status prefix rather than being
        // restated by a second sentence on a different denominator.
        assert.match(
            injected,
            /~120\.0K before model input limit/,
            "advisory notice still carries remaining capacity, at its one home",
        )
        assert.ok(!injected.includes("Remaining before"), "the duplicate sentence is gone")
        assert.doesNotMatch(injected, /before compaction/, "retired compaction suffix absent")
    })

    it("latch integrity: a suppressed sub-threshold step does NOT consume the management-phase latch", () => {
        const state = makeActivatedState(200_000) // 20% — suppressed
        // Step 1: plain in-loop, suppressed. Must not call buildContextStatus / set latches.
        const m1 = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, m1)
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
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, m2)
        // Pass 2b: the management-tier branch still fires (latch flips) after a suppressed step;
        // the status is a plain bracket (the entry imperative is in the directive).
        assert.match(collectInjectedText(m2), STATUS, "status injected after the suppressed step")
        assert.equal(
            state.contextAwareness.managementPhaseShown,
            true,
            "management-tier latch consumed on the crossing step (the branch fired)",
        )
    })

    it("already-shown management-phase: subsequent above-threshold non-op step is suppressed (D2)", () => {
        const state = makeActivatedState(920_000) // 92%
        state.contextAwareness.managementPhaseActive = true
        state.contextAwareness.managementPhaseShown = true // already shown this crossing
        state.managementListInitialized = true
        // not entry, no op, no cooldown → crossing false (already shown) → suppressed
        const messages = inLoopMessages()
        const logger = captureLogger()
        insertManagementContext(state, makeConfig("event-gated"), logger, messages)
        // DISPOSITION (CP-ctx-047 §3.4) - full rationale at the S85 test above. D2's property is
        // NOT superseded: once the management-tier notice has shown, the event-gated path must
        // not re-fire. Only its OBSERVATION broke, because §3.4 routes the carrier's own figure
        // into U1 too, and this tier's "notice" is a plain bracket indistinguishable from it.
        // Observing the path preserves D2 exactly.
        assert.equal(
            logger.entries.some((e: any) => e.message === "Context status injected"),
            false,
            "D2 preserved: no event-path re-injection once the notice has shown",
        )
        assert.match(
            collectInjectedText([messages[2]]),
            STATUS,
            "§3.4: the carrier still renders its figure every management step",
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
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, STATUS, "status injected on critical entry")
        assert.match(injected, /approaching the model input limit/, "critical notice fires")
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
        const logger = captureLogger()
        insertManagementContext(state, makeConfig("event-gated"), logger, messages)
        // DISPOSITION (CP-ctx-047 §3.4) - full rationale at the S85 test above. H1's property is
        // NOT superseded: a flat-OR predicate would re-inject here every step at >=critical, and
        // branch-priority must not. That is a property of the EVENT PREDICATE, which §3.4 does
        // not touch - so it is observed at the path, where it remains fully discriminating.
        assert.equal(
            logger.entries.some((e: any) => e.message === "Context status injected"),
            false,
            "H1 preserved: branch-priority keeps the event path silent once criticalShown",
        )
        assert.match(
            collectInjectedText([messages[2]]),
            STATUS,
            "§3.4: the carrier still renders its figure every management step",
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
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, STATUS, "status injected on settle-down")
        // Pass 2b: the management-tier branch fires (latch flips) on settle-down; status is a
        // plain bracket (imperative → directive).
        assert.doesNotMatch(injected, /At a natural pause/, "no embedded entry imperative in status")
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
        state.managementListInitialized = false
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
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        // CP-ctx-047 step 6: the pairing is what this test is for — under an event-gated config the
        // figure rides only on events, and entry is an event, so the figure and the management
        // carrier must arrive TOGETHER. The list was simply how the carrier's presence was
        // observed. It is now observed by the phase indicator, which is durable carrier content
        // and, unlike the 3.5 footer, is present whether or not the population is empty — and this
        // fixture's population is NOT empty, since it seeds an eligible `read` output.
        //
        // NOT `<context-topology>`: that block is pre-rendered by the TRANSFORM and passed to
        // `insertManagementContext` as its last argument, so this four-argument call never
        // renders one.
        assert.match(injected, STATUS, "status accompanies the management carrier at entry")
        assert.match(injected, /MANAGEMENT PHASE/, "the management carrier rode at entry")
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

    it("#3: isNewTurnThisStep tracks turn changes and self-resets (unconditional)", async () => {
        const state = createSessionState()
        state.sessionId = "ses_test"
        state.contextAwareness.activated = true
        state.lastUserMessageId = "u0" // a prior turn was already observed (avoid the first-observed L1 edge)
        // modelContextLimit undefined → updateContextUsage no-ops.
        const handler = driver(state)

        await handler({}, { messages: [makeUserMessage("u1"), makeAssistantMessage("a1")] })
        assert.equal(state.isNewTurnThisStep, true, "new user message → true")

        await handler({}, { messages: [makeUserMessage("u1"), makeAssistantMessage("a2")] })
        assert.equal(state.isNewTurnThisStep, false, "same user message → self-resets to false")

        await handler({}, { messages: [makeUserMessage("u2"), makeAssistantMessage("a3")] })
        assert.equal(state.isNewTurnThisStep, true, "another new user message → true")
    })

    it("CP-042: new-user admission alone never arms Tier 2", async () => {
        const state = createSessionState()
        state.sessionId = "ses_test"
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.lastUserMessageId = "u0"
        state.lastManagementSucceeded = true
        const handler = driver(state)

        await handler({}, { messages: [makeUserMessage("u1"), makeAssistantMessage("a1")] })

        assert.equal(state.isNewTurnThisStep, true)
        assert.equal(state.turnBoundaryExit, false)
        assert.equal(state.turnBoundaryGeneration, null)
        assert.equal(state.turnBoundaryVoluntary, false)
        assert.equal(state.lastObservedTerminalAssistantId, "a1")
    })

    async function runSameTransformOverflowApply(
        plannedDelta: number,
        options: {
            withholdableCandidate?: boolean
            phaseReason?: "optimization-checkpoint" | "capacity-threshold"
            terminalTokens?: number
            finish?: "stop" | "tool-calls"
        } = {},
    ) {
        const terminalTokens = options.terminalTokens ?? 890_000
        const state = createSessionState()
        state.sessionId = "ses_test"
        state.agentName = "test-agent"
        const identity = { providerId: "anthropic", modelId: "claude-test", apiModelId: null }
        establishTestOrdinaryEpoch(state, identity)
        state.modelLimitsFor = identity
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseActiveLastStep = true
        state.phaseReason = options.phaseReason ?? "optimization-checkpoint"
        state.modelContextLimit = 1_000_000
        state.modelInputLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.lastUserMessageId = "u-current"
        stageOperation(state, {
            tool: "prune",
            callIDs: ["call-relief"],
            plannedDelta,
            origins: new Map(),
        })

        const earlierParts = [
            makeToolPart("call-relief", "read", "relief output ".repeat(1_000)),
        ]
        if (options.withholdableCandidate) {
            earlierParts.push(makeToolPart("call-withhold", "read", bigOutput(5_000)))
        }
        const earlier = makeAssistantMessage("a-001", earlierParts)
        const terminal = makeAssistantWithTokens("a-002", terminalTokens)
        terminal.info.providerID = identity.providerId
        terminal.info.modelID = identity.modelId
        terminal.info.finish = options.finish ?? "stop"
        terminal.info.tokens.reasoning = 120_000
        const current = makeUserMessage("u-current")
        // The factor above only reaches a CLAUDE route; the default `test/test-model` resolves
        // `bytelen` whatever the factor is. `resolveOverflowCounterIdentity` reads the LAST user
        // message, so this is the one that decides the projection's arithmetic.
        current.info.model = { providerID: "anthropic", modelID: "claude-test" }
        const messages = [makeUserMessage("u-old"), earlier, terminal, current]
        establishTestAcceptedReading(state, terminal)
        const config = makeConfig("event-gated")
        config.compactionAuto = false
        config.contextAwareness.stepProtection = 0
        // CP-ctx-058 L5a fixes 3 B8 — KEEP THIS FIXTURE'S CURRENCIES COMPATIBLE.
        //
        // These CP-042 cases are about PHASE LIFECYCLE GIVEN RELIEF — "queue applied", "phase
        // closes", "D-close flaps". They are not about accounting compatibility. The default
        // `test/test-model` route is an unrecognized non-Claude one, so its projection resolves
        // `bytelen` while this fixture's queue is valued in unscaled LEGACY (no epoch); B8's gate
        // now correctly REFUSES to auto-apply a legacy-valued queue against a bytes projection,
        // which is the defect it exists to close — and it would silently turn every case below
        // into a no-relief case, leaving them asserting a phase contract they no longer reach.
        //
        // So the route is made compatible rather than the assertions relaxed: an Anthropic model
        // at factor 1 resolves the plain `claude2` kind, which IS unscaled legacy arithmetic, so
        // E and P agree and the queue applies exactly as these cases intend. The retention
        // behaviour itself is pinned separately by the B8 matrix in `cp058-l5a-fixes.test.ts`.
        config.contextAwareness.overflowProtection.anthropicTokenFactor = 1
        const logger = captureLogger()
        logger.saveContext = async () => {}
        const sessions = new Map<string, any>([[state.sessionId, state]])
        const handler = createChatMessageTransformHandler({}, sessions, logger, config)

        await handler({}, { messages })

        return { state, logger, messages, handler }
    }

    it("CP-042 family 3: admitted V plus insufficient relief and no candidate stays open without false discard", async () => {
        const { nativeResetFloor } = await import("./native-reset-floor-fixture")
        const actual = await nativeResetFloor(17000, { reset: false, managementThreshold: 90,
            initialTotal: 18200, excludeReads: true })
        const { state } = actual

        assert.equal(state.outputAuthority.outputs.revisions.call_read.revisions.at(-1)!.representation.kind, "prune", "queue applied")
        assert.ok(state.stats.totalManageTokens > 0, "Native receipt earns actual, not guessed, relief")
        assert.equal(state.stagedOps.length, 0)
        assert.equal(state.phaseHadManagementTool, true)
        assert.equal(state.lastManagementSucceeded, false, "overflow apply does not grant Tier-3 tool success")
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
        assert.equal(state.overflowEventThisStep, true)
        assert.equal(state.lastOverflowProjection?.withheldCount, 0)
        assert.equal(state.lastOverflowProjection?.eligibleCount, 0)
        // R47 retires v1's O-writeback D===P, not the phase/authority assertions.
        // Native D/N/P use distinct qualified bases (the M2a/C14 witnesses).
        assert.equal(
            state.contextAwareness.managementPhaseActive,
            true,
            "post-overflow canonical D invokes the shared PATH-A stay-open transition",
        )
        assert.equal(state.cooldownPending, false)
        assert.equal(state.lastExitTier, null)
        assert.equal(state.turnBoundaryVoluntary, false)
        assert.equal(state.turnBoundaryGeneration, null)
        assert.equal(state.turnBoundaryExit, false)
        assert.doesNotMatch(
            actual.text,
            /queued operation\(s\) were discarded|Management phase (?:closed|complete)/,
            "applied queue was never misreported as discarded",
        )
        // The old host's PATH-A/Tier-2 log strings are not Native producers.
    })

    it("CP-042 family 3: admitted V plus insufficient relief and successful withholding stays open", async () => {
        const { nativeResetFloor } = await import("./native-reset-floor-fixture")
        const actual = await nativeResetFloor(17000, { reset: false, managementThreshold: 90, initialTotal: 18200 })
        const { state } = actual

        assert.equal(state.outputAuthority.outputs.revisions.call_read.revisions.at(-1)!.representation.kind, "prune")
        assert.equal(state.stagedOps.length, 0)
        assert.equal(state.phaseHadManagementTool, true)
        assert.equal(state.lastManagementSucceeded, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
        assert.equal(state.overflowEventThisStep, true)
        assert.ok((state.lastOverflowProjection?.withheldCount ?? 0) >= 1)
        assert.equal(state.overflowWithheldCallIds.has("call_spare"), true)
        // Current Native accounting does not install legacy O as D.
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.cooldownPending, false)
        assert.equal(state.lastExitTier, null)
        assert.equal(state.turnBoundaryExit, false)
        assert.equal(state.turnBoundaryGeneration, null)
        assert.doesNotMatch(
            actual.text,
            /queued operation\(s\) were discarded|Management phase (?:closed|complete)/,
        )
    })

    it("CP-042: sufficient same-transform queue relief resolves post-overflow A,!Q and closes", async () => {
        const { state, logger, messages } = await runSameTransformOverflowApply(120_000)

        assert.equal(state.outputAuthority.outputs.revisions["call-relief"].revisions.at(-1).representation.kind, "prune")
        assert.equal(state.stats.totalManageTokens, 120_000)
        assert.equal(state.stagedOps.length, 0)
        assert.equal(state.contextAwareness.managementPhaseActive, false)
        assert.ok(
            logger.entries.some(
                (entry: any) => entry.message === "Tier-2 post-overflow disposition resolved",
            ),
        )
        assert.doesNotMatch(collectInjectedText(messages), /queued operation\(s\) were discarded/)
    })

    it("CP-ctx-073: autonomous relief does not arm explicit completion on the following step", async () => {
        // R47: real Core queue/proof and later bound usage. All policy assertions
        // remain in this named witness; its credit is actual, not plannedDelta.
        const { nativeAutonomousPhase } = await import("./native-autonomous-phase-fixture")
        await nativeAutonomousPhase()
    })

    it("CP-042 watchpoint: capacity D-close flaps into re-entry while O-hold does not", async () => {
        const closed = await runSameTransformOverflowApply(120_000, {
            phaseReason: "capacity-threshold",
            terminalTokens: 890_000,
        })
        assert.equal(closed.state.contextAwareness.managementPhaseActive, false)
        assert.equal(closed.state.contextAwareness.managementCycleCount, 1)
        assert.equal(closed.state.capacityManagementOccurred, true)
        assert.equal(closed.state.resetNoticeShown, false, "E.12 becomes eligible after close")

        const reentryReading = makeAssistantWithTokens("a-003", 920_000)
        reentryReading.info.providerID = "anthropic"
        reentryReading.info.modelID = "claude-test"
        reentryReading.info.finish = "tool-calls"
        closed.messages.push(reentryReading)
        await closed.handler({}, { messages: closed.messages })
        assert.equal(closed.state.contextAwareness.managementPhaseActive, true, "raw D re-enters")
        assert.equal(closed.state.contextAwareness.managementCycleCount, 1)
        assert.equal(closed.state.capacityManagementOccurred, true)
        assert.equal(closed.state.resetNoticeShown, true, "re-entry surfaces E.12 eligibility")
        assert.equal(closed.state.accumulationAnchor, 920_000, "entry re-anchors to ordinary D")

        const held = await runSameTransformOverflowApply(10_000, {
            phaseReason: "capacity-threshold",
            terminalTokens: 920_000,
        })
        assert.equal(held.state.contextAwareness.managementPhaseActive, true)
        assert.equal(held.state.contextAwareness.managementCycleCount, 0)
        // CP-036 R-4 — these two flipped, and the flip IS the repair.
        //
        // This is the pinned-phase case: a nonempty overflow queue applied (10K of relief),
        // but the relief was insufficient, so the phase HOLDS and never exits. Under the old
        // exit-time recording these read false — evidence could only be set when a phase
        // closed, so management applied inside a phase that never closes could never establish
        // eligibility. That is R-4 stated exactly, and this assertion pinned it.
        //
        // Evidence now records at the qualifying apply (§4.2), so the pinned phase becomes
        // eligible immediately; and because the phase is still ACTIVE, that is also a
        // presentation event, so E.12 surfaces here rather than never. The phase-flap
        // behaviour this test exists to watch is unchanged — cycle count and phase state
        // above are untouched.
        assert.equal(held.state.capacityManagementOccurred, true)
        assert.equal(held.state.resetNoticeShown, true)
        assert.equal(held.state.cooldownPending, false)
    })

    it("L1: first observed turn of an ACTIVATED restored session is a status turn-start", async () => {
        const state = createSessionState()
        state.sessionId = "ses_test"
        state.contextAwareness.activated = true // restored as activated
        // lastUserMessageId stays null (NOT restored across compaction); modelContextLimit undefined.
        const handler = driver(state)
        await handler({}, { messages: [makeUserMessage("u1"), makeAssistantMessage("a1")] })
        assert.equal(
            state.isNewTurnThisStep,
            true,
            "first restored turn flagged as turn-start for status (L1)",
        )
    })

    it("L1: first turn of a fresh NON-activated session is NOT a turn-start (no pre-activation status)", async () => {
        const state = createSessionState()
        state.sessionId = "ses_test"
        state.contextAwareness.activated = false
        const handler = driver(state)
        await handler({}, { messages: [makeUserMessage("u1"), makeAssistantMessage("a1")] })
        assert.equal(
            state.isNewTurnThisStep,
            false,
            "fresh first turn is not a turn-start until activated",
        )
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

    it("detects execute-management as a management tool step", async () => {
        const state = createSessionState()
        state.sessionId = "ses_test"
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        const handler = driver(state)

        await handler(
            {},
            {
                messages: [
                    makeUserMessage("u1"),
                    makeAssistantMessage("a1", [
                        makeToolPart("call-exec", "execute-management", "done"),
                    ]),
                ],
            },
        )

        assert.equal(state.lastStepHadManagementTool, true)
    })
})

// ================================================================
// CP-ICM-model-input-limit Phase 2: warning emission + display-boundary retarget.
// These drive the real transform handler so warnings are emitted through
// sendIgnoredMessage (ignored:true/noReply:true), not model-context injection.
// ================================================================
describe("hooks: overflow warning emission and input-boundary display retarget", () => {
    function fakeLogger(): any {
        const l: any = { debug() {}, info() {}, warn() {}, error() {}, async saveContext() {} }
        l.forSession = () => l
        return l
    }
    function warningState(tokens = 48_000, limit = 50_000): any {
        const state = createSessionState()
        state.sessionId = "ses_test"
        state.contextAwareness.activated = true
        state.modelContextLimit = limit
        state.modelInputLimit = limit
        state.contextAwareness.usableCapacity = limit
        state.contextAwareness.lastTokenCount = tokens
        state.contextAwareness.lastUsagePct = Math.round((tokens / limit) * 100)
        state.resolvedMode = "optimize"
        state.lastUserMessageId = "u1"
        state.accumulationAnchor = tokens
        return state
    }
    function quietConfig(): any {
        const c = makeConfig("event-gated")
        c.compactionAuto = false
        c.contextAwareness.thresholds = { advisory: 0, managementPhase: 0, critical: 0 }
        return c
    }
    function promptTexts(prompts: any[]): string[] {
        return prompts.map((p) => p.body.parts[0].text)
    }
    async function runTransform(state: any, config: any, messages: any[]): Promise<any[]> {
        const { client, prompts } = fakePromptClient()
        const sessions = new Map<string, any>([["ses_test", state]])
        await createChatMessageTransformHandler(client, sessions, fakeLogger(), config)(
            {},
            { messages },
        )
        return prompts
    }

    it("no accepted batch: excluded reads produce no overflow directive, after-floor capture or overflow-owned phase", async () => {
        // CP074 §2.9: no accepted batch means no owner directive. The old ignored-user
        // warning carrier is retired. Native/Core's late-none + visible provider-error
        // termination remains an OWED execution witness, not proved by this component test.
        const { createA3Fixture } = await import("./host-v2-a3-phaseb-fixture")
        for (const pressure of [false, true]) {
            const h = await createA3Fixture({ carrier: "allow", initialTotal: pressure ? 48000 : 20000,
                model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
                change(config) { config.contextAwareness.overflowProtection.excludedTools = ["read"] } })
            try {
                h.window(pressure ? 50000 : 1000000)
                const first = await h.prepare("msg_no_batch", 0, { finish: false })
                assert.equal(h.services.accounting.getFrame(h.sid)!.counter.kind, "o200kBaseLiteral")
                assert.equal(first.projection.overTrigger, pressure, "matched under-trigger / over-trigger requests")
                assert.equal(h.state().stagedOps.length, 0)
                const records = h.core.drive.snapshot().entries
                const result = await h.floor(first)
                assert.equal(result.floor.accepted, "none", "actual Core accepted no recovery batch")
                const after = await h.prepare("msg_no_batch", 0, { promote: false })
                assert.deepEqual(h.core.drive.snapshot().entries, records)
                assert.equal(h.services.floorFacts(h.sid), undefined)
                assert.equal(h.calls.afterFloor, 0)
                assert.equal(h.state().overflowEventThisStep, false)
                assert.notEqual(h.state().phaseReason, "overflow", "ordinary capacity policy is a separate entry path")
                assert.equal(h.state().overflowWithheldCallIds.size, 0)
                assert.doesNotMatch([...after.tail, ...h.writes.map((write) => write.text)].join("\n"), /OVERFLOW-THRESHOLD/)
            } finally { await h.close() }
        }
    })

    it("does not emit a false overflow warning for a huge PNG data URL in an otherwise-safe request", async () => {
        const state = warningState(32_000)
        const config = quietConfig()
        const imageUser = makeUserMessage("u-image")
        imageUser.parts.push({
            type: "file",
            mime: "image/png",
            filename: "large.png",
            url: `data:image/png;base64,${"QUJD".repeat(125_000)}`,
        })
        const prompts = await runTransform(state, config, [
            makeUserMessage("u-old"),
            makeAssistantWithTokens("a-anchor", 32_000),
            imageUser,
        ])

        assert.deepEqual(prompts, [])
        assert.equal(state.contextAwareness.managementPhaseActive, false)
    })

    it("emits the compaction-on warning once per session, and never when compactionAuto is false", async () => {
        const config = makeConfig("event-gated")
        config.contextAwareness.thresholds = { advisory: 0, managementPhase: 0, critical: 0 }
        const state = warningState(20_000)
        const { client, prompts } = fakePromptClient()
        const sessions = new Map<string, any>([["ses_test", state]])
        const handler = createChatMessageTransformHandler(client, sessions, fakeLogger(), config)

        await handler({}, { messages: [makeUserMessage("u1"), makeAssistantWithTokens("a1", 20_000)] })
        await handler({}, { messages: [makeUserMessage("u1"), makeAssistantWithTokens("a2", 20_000)] })
        await handler(
            {},
            {
                // CP-ctx-068 R3 step 1: a COMPLETED compaction - the compaction user message,
                // then the finished summary naming it as parent.
                messages: [
                    makeUserMessage("u1"),
                    {
                        info: {
                            id: "compaction-1",
                            sessionID: "ses_test",
                            role: "user",
                            time: { created: Date.now() + 500 },
                            agent: "build",
                            model: { providerID: "test", modelID: "test-model" },
                        },
                        parts: [{ id: "compaction-1_p", type: "compaction", auto: true }],
                    },
                    {
                        info: {
                            id: "summary-1",
                            sessionID: "ses_test",
                            role: "assistant",
                            summary: true,
                            finish: "stop",
                            parentID: "compaction-1",
                            time: { created: Date.now() + 1_000 },
                        },
                        parts: [],
                    },
                ],
            },
        )

        assert.deepEqual(promptTexts(prompts), [WARNING_COMPACTION_ON])
        assert.equal(state.compactionMisconfigWarned, true, "one-shot flag survives compaction")

        const offConfig = quietConfig()
        const offPrompts = await runTransform(warningState(20_000), offConfig, [
            makeUserMessage("u1"),
            makeAssistantWithTokens("a1", 20_000),
        ])
        assert.deepEqual(offPrompts, [], "explicit compactionAuto=false suppresses degraded-mode warning")
    })

    it("runs overflow preflight accounting when contextAwareness is disabled", async () => {
        const { createA3Fixture, tool } = await import("./host-v2-a3-phaseb-fixture")
        const h = await createA3Fixture({ carrier: "allow", initialTotal: 48000,
            model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
            change(config) { config.contextAwareness.enabled = false } })
        try {
        h.window(50000)
        const raw = bigOutput(8_000)
        await h.complete("msg_overflow_only", undefined, [tool("call_read_overflow", raw)])
        const before = await h.prepare("msg_overflow_only_request", 0, { finish: false })
        assert.equal(before.projection.overTrigger, true)
        assert.equal((await h.floor(before)).floor.accepted, "commit")
        const after = await h.prepare("msg_overflow_only_request", 0, { promote: false, finish: false })
        const state = h.state()
        assert.notEqual(state.contextAwareness.lastTokenCount, null, "preflight seeded base tokens")
        assert.equal(state.overflowWithheldCallIds.has("call_read_overflow"), true)
        const shown: any = after.event.messages.flatMap((message) => message.content)
            .find((part) => part.type === "tool-result" && part.id === "call_read_overflow")
        assert.equal(shown?.result.type, "text", "the actual host converter presents a text tool result")
        assert.match(shown.result.value, /ICM withheld this tool output/)
        const original: any = (await h.context.bodies(h.sid, ["msg_overflow_only" as any], { presented: false }))[0]
        assert.equal(original.content[0].state.content[0].text, raw, "projection leaves the original raw part untouched")
        assert.equal(state.phaseReason, "overflow")
        assert.notEqual(state.ordinaryCounterEpoch, null, "overflow-only establishes queue currency")
        assert.notEqual(state.ordinaryReadingIdentity, null)
        } finally { await h.close() }
    })

    it("establishes overflow-only queue currency without running ordinary phase logic", async () => {
        const state = createSessionState()
        state.sessionId = "ses_test"
        state.modelContextLimit = 50_000
        state.modelInputLimit = 50_000
        state.resolvedMode = "optimize"
        state.lastUserMessageId = "u1"
        const config = quietConfig()
        config.contextAwareness.enabled = false
        const assistant = makeAssistantWithTokens("a1", 10_000)
        assistant.info.providerID = "test"
        assistant.info.modelID = "test-model"
        const beforeAccumulation = {
            counter: state.accumulationCounter,
            anchor: state.accumulationAnchor,
            checkpointEpoch: state.checkpointEpoch,
        }

        await runTransform(state, config, [makeUserMessage("u1"), assistant])

        assert.notEqual(state.ordinaryCounterEpoch, null)
        assert.deepEqual(state.ordinaryReadingIdentity, {
            providerId: "test",
            modelId: "test-model",
            apiModelId: null,
        })
        assert.deepEqual(
            {
                counter: state.accumulationCounter,
                anchor: state.accumulationAnchor,
                checkpointEpoch: state.checkpointEpoch,
            },
            beforeAccumulation,
        )
        assert.equal(state.contextAwareness.managementPhaseActive, false)
    })

    it("retires old-currency local state on an overflow-only accepted-reading transition", async () => {
        const state = createSessionState()
        state.sessionId = "ses_test"
        state.modelContextLimit = 50_000
        state.modelInputLimit = 50_000
        state.resolvedMode = "optimize"
        state.lastUserMessageId = "u1"
        state.currentStep = 1
        const modelA = { providerId: "test", modelId: "model-a", apiModelId: null }
        const modelB = { providerId: "test", modelId: "model-b", apiModelId: null }
        state.ordinaryCounterEpoch = buildOrdinaryCounterEpoch(modelA)
        state.ordinaryReadingIdentity = modelA
        state.modelLimitsFor = modelB
        state.stats.counterEpoch = state.ordinaryCounterEpoch!
        state.contextAwareness.postManagementBaseline = {
            active: true,
            baselineCount: 11_000,
            baselineUsagePct: 22,
            anchorMessageId: "a-old",
            anchorCreatedAt: 1,
            overflowReasoningCarry: 321,
        }
        state.contextAwareness.overflowReasoningCarry = 321
        state.accumulationCounter = 900
        state.accumulationAnchor = 10_100
        state.accumulationNeedsDerive = true
        state.accumulationAnchorNeedsReset = false
        const config = quietConfig()
        config.contextAwareness.enabled = false
        const user = makeUserMessage("u1")
        user.info.model = { providerID: "test", modelID: "model-b" }
        const assistant = makeAssistantWithTokens("b1", 12_000)
        assistant.info.providerID = "test"
        assistant.info.modelID = "model-b"
        assistant.info.tokens.reasoning = 222

        await runTransform(state, config, [user, assistant])

        assert.equal(state.ordinaryCounterEpoch, buildOrdinaryCounterEpoch(modelB))
        assert.deepEqual(state.ordinaryReadingIdentity, modelB)
        assert.equal(state.contextAwareness.postManagementBaseline, null)
        assert.equal(state.contextAwareness.overflowReasoningCarry, 222)
        assert.equal(state.accumulationCounter, 0)
        assert.equal(state.accumulationAnchor, undefined)
        assert.equal(state.accumulationNeedsDerive, false)
        assert.equal(state.accumulationAnchorNeedsReset, true)
        assert.equal(state.contextAwareness.managementPhaseActive, false)
    })

    it("status remaining counts to modelInputLimit in compaction-off mode, not usableCapacity", () => {
        const state = createSessionState()
        state.contextAwareness.activated = true
        state.modelContextLimit = 400_000
        state.modelInputLimit = 258_400
        state.contextAwareness.usableCapacity = 238_400
        state.contextAwareness.lastTokenCount = 84_221
        state.contextAwareness.lastTokenCountProvenance = "measured"
        state.contextAwareness.lastUsagePct = 33
        state.resolvedMode = "optimize"
        state.isNewTurnThisStep = true
        const config = makeConfig("event-gated")
        config.compactionAuto = false
        const messages = inLoopMessages()

        insertManagementContext(state, config, noopLogger, messages)
        const injected = collectInjectedText(messages)

        assert.match(injected, /84\.2K\/258\.4K tokens \(33%\)/, "status denominator is the input ceiling")
        assert.match(injected, /~174\.2K before model input limit/, "remaining counts to 258400")
        assert.doesNotMatch(injected, /~154(?:\.2)?K before model input limit/, "remaining no longer counts to usableCapacity")
        assert.doesNotMatch(injected, /before compaction/, "retired compaction suffix absent")
    })
})

// ================================================================
// CLI management status events in the REAL transform pipeline (audit M1/M2).
// These drive createChatMessageTransformHandler with model limits + assistant token
// data so updateContextUsage actually runs — exercising the real ordering that the
// direct insertManagementContext unit tests bypassed.
// ================================================================
describe("hooks: CLI management status events in the real transform (audit M1/M2)", () => {
    function fakeLogger(): any {
        const l: any = { debug() {}, info() {}, warn() {}, error() {}, async saveContext() {} }
        l.forSession = () => l
        return l
    }
    function cfg(): any {
        const c = makeConfig("event-gated")
        return c
    }
    /**
     * AUDIT S6 - the capturing twin of `fakeLogger` above, `saveContext` INCLUDED. The transform
     * calls that method, and the module-level `captureLogger` does not define it, so borrowing it
     * here would change what the driver exercises rather than only what it records.
     */
    function capturingLogger(): any {
        const entries: { level: string; message: string; data?: any }[] = []
        const l: any = {
            entries,
            debug(message: string, data?: any) { entries.push({ level: "debug", message, data }) },
            info(message: string, data?: any) { entries.push({ level: "info", message, data }) },
            warn(message: string, data?: any) { entries.push({ level: "warn", message, data }) },
            error(message: string, data?: any) { entries.push({ level: "error", message, data }) },
            async saveContext() {},
        }
        l.forSession = () => l
        return l
    }
    /**
     * The logger is a PARAMETER so a caller can observe the injection PATH, not just its
     * after-state. Building one internally left every test here able to see only the flags - and
     * §3.4 had already made the output proxy blind by routing the carrier's own figure into U1, so
     * a `[context:` match no longer separates an injected status from a carrier figure.
     * `Context status injected` (`inject.ts:1575`) is logged on exactly one side of that branch,
     * which is why the PATH is what the M1 pair has to observe.
     */
    function driver(state: any, logger: any = fakeLogger()): any {
        const sessions = new Map<string, any>([[state.sessionId, state]])
        return createChatMessageTransformHandler({}, sessions, logger, cfg())
    }
    // user + assistant carrying token data → updateContextUsage runs; count=200K = 20% (sub-threshold)
    function tokenMessages(userId: string): any[] {
        const aId = "a_" + userId
        return [
            makeUserMessage(userId),
            {
                info: {
                    id: aId,
                    sessionID: "ses_test",
                    role: "assistant",
                    time: { created: Date.now() },
                    tokens: { input: 199_900, output: 100, cache: { read: 0, write: 0 } },
                },
                parts: [
                    {
                        type: "text",
                        text: "ok",
                        id: aId + "_p",
                        messageID: aId,
                        sessionID: "ses_test",
                    },
                ],
            },
        ]
    }
    // Mid-management-phase state (already entered; list already shown). accumulationAnchor
    // pre-seeded so updateContextUsage does not mark persistence (no disk write in tests).
    function midPhaseState(): any {
        const state = createSessionState()
        state.sessionId = "ses_test"
        state.contextAwareness.activated = true
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseActiveLastStep = true // already in phase (NOT entry next step)
        state.managementListInitialized = true // list already injected this phase
        state.phaseReason = "capacity-threshold"
        state.contextAwareness.lastTokenCount = 200_000
        state.contextAwareness.lastUsagePct = 20
        state.accumulationAnchor = 200_000
        // Seed lastUserMessageId = the tokenMessages user id so the transform sees neither a turn
        // change nor the L1 first-observed-turn edge → isNewTurnThisStep stays false, isolating the
        // CLI-management status flag (managementStatusDueThisStep) as the injection driver under test.
        state.lastUserMessageId = "u1"
        return state
    }

    it("M1: promote status survives updateContextUsage clearing cliManagementOccurredLastStep", async () => {
        // R47: exercise the actual Native consumer, not a copy of v1's post-inject
        // cleanup. As in the original test, the completed CLI hook's two flags
        // are inputs; this does not claim Native CLI authorization was tested.
        const { createA3Fixture, texts } = await import("./host-v2-a3-phaseb-fixture")
        const h = await createA3Fixture({ carrier: "allow" })
        try {
        await h.prepare("msg_cli_status_warm")
        const state = h.state()
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseActiveLastStep = true
        state.contextAwareness.managementPhaseShown = true
        state.phaseReason = "capacity-threshold"
        // Simulate the promote command handler having run in the prior hook:
        state.cliManagementOccurredLastStep = true // sunset-reset (updateContextUsage consumes it)
        state.managementStatusDueThisStep = true // status (the audit M1 fix)
        const current = await h.prepare("msg_cli_status")
        const injected = texts(current.event.tail ?? []).join("\n")
        // AUDIT S6 EXTENDED: the audit named the NEGATIVE's assertions as non-discriminating. The
        // positive's were too, and for the reason §3.4 gives - `midPhaseState` sets the phase
        // ACTIVE, so `carrierTakesFigure` holds and `inject.ts:1581`'s else-branch puts a figure on
        // the carrier even when no status is injected. `[context:` therefore matches in BOTH
        // worlds, so this match alone proved nothing about the promote event.
        // ORDER IS DELIBERATE, as in the regression below: the OLD output proxy runs first and the
        // discriminator last, so a mutation suppressing status injection shows the proxy PASSING
        // while only the path check fails - the blindness, demonstrated rather than asserted.
        assert.match(
            injected,
            STATUS,
            "a figure is present - but see below: on a management step the CARRIER supplies one",
        )
        assert.ok(
            h.logs.some((e) => e.message === "Context status injected"),
            "status injection must actually run for the promote event",
        )
        assert.equal(
            state.cliManagementOccurredLastStep,
            false,
            "sunset flag consumed by updateContextUsage (before inject) — why a separate status flag is needed",
        )
        assert.equal(state.managementStatusDueThisStep, false, "status flag consumed after inject")
        } finally { await h.close() }
    })

    it("M1 regression: cliManagementOccurredLastStep ALONE no longer carries status in the real pipeline", async () => {
        const state = midPhaseState()
        state.cliManagementOccurredLastStep = true
        // managementStatusDueThisStep stays false → proves the old single-flag path was silent
        const out = { messages: tokenMessages("u1") }
        const logger = capturingLogger()
        await driver(state, logger)({}, out)
        // DISPOSITION (CP-ctx-047 §3.4), CORRECTED BY AUDIT S6. The previous note claimed
        // asserting on the flags was "stronger than the output proxy it replaces". It is not:
        // BOTH flags read false after the positive case too - `updateContextUsage` consumes the
        // sunset flag before inject, and the status flag is consumed after inject - so these two
        // assertions PASS IDENTICALLY whether or not status was injected. They observe cleanup,
        // which is invariant across the very branch this test exists to discriminate.
        //
        // The subject really is the FLAG path, but the observable that separates the branches is
        // neither the flags nor the output: §3.4 routes the carrier's own figure into U1, so
        // `[context:` matches in both worlds. `Context status injected` is logged on exactly one
        // side of `inject.ts:1570`'s if/else, so the PATH is what discriminates.
        //
        // ORDER IS DELIBERATE: the cleanup assertions run FIRST and the discriminator LAST, so a
        // mutation that breaks the gating demonstrates the finding rather than merely failing -
        // the two flag checks PASS and only the path check fails, which is precisely the blindness
        // the audit identified.
        assert.equal(
            state.cliManagementOccurredLastStep,
            false,
            "sunset flag consumed by updateContextUsage before inject",
        )
        assert.equal(
            state.managementStatusDueThisStep,
            false,
            "cleanup contract: no status trigger was raised or consumed",
        )
        assert.ok(
            !logger.entries.some((e: any) => e.message === "Context status injected"),
            "M1: the old single-flag path must not reach the status-injection branch",
        )
    })

    it("M2: icm-cmd reset → next transform injects status AND the reset manageable-items list", async () => {
        const { createA3Fixture, tool, texts } = await import("./host-v2-a3-phaseb-fixture")
        const { createPruneTool } = await import("../lib/tools/prune")
        const { createIcmV2CommandServices } = await import("../lib/host/v2/command-services")
        const { appendNativeShellReset } = await import("../lib/host/v2/reset")
        const h = await createA3Fixture({ carrier: "allow", initialTotal: 18200,
            model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
            change(config) { config.contextAwareness.thresholds.managementPhase = 90 } })
        try {
        h.window(20000)
        await h.prepare("msg_cli_reset_warm")
        const args = { ids: ["msg0001-body"] }
        await h.prepare("msg_cli_capacity_stage")
        await h.complete("msg_cli_capacity_stage", undefined, [tool("call_cli_prune", "queued", "prune", args)])
        await createPruneTool(h.toolContext).execute(args, h.invocation("msg_cli_capacity_stage", "call_cli_prune"))
        const before = await h.prepare("msg_cli_capacity_apply", 0, { finish: false })
        assert.equal((await h.floor(before)).floor.accepted, "commit")
        await h.prepare("msg_cli_capacity_apply", 0, { promote: false, finish: false })
        const state = h.state()
        assert.equal(state.capacityManagementOccurred, true, "real accepted capacity management earns reset eligibility")
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        const messageID = "msg_cli_reset", callID = "call_cli_reset"
        await h.prepare(messageID)
        await h.complete(messageID, undefined, [tool(callID, "pending", "shell", { command: "icm-cmd reset" })])
        const commands = createIcmV2CommandServices({ context: h.context, config: h.config,
            logger: h.toolContext.logger, activation: { closed: false },
            getSlot: (sid) => h.runtime.owner.sessions.get(sid) })
        const authority = await commands.authorize({ command: "reset", args: [], sessionId: h.sid,
            messageID, shellSource: "tool", invokerCallId: callID })
        const retainedCount = state.contextAwareness.lastTokenCount
        const retainedProvenance = state.contextAwareness.lastTokenCountProvenance

        // Actual Native authorization/candidate commit and real reset transition;
        // no legacy sidecar persistence or fabricated eligibility/phase verdict.
        const resetResult = await handleReset({
            client: h.toolContext.client, state, config: h.config, logger: h.toolContext.logger,
            sessionId: h.sid, messages: await commands.readMessages(h.sid), invoker: authority.invoker,
            persistCandidate: (candidate) => authority.persistCandidate("reset", candidate),
        })
        assert.equal(resetResult.success, true, "reset accepted")
        assert.equal(state.contextAwareness.lastTokenCount, retainedCount, "in-session reset retains count")
        assert.equal(
            state.contextAwareness.lastTokenCountProvenance,
            retainedProvenance,
            "in-session reset retains count provenance",
        )
        assert.equal(state.managementStatusDueThisStep, true, "reset flagged status due")
        assert.equal(
            state.managementPhaseActiveLastStep,
            true,
            "phase was already active → entry flag will be false (the M2 condition)",
        )

        const after: any = { tool: "shell", status: "completed", sessionID: h.sid, id: callID,
            result: { content: resetResult.message, metadata: { truncated: false } } }
        assert.equal(appendNativeShellReset(after, new Map([[h.sid, state]]), h.toolContext.logger), true)
        await h.complete(messageID, undefined, [tool(callID, after.result.content, "shell", { command: "icm-cmd reset" })])
        const current = await h.prepare("msg_cli_after_reset")
        const injected = texts(current.event.tail ?? []).join("\n")
        assert.equal(state.managementPhaseEntryThisStep, false, "confirmed: not an entry step")
        // CP-ctx-047 step 6: the M2 fix is that a RESET on a non-entry step still brings the figure
        // alongside the management carrier. The list was how the carrier's presence was observed;
        // the phase indicator is durable carrier content and observes it independently of whether
        // the population is empty. The pairing this test exists to catch is unchanged, and still
        // fails if either arrives alone.
        assert.match(injected, STATUS, "status accompanies the reset carrier (the M2 fix)")
        assert.match(injected, /MANAGEMENT PHASE/, "the management carrier rode after reset")
        assert.equal(state.managementStatusDueThisStep, false, "status flag consumed after inject")
        } finally { await h.close() }
    })
})

// ================================================================
// Option-2 vehicle (CP-ICM-injection-redesign B1/B2/B4/B5/§8.6):
// notices ride TWO trailing synthetic USER messages — U1 (byte-stable
// phase indicator [+ list]) INNERMOST, U2 (event-gated volatile: status +
// notices) AFTER. No `context_info` tool part; nothing on the assistant tail.
// ================================================================
describe("Option-2 vehicle: U1/U2 trailing user messages", () => {
    const allParts = (messages: any[]): any[] => messages.flatMap((m) => m.parts || [])

    it("emits NO context_info tool part and NO <context-info> wrapper (B5)", () => {
        const state = makeActivatedState(200_000)
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseEntryThisStep = true
        state.phaseReason = "optimization-checkpoint"
        const messages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        assert.equal(
            allParts(messages).some((p) => p.type === "tool" && p.tool === "context_info"),
            false,
            "no context_info tool part anywhere",
        )
        assert.doesNotMatch(
            collectInjectedText(messages),
            /<context-info>/,
            "no <context-info> wrapper anywhere",
        )
        assert.equal(messages[1].parts.length, 0, "assistant tail untouched (B5)")
    })

    it("silent post-activation step: one byte-stable U1 (phase indicator), no volatile content", () => {
        const run = () => {
            const state = makeActivatedState(200_000)
            const messages = inLoopMessages()
            insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
            return messages
        }
        const a = run()
        const b = run()
        assert.equal(a.length, 3, "exactly one trailing message (U1) appended on a silent step")
        const u1a = a[a.length - 1]
        const u1b = b[b.length - 1]
        assert.equal(u1a.info.role, "user", "U1 is a trailing USER message")
        assert.match(collectInjectedText([u1a]), /WORK PHASE/, "U1 carries the phase indicator")
        assert.doesNotMatch(collectInjectedText([u1a]), STATUS, "U1 carries no volatile status")
        // Byte-stable: identical inputs → identical content AND ids (content-derived seed, M-2).
        assert.equal(
            collectInjectedText([u1a]),
            collectInjectedText([u1b]),
            "U1 text is byte-identical across identical steps",
        )
        assert.equal(u1a.info.id, u1b.info.id, "U1 message id is stable for stable content")
        assert.equal(u1a.parts[0].id, u1b.parts[0].id, "U1 part id is stable for stable content")
        assert.equal((u1a.parts[0] as any).synthetic, true, "U1 part is flagged synthetic")
    })

    it("event step: U1 (phase) INNERMOST, U2 (status + notice) AFTER; distinct ids (M-2)", () => {
        const state = makeActivatedState(200_000)
        state.assessmentCheckpointActive = true
        state.assessmentStepCounter = 1
        state.checkpointEpoch = 1
        const messages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        assert.equal(messages.length, 4, "U1 + U2 appended ([user, assistant, U1, U2])")
        const u1 = messages[2]
        const u2 = messages[3]
        assert.equal(u1.info.role, "user", "U1 is a user message")
        assert.equal(u2.info.role, "user", "U2 is a user message")
        // U1 = byte-stable phase indicator (with the · ASSESSMENT OPEN sub-state), no status.
        assert.match(collectInjectedText([u1]), /ASSESSMENT OPEN/, "U1 = phase indicator sub-state")
        assert.doesNotMatch(collectInjectedText([u1]), STATUS, "U1 carries no status")
        assert.doesNotMatch(
            collectInjectedText([u1]),
            /ASSESSMENT CHECKPOINT/,
            "the directive notice is NOT in U1",
        )
        // U2 = volatile: status line + the assessment-checkpoint directive notice.
        assert.match(collectInjectedText([u2]), STATUS, "U2 carries the status line")
        assert.match(collectInjectedText([u2]), /ASSESSMENT CHECKPOINT/, "U2 carries the notice")
        // M-2: distinct message + part ids (distinct icm-u1:/icm-u2: seed namespaces).
        assert.notEqual(u1.info.id, u2.info.id, "U1/U2 have distinct message ids")
        assert.notEqual(u1.parts[0].id, u2.parts[0].id, "U1/U2 have distinct part ids")
    })

    it("M-3: ICM never re-selects its own injected messages; base = real user message", () => {
        const state = makeActivatedState(200_000)
        state.isNewTurnThisStep = true // event step → both U1 and U2
        const messages = inLoopMessages()
        const realUser = messages[0]
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        for (let i = 2; i < messages.length; i++) {
            assert.equal(
                isIgnoredUserMessage(messages[i]),
                true,
                "an all-synthetic injected message is ignored by ICM selectors",
            )
        }
        assert.equal(
            getLastUserMessage(messages)?.info.id,
            realUser.info.id,
            "getLastUserMessage resolves the real user message, never an ICM injection",
        )
    })

    // DISPOSITION (CP-ctx-047 P-6): this test asserted `status rides U2`. That contract is
    // INVERTED - during a management phase the figure rides the U1 carrier (§3.3's fixed order:
    // phase indicator, figure, topology, queue line, footer).
    //
    // WHAT IT GUARDED, AND WHAT GUARDS IT NOW: it pinned a BUCKET, not a cache class. U1 and U2
    // are two assembly buckets, not two transport classes - both are synthetic user messages from
    // the same `createSyntheticUserMessage` (`lib/messages/utils.ts:39-75`), appended through the
    // same boundary (`request-presentation.ts:110-116`), with no differing model-facing role and
    // no differing cache privilege. Both are request-only, so both sit AFTER the last cache
    // breakpoint; moving content between them changes nothing a cache can observe. The bucket
    // separation itself is what still matters, and it is asserted below in both directions.
    it("management entry: list AND status ride U1 (with phase indicator); U2 keeps event content", () => {
        const state = makeActivatedState(200_000)
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseEntryThisStep = true
        state.phaseReason = "optimization-checkpoint"
        const messages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        assert.equal(messages.length, 4, "U1 + U2 appended")
        const u1Text = collectInjectedText([messages[2]])
        assert.match(u1Text, /MANAGEMENT PHASE/, "U1 carries the phase indicator")
        // CP-ctx-047 step 6: the eligibility-derived content on U1 is now the 3.5 population
        // footer. It is asserted here rather than the phase indicator because `:2418` already
        // covers the indicator — this half has to be the ELIGIBILITY surface for the pair to mean
        // what it says. NOT `<context-topology>`: that block is pre-rendered by the transform and
        // passed to `insertManagementContext` as its last argument, which this call omits.
        //
        // The BUCKET SEPARATION is what this test is for, and the pair still asserts it in both
        // directions — present on U1, absent from U2 — so neither half is degenerate.
        assert.match(
            u1Text,
            /No tool outputs or Task callback regions currently eligible for extract-distill or prune\./,
            "U1 carries the eligibility-derived management surface",
        )
        assert.match(u1Text, STATUS, "P-6: the figure now rides the U1 carrier")
        const u2Text = collectInjectedText([messages[3]])
        assert.doesNotMatch(u2Text, STATUS, "§3.4: never two figures - U2 does not also carry one")
        assert.doesNotMatch(
            u2Text,
            /No tool outputs or Task callback regions currently eligible for extract-distill or prune\./,
            "the eligibility-derived surface is NOT in U2",
        )
    })

    // CP-ctx-047 §9 row 5: "a missing reading yields no manufactured figure". Found UNCOVERED by
    // a mutation - replacing the carrier's `|| null` with a hardcoded bracket killed nothing,
    // because every management fixture supplies a reading. The carrier's pure-formatter arm is
    // the one place that could invent a figure from nothing, so this is where it is pinned.
    it("§9 row 5: a management step with NO reading yields no manufactured figure", () => {
        const state = makeActivatedState(200_000)
        state.contextAwareness.managementPhaseActive = true
        state.managementListInitialized = true
        state.managementPhaseEntryThisStep = false
        state.phaseReason = "optimization-checkpoint"
        // FIXTURE GUARD: the premise is a management step that would otherwise carry a figure.
        assert.equal(state.contextAwareness.managementPhaseActive, true, "premise: management step")
        state.contextAwareness.lastTokenCount = null
        state.contextAwareness.lastUsagePct = null
        const messages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        assert.doesNotMatch(
            collectInjectedText(messages),
            STATUS,
            "no figure is manufactured when the reading is absent",
        )
    })
})

// ================================================================
// Directive framing (CP-ICM-injection-redesign A7/B3): imperative notices
// render as <system-reminder> blocks prefixed `ICM ·` within U2. The status
// line and the informational capacity re-arm are NOT directives.
// ================================================================
describe("directive framing: <system-reminder> + ICM · (A7/B3)", () => {
    const SYSREMINDER = /<system-reminder>/

    it("E.1 assessment checkpoint is a <system-reminder> directive prefixed ICM ·", () => {
        const state = makeActivatedState(200_000)
        state.assessmentCheckpointActive = true
        state.assessmentStepCounter = 1
        state.checkpointEpoch = 1
        const messages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, SYSREMINDER, "E.1 wrapped in <system-reminder>")
        assert.match(
            injected,
            /ICM · ASSESSMENT CHECKPOINT\. Metacognitive check-in/,
            "E.1 is an ICM · function-call directive",
        )
    })

    it("E.3 concluding variant (b) is an ICM · directive", () => {
        const state = makeActivatedState(200_000)
        state.assessmentCompletePending = true
        const messages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        assert.match(
            collectInjectedText(messages),
            /ICM · ASSESSMENT CHECKPOINT CLOSED\. No management this interval/,
            "E.3 → variant (b) directive",
        )
    })

    it("E.4 concluding variant (a) is an ICM · directive with no cycle count", () => {
        const state = makeActivatedState(200_000)
        state.contextAwareness.managementPhaseActive = true
        state.cooldownPending = true
        state.phaseHadManagementTool = true
        state.lastExitTier = 2
        state.phaseReason = "optimization-checkpoint"
        const messages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, /ICM · WORK PHASE\. Management complete/, "E.4 → variant (a) directive")
        assert.doesNotMatch(injected, /Management cycle \d+ complete/, "no cycle count in variant (a)")
    })

    it("the status line is NOT a directive (turn-start, status only)", () => {
        const state = makeActivatedState(200_000)
        state.isNewTurnThisStep = true
        const messages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, STATUS, "status present at turn start")
        assert.doesNotMatch(injected, SYSREMINDER, "status is not a <system-reminder>")
        // CP-ctx-062 DD-2 labels the status `ICM ·` too (S11: status, phase and directive
        // surfaces all carry it), so the label no longer tells a directive from a status - the
        // <system-reminder> wrapper does, and the negative above keeps that. The label is pinned.
        assert.match(injected, /\nICM · \[context:/, "the status carries the ICM · label")
    })
})

// ================================================================
// B6 boundary: durable refs live in MANAGEMENT only — NEVER a list at the
// assessment checkpoint (§6.4 merit-blinded assessment preserved).
// ================================================================
describe("B6 boundary: no manageable-items at the assessment checkpoint", () => {
    // CP-ctx-047 step 6: the merit-blinded property is NOT retired — it is one of ICM's load-
    // bearing design claims (grounding 1.2: pass-1 assessment is deliberately blinded to
    // eligibility, and a "manageable-items preview at the checkpoint" is an explicitly rejected
    // idea). What changes is that its old assertion became unfalsifiable the moment the list was
    // deleted, so the guard is re-pointed at the surface that inherited the eligibility role.
    //
    // The surface asserted is the 3.5 population footer — the eligibility-derived content the
    // management carrier renders. NOT `<context-topology>`: that block is pre-rendered by the
    // TRANSFORM and passed to `insertManagementContext` as its last argument, so a four-argument
    // call never renders one and both halves below would be measuring its absence from the
    // fixture rather than from the checkpoint.
    it("assessment checkpoint (within work phase) shows NO eligibility surface", () => {
        const ELIGIBILITY_SURFACE =
            /No tool outputs or Task callback regions currently eligible for extract-distill or prune\./

        const checkpoint = makeActivatedState(200_000)
        checkpoint.assessmentCheckpointActive = true
        checkpoint.assessmentStepCounter = 1
        checkpoint.checkpointEpoch = 1
        // NOT managementPhaseActive - an assessment checkpoint is a gate WITHIN work phase.
        const cMessages = inLoopMessages()
        insertManagementContext(checkpoint, makeConfig("event-gated"), noopLogger, cMessages)
        assert.doesNotMatch(
            collectInjectedText(cMessages),
            ELIGIBILITY_SURFACE,
            "no eligibility surface at the assessment checkpoint (merit-blinded, 6.4)",
        )

        // POSITIVE CONTROL. Without it the absence above is not attributable to the CHECKPOINT:
        // it would pass identically on a fixture that renders no eligibility surface under any
        // condition, which after a removal is the easy way for this guard to rot. Same helper,
        // same message shape, management phase instead of a checkpoint.
        const management = makeActivatedState(200_000)
        management.contextAwareness.managementPhaseActive = true
        management.managementPhaseEntryThisStep = true
        management.phaseReason = "optimization-checkpoint"
        const mMessages = inLoopMessages()
        insertManagementContext(management, makeConfig("event-gated"), noopLogger, mMessages)
        assert.match(
            collectInjectedText(mMessages),
            ELIGIBILITY_SURFACE,
            "the same fixture DOES render one in management phase",
        )
    })
})

// ================================================================
// Pass 2b: standalone "Entering management" directive (A7) — the SINGLE entry
// imperative. Status is a plain bracket; the former cyclic nudge is folded in.
// ================================================================
describe("Pass 2b: management-entry directive", () => {
    const SYSREMINDER = /<system-reminder>/

    it("fires once at entry (agent-initiated) with no — capacity label", () => {
        const state = makeActivatedState(200_000)
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseEntryThisStep = true
        state.phaseReason = "optimization-checkpoint"
        const messages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(
            injected,
            /ICM · MANAGEMENT PHASE · cycle 1\. Management tools are licensed/,
            "agent-initiated entry directive fires",
        )
        assert.doesNotMatch(injected, /— capacity/, "no — capacity label for agent-initiated entry")
    })

    it("fires once at entry (capacity) with the — capacity label; status is a plain bracket", () => {
        const state = makeActivatedState(920_000) // capacity
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseEntryThisStep = true
        state.phaseReason = "capacity-threshold"
        const messages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(
            injected,
            /ICM · MANAGEMENT PHASE · cycle 1 — capacity\. Management tools are licensed/,
            "capacity entry directive fires with the — capacity label",
        )
        assert.match(injected, STATUS, "plain status bracket present")
        assert.doesNotMatch(injected, /At a natural pause/, "no embedded entry imperative in status")
    })

    it("does NOT fire on a subsequent management step", () => {
        const state = makeActivatedState(200_000)
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseEntryThisStep = false // subsequent step
        state.managementListInitialized = true
        state.phaseReason = "optimization-checkpoint"
        const messages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        assert.doesNotMatch(
            collectInjectedText(messages),
            /Management tools are licensed/,
            "entry directive does not repeat on a non-entry management step",
        )
    })

    it("cyclic capacity entry: a SINGLE entry directive (the folded-in nudge does not stack)", () => {
        const state = makeActivatedState(920_000)
        state.resolvedMode = "cyclic"
        state.contextAwareness.managementPhaseActive = true
        state.managementPhaseEntryThisStep = true
        state.phaseReason = "capacity-threshold"
        // makeConfig default advisory=0 — the OLD cyclic-nudge condition. Post-2b: no separate nudge.
        const messages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        const directiveCount = (injected.match(new RegExp(SYSREMINDER, "g")) ?? []).length
        assert.equal(directiveCount, 1, "exactly one directive at entry (no nudge stack)")
        assert.match(
            injected,
            /Management tools are licensed/,
            "the single directive is the entry directive",
        )
    })
})

// ================================================================
// (e) T13 — held-estimate labeling (CP-046 explicit count provenance)
// During a multi-step hold the one-shot lastStepHadManagementTool has cleared, but the derived
// count persists. Its provenance retains the label WITHOUT adding either provenance or
// baseline.active to the injection trigger (cache-safety §2.8/Surface 19).
// ================================================================
describe("(e) post-management held-estimate labeling (T13)", () => {
    function heldState(): any {
        const state = makeActivatedState(200_000)
        state.lastStepHadManagementTool = false // mid-hold: the one-shot flag has already cleared
        state.contextAwareness.lastTokenCountProvenance = "derived"
        state.contextAwareness.postManagementBaseline = {
            active: true,
            baselineCount: 200_000,
            baselineUsagePct: 20,
            anchorMessageId: "A2",
            anchorCreatedAt: 1_000,
        }
        return state
    }

    it("baseline.active keeps the ~ estimate + caveat on an injecting step (turn-start)", () => {
        const state = heldState()
        state.isNewTurnThisStep = true // a legitimate injecting event
        const messages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.match(injected, STATUS, "status injected on the turn-start event")
        assert.match(injected, /\[context: ~/, "held estimate marked approximate (~) across the hold")
        assert.match(injected, /ICM-derived estimate/, "provenance caveat present across the hold")
    })

    it("baseline.active alone does NOT force injection on a plain in-loop step (Surface 19)", () => {
        const state = heldState() // 20% — below all thresholds, no isNewTurnThisStep, no flag
        const messages = inLoopMessages()
        insertManagementContext(state, makeConfig("event-gated"), noopLogger, messages)
        const injected = collectInjectedText(messages)
        assert.doesNotMatch(injected, STATUS, "baseline.active is NOT in the injection trigger (cache-safe)")
    })
})
