import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createTestSessionState as createRawSessionState } from "./ordinary-epoch-fixture.js"
import { handleInitManagement, handleReset } from "./kernel-tool-context.js"
import { handlePromote } from "../lib/commands/promote.js"
import { handleQueueClear } from "../lib/commands/queue-clear.js"
import {
    handleContextStatus,
    NO_USAGE_READING_MESSAGE,
    UNKNOWN_CONTEXT_LIMIT_MESSAGE,
} from "../lib/commands/context-status.js"
import { ICM_CLI_COMMANDS } from "../lib/commands/types.js"
import { insertManagementContext } from "../lib/messages/inject.js"
import { mintCallIdFragment } from "../lib/ref-grammar.js"
import { stageOperation } from "../lib/state/staged-queue.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { seedCurrentOutputRepresentation } from "./output-authority-fixtures.js"
import { withLegacyProtection } from "./legacy-protection-fixture.js"

// --- Test Helpers ---

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
}

const createSessionState = (): any => {
    const state = createRawSessionState()
    state.agentName = "test-agent"
    // CP-038 §4.12: `init-management` is candidate-first — it persists the latch and its
    // `InitControlRecord` BEFORE the live swap and refuses the command if that write does
    // not land. A state with no `sessionId` cannot persist at all, so leaving it null made
    // these fixtures assert a success path whose durable half was silently failing.
    // Production always carries one (`ipc-server.ts` passes the real session state).
    state.sessionId = "ses_test"
    return state
}

// Paired with the sessionId above: exercise the real persist ORDERING without touching the
// developer's actual state directory. Installed for the whole file because any handler here
// may now write.

/**
 * DERIVED from `defaultConfig`, not mirrored by hand. Returns a fresh object each call —
 * `deepCloneConfig` isolates nested structures, so mutating one caller's config cannot reach
 * another's.
 *
 * Its predecessor described itself as "full-ish config mirroring lib/config.ts defaultConfig",
 * which is the defect stated in its own words: a hand-maintained mirror drifts silently, and
 * this one had. Measured against the real `defaultConfig`, exactly ONE of its ~20 enumerated
 * values differed (`mode`); every other line restated a default. What it did NOT restate is the
 * problem — it omitted `overflowProtection`, `statusInjection`, `positionHints`,
 * `capacityListRefresh`, `manageableListCap`, `topologyAtCheckpoint` and `agentOverrides` from
 * `contextAwareness`, plus `debug`, `snapshots`, `snapshotRetention`, `manageNotification`,
 * `manageNotificationType`, `commands` and top-level `stepProtection`.
 *
 * That is the failure class that has already cost this wave two lanes: the fixture throws the
 * moment a change drives a previously-skipped path, and repairing one section just moves the
 * throw to the next section. Deriving from the source of truth retires it — a key added to
 * `defaultConfig` arrives here without an edit.
 *
 * The single divergence is carried over verbatim rather than normalised, and what is claimed
 * for it is only what was checked. NOT OBSERVED BY THIS FILE: reverting it to the shipped
 * `cyclic` leaves all 47 tests green (mutation-checked during the conversion). It is retained
 * because a test-integrity conversion must not change fixture semantics, and because
 * non-observation today is not evidence of irrelevance — `mode` gates the assessment-checkpoint
 * branch, which a later test here would reasonably expect to reach. Stated rather than
 * silently dropped so the next reader inherits the evidence, not a guess.
 */
function makeConfig(): any {
    const config: any = withLegacyProtection(deepCloneConfig(defaultConfig))
    // Diverges from the shipped default (`cyclic`); see above — preserved, not proven needed.
    config.contextAwareness.mode = "optimize"
    return config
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

function makeAssistantMessage(id: string, parts: any[]): any {
    return {
        info: { id, sessionID: "ses_test", role: "assistant", time: { created: Date.now() } },
        parts,
    }
}

// Collect all injected text from any message part (text parts or synthetic tool parts).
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

const cmdCtx = (state: any, config: any, messages: any[] = [], args?: string[]): any => ({
    client: {},
    state,
    config,
    logger: noopLogger,
    sessionId: "ses_test",
    messages,
    ...(args !== undefined ? { args } : {}),
})

function stageQueueFixture(state = createSessionState()): any {
    stageOperation(state, {
        tool: "prune",
        callIDs: ["call-prune-a", "call-prune-b"],
        plannedDelta: 100,
        origins: new Map(),
        authoredKey: authoredKey("call-author-prune"),
    })
    stageOperation(state, {
        tool: "extract-distill",
        callID: "call-distill",
        replacementText: "distilled text",
        originalTokens: 200,
        replacementTokens: 20,
        plannedDelta: 180,
        origins: new Map(),
        authoredKey: authoredKey("call-author-distill"),
    })
    stageOperation(state, {
        tool: "compress",
        anchorMessageId: "a1",
        expandedSummary: "summary",
        consumedBlockIds: [],
        manageableToolIds: ["call-compress"],
        manageableMessageIds: ["a1"],
        preserveCallIds: [],
        outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] },
        guardCurrentTurn: true,
        newSummaryTokens: 10,
        liveRemoved: 100,
        plannedDelta: 90,
        origins: new Map(),
        authoredKey: authoredKey("call-author-compress"),
    })
    state.cliManagementOccurredLastStep = false
    state.managementStatusDueThisStep = false
    return state
}

function authoredKey(callId: string): any {
    return {
        messageOrdinal: 1,
        messageCreatedAt: 200,
        messageId: "queue_author",
        partIndex: 0,
        partId: `part_${callId}`,
        callId,
    }
}

function queueTargetMessages(...callIDs: string[]): any[] {
    return [
        makeUserMessage("queue_user"),
        makeAssistantMessage("queue_target", [
            ...callIDs.map((callID) => ({
                type: "tool",
                id: `part_${callID}`,
                callID,
                tool: "read",
                state: { status: "completed", output: "target output" },
            })),
        ]),
    ]
}

function stagedQueueMessages(): any[] {
    const messages = queueTargetMessages(
        "call-prune-a",
        "call-prune-b",
        "call-distill",
        "call-compress",
    )
    messages[1].info.id = "a1"
    return messages
}

// ================================================================
// B2: init-management activation precondition (§8.3)
// ================================================================
describe("init-management activation precondition (B2)", () => {
    it("rejected when !activated", async () => {
        const state = createSessionState()
        state.contextAwareness.activated = false
        const result = await handleInitManagement(cmdCtx(state, makeConfig()))
        assert.equal(result.success, false)
        assert.match(
            result.message,
            /no assessment checkpoint, capacity-threshold event, or Overflow-Threshold event has occurred yet/,
        )
        assert.equal(state.contextAwareness.managementPhaseActive, false)
        assert.equal(state.contextAwareness.activated, false, "no self-activation (F50 removed)")
        assert.ok(result.message.endsWith(NO_USAGE_READING_MESSAGE))
    })

    it("accepted when activated (normal path intact)", async () => {
        const state = createSessionState()
        state.contextAwareness.activated = true
        const result = await handleInitManagement(cmdCtx(state, makeConfig()))
        assert.equal(result.success, true)
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.phaseReason, "optimization-checkpoint")
        assert.equal(state.initManagementUsedThisEpoch, true)
    })

    it("rejected when epoch already used (rate limit intact)", async () => {
        const state = createSessionState()
        state.contextAwareness.activated = true
        state.initManagementUsedThisEpoch = true
        state.resolvedMode = "optimize"
        const result = await handleInitManagement(cmdCtx(state, makeConfig()))
        assert.equal(result.success, false)
        assert.match(result.message, /the management opportunity for this interval has been used/)
        assert.equal(state.contextAwareness.managementPhaseActive, false)
    })

    it("activation precondition checked BEFORE epoch limit (§8.3 ordering)", async () => {
        const state = createSessionState()
        state.contextAwareness.activated = false
        state.initManagementUsedThisEpoch = true
        const result = await handleInitManagement(cmdCtx(state, makeConfig()))
        assert.equal(result.success, false)
        assert.match(
            result.message,
            /no assessment checkpoint, capacity-threshold event, or Overflow-Threshold/,
            "activation rejection fires first",
        )
    })

    it("a no-management Tier 2 close does not refund the same-epoch init-management grant", async () => {
        const state = createSessionState()
        state.contextAwareness.activated = true
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.contextAwareness.lastTokenCount = 700_000
        state.contextAwareness.lastUsagePct = 70
        state.resolvedMode = "optimize"

        const entered = await handleInitManagement(cmdCtx(state, makeConfig()))
        assert.equal(entered.success, true)
        assert.equal(state.initManagementUsedThisEpoch, true)

        state.cooldownPending = true
        state.lastExitTier = 2
        state.turnBoundaryVoluntary = true
        const messages = [makeUserMessage("u-close")]
        insertManagementContext(state, makeConfig(), noopLogger, messages)
        assert.equal(state.contextAwareness.managementPhaseActive, false)
        assert.equal(state.phaseHadManagementTool, false)
        assert.equal(state.initManagementUsedThisEpoch, true)

        const reopened = await handleInitManagement(cmdCtx(state, makeConfig()))
        assert.equal(reopened.success, false)
        assert.match(reopened.message, /management opportunity for this interval has been used/)
        assert.equal(state.contextAwareness.managementPhaseActive, false)
    })
})

// ================================================================
// CP-045 C-1/C-2: read-only status CLI + refusal figures
// ================================================================
describe("context-status CLI purity and init-management refusal figures (CP-045)", () => {
    const setReading = (state: any): void => {
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.contextAwareness.lastTokenCount = 250_000
        state.contextAwareness.lastUsagePct = 25
        state.contextAwareness.lastTokenCountProvenance = "measured"
    }

    const setPolicy = (
        state: any,
        configuredMode: "cyclic" | "optimize" = "optimize",
        cyclic = 0,
        optimize = 150_000,
    ): void => {
        state.enrolledContextAwareness = Object.freeze({
            configuredMode,
            modeSource: "global",
            thresholds: Object.freeze({ advisory: 0, managementPhase: 90, critical: 94 }),
            accumulationInterval: Object.freeze({ cyclic, optimize }),
        })
        state.resolvedMode = configuredMode
    }

    it("registers context-status among the seven agent CLI commands", () => {
        // WAS FIVE UNTIL CP-ctx-047 REGISTERED `enumerate`, and SIX UNTIL CP-ctx-071 REGISTERED
        // `log-sweep`; the count is deliberately kept rather than deleted. Two properties live
        // here: that `context-status` is in the list at all (CP-045's own membership contract,
        // unchanged below), and that the list is CLOSED — a new entry must be an intentional act
        // by whoever adds it, not something that drifts in. Each addition is exactly that act, so
        // the number moves with it; dropping the assertion instead would retire the guard rather
        // than satisfy it.
        assert.equal(ICM_CLI_COMMANDS.length, 7)
        assert.ok(ICM_CLI_COMMANDS.includes("context-status"))
    })

    it("is available before activation and leaves every C-1.5 state field unchanged", () => {
        const state = createSessionState()
        const config = makeConfig()
        setReading(state)
        setPolicy(state)
        state.contextAwareness.activated = false
        state.contextAwareness.managementPhaseActive = false
        state.managementStatusDueThisStep = false
        state.phaseReason = null
        state.checkpointEpoch = 4
        state.accumulationCounter = 40_000
        state.assessmentCheckpointActive = false
        state.assessmentStepCounter = 3
        state.initManagementUsedThisEpoch = true
        state.contextAwareness.advisoryShown = true
        state.contextAwareness.managementPhaseShown = false
        state.contextAwareness.criticalShown = true
        state.persistPending = false
        const before = {
            activated: state.contextAwareness.activated,
            managementPhaseActive: state.contextAwareness.managementPhaseActive,
            managementStatusDueThisStep: state.managementStatusDueThisStep,
            phaseReason: state.phaseReason,
            checkpointEpoch: state.checkpointEpoch,
            accumulationCounter: state.accumulationCounter,
            assessmentCheckpointActive: state.assessmentCheckpointActive,
            assessmentStepCounter: state.assessmentStepCounter,
            initManagementUsedThisEpoch: state.initManagementUsedThisEpoch,
            advisoryShown: state.contextAwareness.advisoryShown,
            managementPhaseShown: state.contextAwareness.managementPhaseShown,
            criticalShown: state.contextAwareness.criticalShown,
            persistPending: state.persistPending,
        }

        const result = handleContextStatus({ state, config })

        assert.equal(result.success, true)
        assert.match(
            result.message,
            /^ICM · WORK PHASE\nICM · \[context: 250\.0K\/1000\.0K tokens \(25%\)/,
        )
        assert.match(result.message, /Next assessment checkpoint: ~110\.0K more tokens/)
        assert.deepEqual(
            {
                activated: state.contextAwareness.activated,
                managementPhaseActive: state.contextAwareness.managementPhaseActive,
                managementStatusDueThisStep: state.managementStatusDueThisStep,
                phaseReason: state.phaseReason,
                checkpointEpoch: state.checkpointEpoch,
                accumulationCounter: state.accumulationCounter,
                assessmentCheckpointActive: state.assessmentCheckpointActive,
                assessmentStepCounter: state.assessmentStepCounter,
                initManagementUsedThisEpoch: state.initManagementUsedThisEpoch,
                advisoryShown: state.contextAwareness.advisoryShown,
                managementPhaseShown: state.contextAwareness.managementPhaseShown,
                criticalShown: state.contextAwareness.criticalShown,
                persistPending: state.persistPending,
            },
            before,
        )
    })

    it("CP-ctx-087 C8: with a phase already open, init-management succeeds as a no-op with the figure", async () => {
        const config = makeConfig()
        const alreadyActive = createSessionState()
        setReading(alreadyActive)
        alreadyActive.contextAwareness.managementPhaseActive = true
        // Non-default sentinels, so an accidental clear or rewrite is visible (a default compared
        // with a default would not be).
        alreadyActive.sessionId = "ses_cp087_noop"
        alreadyActive.phaseReason = "capacity-threshold"
        alreadyActive.initControlRecord = {
            invoker: { kind: "tool-call", messageId: "msg_sentinel", partId: "prt_sentinel", callId: "call_sentinel" },
            preCommandInitManagementUsedThisEpoch: false,
            checkpointEpoch: 7,
        }
        const before = JSON.stringify({
            used: alreadyActive.initManagementUsedThisEpoch,
            reason: alreadyActive.phaseReason,
            control: alreadyActive.initControlRecord ?? null,
        })
        let persisted = 0
        const result = await handleInitManagement({
            ...cmdCtx(alreadyActive, config),
            persistCandidate: async () => {
                persisted++
                return true
            },
        })
        assert.equal(result.success, true)
        assert.match(result.message, /^Management phase already open\.\nICM · MANAGEMENT PHASE/)
        assert.match(result.message, /\nICM · \[context: 250\.0K\/1000\.0K tokens \(25%\)/)
        assert.doesNotMatch(result.message, /unavailable/)
        assert.equal(persisted, 0, "a no-op persists nothing")
        assert.equal(
            JSON.stringify({
                used: alreadyActive.initManagementUsedThisEpoch,
                reason: alreadyActive.phaseReason,
                control: alreadyActive.initControlRecord ?? null,
            }),
            before,
            "latch, phase reason and control record unchanged",
        )
        assert.equal(alreadyActive.managementStatusDueThisStep, false, "no follow-on status injection armed")
    })

    it("all four init-management refusal branches append the pure context figure", async () => {
        const config = makeConfig()
        const cases: { label: string; state: any; reason: RegExp }[] = []

        const notActivated = createSessionState()
        setReading(notActivated)
        cases.push({
            label: "not activated",
            state: notActivated,
            reason: /no assessment checkpoint/,
        })

        const policyAbsent = createSessionState()
        setReading(policyAbsent)
        policyAbsent.contextAwareness.activated = true
        policyAbsent.agentName = undefined
        cases.push({ label: "policy absent", state: policyAbsent, reason: /policy is absent/ })

        const zeroInterval = createSessionState()
        setReading(zeroInterval)
        setPolicy(zeroInterval, "cyclic", 0)
        zeroInterval.contextAwareness.activated = true
        zeroInterval.initManagementUsedThisEpoch = true
        cases.push({
            label: "zero interval",
            state: zeroInterval,
            // CP-ctx-087 C5
            reason: /^init-management unavailable: the management opportunity has been used, and the effective cyclic mode schedules no assessment checkpoint\.\n/,
        })

        const epochUsed = createSessionState()
        setReading(epochUsed)
        setPolicy(epochUsed)
        epochUsed.contextAwareness.activated = true
        epochUsed.initManagementUsedThisEpoch = true
        cases.push({ label: "epoch used", state: epochUsed, reason: /management opportunity/ })

        for (const testCase of cases) {
            const result = await handleInitManagement(cmdCtx(testCase.state, config))
            assert.equal(result.success, false, testCase.label)
            assert.match(result.message, testCase.reason, testCase.label)
            assert.match(
                result.message,
                /\nICM · \[context: 250\.0K\/1000\.0K tokens \(25%\)/,
                `${testCase.label}: figure appended`,
            )
            assert.equal(
                testCase.state.managementStatusDueThisStep,
                false,
                `${testCase.label}: no follow-on status injection armed`,
            )
        }
    })

    it("both early null-reading refusals append the truthful no-reading fallback", async () => {
        const config = makeConfig()
        const notActivated = createSessionState()
        const first = await handleInitManagement(cmdCtx(notActivated, config))
        assert.ok(first.message.endsWith(NO_USAGE_READING_MESSAGE))

        const policyAbsent = createSessionState()
        policyAbsent.contextAwareness.activated = true
        policyAbsent.agentName = undefined
        const second = await handleInitManagement(cmdCtx(policyAbsent, config))
        assert.match(second.message, /enrolled context-awareness policy is absent/)
        assert.ok(second.message.endsWith(NO_USAGE_READING_MESSAGE))
    })

    it("a disabled session refusal reports the disabled condition rather than a pending reading", async () => {
        const state = createSessionState()
        const config = makeConfig()
        config.contextAwareness.enabled = false

        const result = await handleInitManagement(cmdCtx(state, config))

        assert.match(result.message, /no assessment checkpoint/)
        assert.match(
            result.message,
            /Context status unavailable: context awareness is disabled for this session\.$/,
        )
        assert.doesNotMatch(result.message, /No usable token reading is available/)
    })

    it("uses the shared unknown-limit readout on init-management rejection", async () => {
        const state = createSessionState()
        state.contextAwareness.lastTokenCount = 250_000
        state.contextAwareness.lastTokenCountProvenance = "derived"

        const result = await handleInitManagement(cmdCtx(state, makeConfig()))

        assert.equal(result.success, false)
        assert.ok(result.message.endsWith(UNKNOWN_CONTEXT_LIMIT_MESSAGE))
        assert.doesNotMatch(result.message, /No usable token reading/)
    })

    it("withholds epoch distance while anchor-backed accumulation derive is pending", async () => {
        const state = createSessionState()
        setReading(state)
        setPolicy(state)
        state.contextAwareness.activated = true
        state.initManagementUsedThisEpoch = true
        state.accumulationAnchor = 75_000
        state.accumulationNeedsDerive = true

        const result = await handleInitManagement(cmdCtx(state, makeConfig()))

        assert.equal(result.success, false)
        assert.match(result.message, /The next assessment checkpoint distance is unavailable/)
        assert.doesNotMatch(result.message, /after ~\d/)
        assert.ok(
            result.message.endsWith(
                "ICM · [context: 250.0K/1000.0K tokens (25%) | ~750.0K before model input limit]",
            ),
        )
        assert.equal(state.accumulationNeedsDerive, true)
    })

    it("retains the no-reading diagnostic on degraded successful entry", async () => {
        const state = createSessionState()
        state.contextAwareness.activated = true

        const result = await handleInitManagement(cmdCtx(state, makeConfig()))

        assert.equal(result.success, true)
        assert.equal(
            result.message,
            "Management phase initiated. No usable token reading is available since OpenCode last started. The conversation itself is unchanged; this implies nothing about how full the context is.",
        )
        assert.doesNotMatch(result.message, /0 tokens|zero/)
    })
})

// ================================================================
// B3 / A3 / D1: reset criteria gate + entry cleanup (§13.5.3)
// ================================================================
describe("reset criteria gate + entry cleanup (B3/A3/D1)", () => {
    /**
     * CP-036 §3.1 — the REAL entry prerequisites. Before the repair these fixtures set
     * `resetNoticeShown = true` and nothing else, because the notice latch WAS the gate. That
     * is R-1: a presentation record used as an authority token, which a restart even restored
     * as one. The latch now grants nothing (DD-2), so a fixture that wants entry must supply
     * what actually authorizes it.
     */
    function eligibleResetState() {
        const state = createSessionState()
        state.contextAwareness.activated = true
        state.capacityManagementOccurred = true
        return state
    }

    it("B3 REPAIRED: the notice latch alone grants NOTHING (R-1)", async () => {
        // The exact shape of R-1: notice shown, but no capacity-conditioned management has
        // applied. The old handler accepted this. The repaired one names the real reason.
        const state = createSessionState()
        state.contextAwareness.activated = true
        state.resetNoticeShown = true
        state.capacityManagementOccurred = false

        const result = await handleReset(cmdCtx(state, makeConfig()))

        assert.equal(result.success, false)
        assert.match(result.message, /no capacity-conditioned management has applied yet/)
        assert.equal(state.resetActive, false, "no state transition on rejection")
        assert.equal(state.contextAwareness.managementPhaseActive, false)
    })

    it("B3 REPAIRED: accepted on the predicate, with the latch never shown", async () => {
        // The converse half: eligibility is mechanical, so an agent that already knows the
        // command may invoke it even if E.12 never fired (§3.4).
        const state = eligibleResetState()
        state.resetNoticeShown = false

        const result = await handleReset(cmdCtx(state, makeConfig()))

        assert.equal(result.success, true)
        assert.equal(state.resetActive, true)
        assert.equal(state.allPromoted, true)
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.phaseReason, "in-session-reset")
        // §7.3 — the result states the exact residual scope, and no longer claims "all content
        // eligible" or that protection checks are bypassed (R-7).
        assert.match(result.message, /tool-name or step protection are now eligible/)
        assert.doesNotMatch(result.message, /All content eligible|bypasses all protection/)
    })

    it("reset does not self-activate: `activated` is required and never set (§1.2)", async () => {
        const state = createSessionState()
        state.capacityManagementOccurred = true
        state.contextAwareness.activated = false

        const result = await handleReset(cmdCtx(state, makeConfig()))

        assert.equal(result.success, false)
        assert.match(result.message, /has not activated in this session/)
        assert.equal(state.contextAwareness.activated, false, "the handler must not activate")
    })

    it("A3: clears + unfreezes the manageable map and promotedCallIds on entry", async () => {
        const state = eligibleResetState()
        // Simulate an EXISTING (already frozen) management phase — defect 3.
        state.manageableIdMap.set("msg0001-aaaaaa", "toolu_x")
        state.manageableIdMapFrozen = true
        state.promotedCallIds.add("toolu_y")
        await handleReset(cmdCtx(state, makeConfig()))
        assert.equal(state.manageableIdMap.size, 0, "map cleared")
        assert.equal(
            state.manageableIdMapFrozen,
            false,
            "frozen flag cleared so next injection rebuilds under allPromoted (protected items appear)",
        )
        assert.equal(
            state.promotedCallIds.size,
            0,
            "individual promotions cleared (allPromoted governs)",
        )
        assert.equal(state.allPromoted, true, "rebuild precondition: all-promote active")
    })

    it("D1: clears stale phase-local exit state on entry", async () => {
        const state = eligibleResetState()
        state.stepsSinceManagement = 5
        state.turnBoundaryExit = true
        state.managementActivityGeneration = 8
        state.turnBoundaryGeneration = 8
        state.turnBoundaryVoluntary = true
        state.turnHasUnresolvedManagementRetry = true
        state.lastExitTier = 3
        state.phaseHadManagementTool = true
        state.lastObservedTerminalAssistantId = "a-observed"
        state.cliManagementOccurredLastStep = true
        await handleReset(cmdCtx(state, makeConfig()))
        assert.equal(state.stepsSinceManagement, 0)
        assert.equal(state.turnBoundaryExit, false)
        assert.equal(state.managementActivityGeneration, 0)
        assert.equal(state.turnBoundaryGeneration, null)
        assert.equal(state.turnBoundaryVoluntary, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
        assert.equal(state.lastExitTier, null)
        assert.equal(state.phaseHadManagementTool, false)
        assert.equal(state.lastObservedTerminalAssistantId, "a-observed")
        assert.equal(state.cliManagementOccurredLastStep, false)
    })

    // ============================================================
    // CP-036 §5.1 item 1 / change 5 — R-02 and R-03
    // ============================================================
    describe("CP-036 §5.1 — retarget settles exactly one earned cycle credit", () => {
        // The §13.5 fidelity audit recorded R-02 and R-03 as absent: the existing D1 fixture
        // seeds `phaseHadManagementTool` but never sets `managementPhaseActive`, so the
        // settlement branch (which requires BOTH) was never entered, and neither the count nor
        // its durability was asserted. Retargeting skips the normal cooldown that would
        // otherwise award the credit, so an unasserted branch here silently destroys a phase's
        // earned accounting.

        function activePhase(hadTool: boolean) {
            const state = eligibleResetState()
            state.contextAwareness.managementPhaseActive = true
            state.phaseReason = "capacity-threshold"
            state.contextAwareness.managementCycleCount = 3
            state.phaseHadManagementTool = hadTool
            return state
        }

        it("R-03: an active phase with a real prior apply settles exactly one, durably", async () => {
            const state = activePhase(true)
            // 3.x persists the settled credit in reset's candidate through the native authority
            // before installing (S-31); v1 marked the coalesced sidecar flush here instead.
            let candidate: any = null
            const result = await handleReset({
                ...cmdCtx(state, makeConfig()),
                persistCandidate: async (value: any) => {
                    candidate = value
                    return true
                },
            })

            assert.equal(result.success, true)
            assert.equal(
                state.contextAwareness.managementCycleCount,
                4,
                "exactly one credit — the retargeted phase's earned cycle, not two and not zero",
            )
            assert.equal(
                candidate?.session.contextAwareness.managementCycleCount,
                4,
                "the settled credit must survive a restart: it is in the persisted candidate",
            )
        })

        it("R-02: an active phase with no prior apply settles nothing", async () => {
            // The discriminating half. Without it, R-03 could pass on a rule that credits every
            // retarget regardless of whether the phase earned anything.
            const state = activePhase(false)

            const result = await handleReset(cmdCtx(state, makeConfig()))

            assert.equal(result.success, true)
            assert.equal(state.contextAwareness.managementCycleCount, 3, "no unearned credit")
            assert.equal(state.persistPending, false, "and nothing to persist")
        })

        it("R-01: a fresh WORK entry settles nothing even with a stale apply flag", async () => {
            // The other half of the conjunction: `phaseHadManagementTool` can be left true by a
            // phase that has already closed, and a WORK-phase entry must not bank it.
            const state = eligibleResetState()
            state.contextAwareness.managementPhaseActive = false
            state.contextAwareness.managementCycleCount = 3
            state.phaseHadManagementTool = true

            const result = await handleReset(cmdCtx(state, makeConfig()))

            assert.equal(result.success, true)
            assert.equal(state.contextAwareness.managementCycleCount, 3)
            assert.equal(state.persistPending, false)
        })

        it("settlement runs BEFORE the transition clears the flag it reads", async () => {
            // Ordering, pinned. §5.1 item 3 sets `phaseHadManagementTool = false` a few lines
            // later; if the settlement were moved below it the branch would be dead and every
            // retarget would silently lose its credit — with no error and no other failing
            // assertion, because the post-state is identical to the R-02 case.
            const state = activePhase(true)

            await handleReset(cmdCtx(state, makeConfig()))

            assert.equal(state.phaseHadManagementTool, false, "the transition did clear it")
            assert.equal(
                state.contextAwareness.managementCycleCount,
                4,
                "yet the credit was still read and banked",
            )
        })
    })

    it("DD-5 (R-2 REVERSED): a nonempty queue refuses entry and nothing is destroyed", async () => {
        // This test previously asserted the DEFECT: entry cleared the agent's staged queue and
        // reported the loss only after the destructive transition had already happened. Reset
        // now refuses outright, and the agent keeps the intent it authored.
        const state = stageQueueFixture()
        state.contextAwareness.activated = true
        state.capacityManagementOccurred = true
        assert.equal(state.stagedOps.length, 3)
        assert.equal(state.stagedPrimaryTargets.size, 3)

        const result = await handleReset(cmdCtx(state, makeConfig()))

        assert.equal(result.success, false)
        assert.match(result.message, /the management queue holds 3 staged operation\(s\)/)
        assert.match(
            result.message,
            /Execute it or use icm-cmd queue-clear; reset made no changes\./,
        )

        // Zero mutation on rejection (§3.3) — the queue survives whole and no transition ran.
        assert.equal(state.stagedOps.length, 3, "staged work must survive a refused reset")
        assert.equal(state.stagedPrimaryTargets.size, 3)
        assert.equal(state.resetActive, false)
        assert.equal(state.allPromoted, false)
        assert.equal(state.contextAwareness.managementPhaseActive, false)
        assert.notEqual(state.phaseReason, "in-session-reset")
    })

    it("DD-19: the queue-rejection diagnostic withholds a total it cannot vouch for", async () => {
        // An INVALID compiled plan carries errors without effects, so there is no authoritative
        // total. The op count stays truthful and the delta clause is replaced rather than
        // fabricated — consumers are forbidden from reading stale sums.
        const state = stageQueueFixture()
        state.contextAwareness.activated = true
        state.capacityManagementOccurred = true
        state.composedPlan = { valid: false, errors: [{ kind: "x" } as any], displaySummaries: [] }

        const result = await handleReset(cmdCtx(state, makeConfig()))

        assert.equal(result.success, false)
        assert.match(result.message, /3 staged operation\(s\); planned effect not fully estimable/)
        assert.doesNotMatch(result.message, /planned delta/)
        assert.equal(state.stagedOps.length, 3)
    })

    it("rejected when reset disabled in config", async () => {
        const state = createSessionState()
        state.resetNoticeShown = true
        const config = makeConfig()
        config.contextAwareness.reset.enabled = false
        const result = await handleReset(cmdCtx(state, config))
        assert.equal(result.success, false)
        assert.match(result.message, /disabled in the current configuration/)
    })
})

// ================================================================
// A1 / A2 / C1: promote re-eligibility, compress union, sunset flag (§6.3/§10.4)
// ================================================================
describe("promote re-eligibility + union (A1/A2/C1)", () => {
    it("rejected when not in management phase", async () => {
        const state = createSessionState()
        state.contextAwareness.managementPhaseActive = false
        const result = await handlePromote(cmdCtx(state, makeConfig(), [], ["msg0005-01NFqK"]))
        assert.equal(result.success, false)
        assert.match(result.message, /Promotion requires active management phase/)
        assert.equal(
            state.turnHasUnresolvedManagementRetry,
            false,
            "inactive gate never creates retry",
        )
        assert.equal(state.managementActivityGeneration, 0)
    })

    it("A1: extract-distilled item re-eligible — removed from manage.toolIds, distillation retained", async () => {
        const state = createSessionState()
        state.contextAwareness.managementPhaseActive = true
        const callID = "toolu_distilled1"
        const ref = "msg0005-" + mintCallIdFragment(callID, [callID])
        state.manageableIdMap.set(ref, callID) // still in frozen map (within-phase)
        seedCurrentOutputRepresentation(state, {
            callId: callID,
            replacement: "[extract-distill output]\n\nDistilled:\nsummary",
        }) // managed
        state.toolParameters.set(callID, {
            tool: "read",
            parameters: { filePath: "/x" },
            step: 0,
            tokenCount: 100,
        })
        // §19 item 11 — promotion takes identity from RAW PARTS. This fixture used to be
        // state-only, which asserted an identity model the CP supersedes: §4.15.5's defect-1
        // string reports "no matching tool part in the conversation", a claim promote can only
        // make by looking there.
        const rawId5 = "raw_msg5"
        state.messageRefs.byRef.set("msg0005", rawId5)
        state.messageRefs.byRawId.set(rawId5, "msg0005")
        const messages5 = [
            makeUserMessage("raw_u5"),
            makeAssistantMessage(rawId5, [
                { type: "tool", callID, tool: "read", state: { status: "completed", output: "x" } },
            ]),
        ]

        const result = await handlePromote(cmdCtx(state, makeConfig(), messages5, [ref]))

        assert.equal(result.success, true)
        // CP-ctx-060 BLOCK 4 — `managed content re-eligible` is deleted: the standing prompt
        // states the re-refinement lifecycle outright ("promote it back to eligible via
        // `icm-cmd promote`, then extract-distill again"), and the agent that typed this ref just
        // performed that step. The journal-body arm now renders the bare row, identical to its
        // raw sibling. The PROPERTY this test is named for — removed from `manage.toolIds`,
        // distillation retained — is asserted below and is untouched.
        assert.match(result.message, /^Promoted for management:\nmsg0005-\w+  read, \/x  ~\d+$/)
        assert.equal(
            state.outputAuthority.outputs.revisions[callID].revisions.at(-1).representation.kind,
            "extract-distill",
            "promotion changes authority without changing the canonical representation",
        )
        assert.equal(typeof state.outputAuthority.outputs.revisions[callID].revisions.at(-1).representation.text, "string", "distillation retained")
        assert.equal(state.promotedCallIds.has(callID), true, "compress override added")
        assert.equal(state.manageableIdMap.get(ref), callID, "remains targetable for re-distill")
        assert.equal(
            state.cliManagementOccurredLastStep,
            true,
            "C1: sunset-reset flag set on success",
        )
        assert.equal(state.managementActivityGeneration, 1)
    })

    it("A1 (defect-2): a C-protected purely-pruned item promotes for compress reach", async () => {
        // REVERSED by §4.15.5. This asserted the reject `content was already removed —
        // nothing to re-manage`, which the CP lists under Removed as a false blocker: a pruned
        // stub still sits in a message compress can fold, so refusing the grant withheld the
        // one operation that remained. The old proposition is superseded design, not a
        // regression — the grant is what changed, and the stub itself must survive it.
        const state = createSessionState()
        state.contextAwareness.managementPhaseActive = true
        const callID = "toolu_pruned1"
        const ref = "msg0006-" + mintCallIdFragment(callID, [callID])
        state.manageableIdMap.set(ref, callID)
        seedCurrentOutputRepresentation(state, { callId: callID })
        // NOT in extractDistillReplacements → purely pruned (the v3 flat-store shape)
        state.toolParameters.set(callID, { tool: "bash", parameters: {}, step: 0, tokenCount: 50 })
        const rawId6 = "raw_msg6"
        state.messageRefs.byRef.set("msg0006", rawId6)
        state.messageRefs.byRawId.set(rawId6, "msg0006")
        const messages6 = [
            makeUserMessage("raw_u6"),
            makeAssistantMessage(rawId6, [
                { type: "tool", callID, tool: "bash", state: { status: "completed", output: "x" } },
            ]),
        ]

        const config = makeConfig()
        config.tools.compress.protectedTools = [...config.tools.compress.protectedTools, "bash"]
        const result = await handlePromote(cmdCtx(state, config, messages6, [ref]))

        assert.equal(result.success, true)
        // CP-ctx-060 BLOCKS 1, 2 — BOTH halves of this pin are retired: the `(pruned stub)` cause
        // by §2's action-changing ruling (the agent's next call is the same whichever of the seven
        // conditions produced the refusal), and the standing anchor sentence by BLOCK 1, with no
        // successor field. What survives is the reach the grant actually bought.
        assert.match(
            result.message,
            /^Promoted for management:\nmsg0006-\w+  bash  ~\d+; compress only$/,
        )
        // The grant must not silently undo the prune: dropping the callID from manage.toolIds
        // would re-inflate the original body as a side effect of granting authority.
        assert.equal(state.outputAuthority.outputs.revisions[callID].revisions.at(-1).representation.kind, "prune", "stub retained — prune not undone")
        assert.equal(state.promotedCallIds.has(callID), true, "compress override added")
        assert.equal(state.cliManagementOccurredLastStep, true, "C1: success sets sunset flag")
        assert.equal(state.managementActivityGeneration, 1)
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
    })

    it("A2: message-ref promotes a compress-only protected tool (union of protection lists)", async () => {
        const state = createSessionState()
        state.contextAwareness.managementPhaseActive = true
        const config = makeConfig()
        config.tools.settings.protectedTools = ["task"]
        config.tools.compress.protectedTools = ["task", "special"]

        const callID = "toolu_special1"
        const compoundRef = "msg0007-" + mintCallIdFragment(callID, [callID])
        // compress-only-protected → present in map (map's protected check uses settings only)
        state.manageableIdMap.set(compoundRef, callID)
        state.toolParameters.set(callID, {
            tool: "special",
            parameters: {},
            step: 0,
            tokenCount: 80,
        })

        const rawId = "raw_msg7"
        state.messageRefs.byRef.set("msg0007", rawId)
        state.messageRefs.byRawId.set(rawId, "msg0007")
        const messages = [
            makeUserMessage("raw_u"),
            makeAssistantMessage(rawId, [
                {
                    type: "tool",
                    callID,
                    tool: "special",
                    state: { status: "completed", output: "x" },
                },
            ]),
        ]

        const result = await handlePromote(cmdCtx(state, config, messages, ["msg0007"]))

        assert.equal(result.success, true)
        // `promoted (compress eligibility)` is listed under Removed in §4.15.5 as
        // split-authority vocabulary — structurally impossible once promotion is ONE binary
        // authority. The union behaviour this test exists to pin is unchanged and is asserted
        // below; only the vocabulary describing the grant is superseded. A raw ordinary
        // completed output takes the kept-verbatim line, so the tool description is what shows.
        // BLOCK 2 — the `: ` head becomes the two-space row head adopted from `enumerate`.
        assert.match(result.message, /msg0007-\w+  special/)
        assert.ok(!result.message.includes("compress eligibility"))
        assert.equal(state.promotedCallIds.has(callID), true, "compress override added")
    })

    it("C1: an all-failure promote does NOT set the sunset-reset flag", async () => {
        const state = createSessionState()
        state.contextAwareness.managementPhaseActive = true
        const result = await handlePromote(cmdCtx(state, makeConfig(), [], ["msg9999-zzzzzz"]))
        assert.equal(result.success, false)
        assert.equal(state.cliManagementOccurredLastStep, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, true)
        assert.equal(state.managementActivityGeneration, 0)
    })

    it("mixed success/failure advances generation once, leaves retry unresolved, and success alone does not resolve prior retry", async () => {
        const state = createSessionState()
        state.contextAwareness.managementPhaseActive = true
        const callID = "toolu_mixed1"
        const ref = "msg0008-" + mintCallIdFragment(callID, [callID])
        state.manageableIdMap.set(ref, callID)
        state.toolParameters.set(callID, { tool: "task", parameters: {}, step: 0, tokenCount: 50 })
        state.turnHasUnresolvedManagementRetry = true
        // Identity from raw parts (§19 item 11) — the valid half of this mixed call needs a
        // real occurrence, or BOTH refs fail and the test stops being mixed at all.
        const rawId8 = "raw_msg8"
        state.messageRefs.byRef.set("msg0008", rawId8)
        state.messageRefs.byRawId.set(rawId8, "msg0008")
        const messages8 = [
            makeUserMessage("raw_u8"),
            makeAssistantMessage(rawId8, [
                { type: "tool", callID, tool: "task", state: { status: "completed", output: "x" } },
            ]),
        ]

        const result = await handlePromote(
            cmdCtx(state, makeConfig(), messages8, [ref, "msg9999-zzzzzz"]),
        )

        assert.equal(result.success, false)
        assert.equal(state.promotedCallIds.has(callID), true)
        assert.equal(state.managementActivityGeneration, 1)
        assert.equal(state.turnHasUnresolvedManagementRetry, true)
    })
})

// ================================================================
// Queue-clear CLI command
// ================================================================
describe("queue-clear CLI command", () => {
    it("is registered for IPC and CLI/slash validation", () => {
        assert.ok(ICM_CLI_COMMANDS.includes("queue-clear"))
    })

    it("CLI usage text includes queue-clear", () => {
        const cliSource = readFileSync(new URL("../lib/cli.ts", import.meta.url), "utf8")
        assert.match(cliSource, /queue-clear \[tool\]\s+Clear queued management operations/)
    })

    it("fails outside management phase", () => {
        const state = stageQueueFixture()
        state.contextAwareness.managementPhaseActive = false

        const result = handleQueueClear(state, [], noopLogger, [], makeConfig())

        assert.equal(result.success, false)
        assert.match(result.message, /requires active management phase/)
        assert.equal(state.stagedOps.length, 3)
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
        assert.equal(state.managementActivityGeneration, 3)
    })

    it("rejects invalid tool arguments with usage guidance", () => {
        const state = stageQueueFixture()
        state.contextAwareness.managementPhaseActive = true

        const result = handleQueueClear(state, ["distill"], noopLogger, [], makeConfig())

        assert.equal(result.success, false)
        assert.match(
            result.message,
            /Usage: icm-cmd queue-clear \[prune\|extract-distill\|compress\]/,
        )
        assert.equal(state.stagedOps.length, 3)
        assert.equal(state.turnHasUnresolvedManagementRetry, true)
        assert.equal(state.managementActivityGeneration, 3)
    })

    it("handles an already-empty queue without setting the status rider", () => {
        const state = createSessionState()
        state.contextAwareness.managementPhaseActive = true
        state.turnHasUnresolvedManagementRetry = true

        const result = handleQueueClear(state, [], noopLogger, [], makeConfig())

        assert.equal(result.success, true)
        assert.equal(result.message, "Queue is already empty.")
        assert.equal(state.stagedOps.length, 0)
        assert.equal(state.cliManagementOccurredLastStep, false)
        assert.equal(state.managementStatusDueThisStep, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
        assert.equal(state.managementActivityGeneration, 0)
    })

    it("scoped no-op clear does not set the status rider", () => {
        const state = createSessionState()
        state.contextAwareness.managementPhaseActive = true
        stageOperation(state, {
            tool: "prune",
            callIDs: ["call-prune-only"],
            plannedDelta: 100,
            origins: new Map(),
        })
        state.cliManagementOccurredLastStep = false
        state.managementStatusDueThisStep = false
        state.turnHasUnresolvedManagementRetry = true

        const result = handleQueueClear(state, ["compress"], noopLogger, [], makeConfig())

        assert.equal(result.success, true)
        assert.equal(result.message, "No staged compress operations to clear.")
        assert.equal(state.stagedOps.length, 1)
        assert.equal(state.stagedPrimaryTargets.has("call-prune-only"), true)
        assert.equal(state.cliManagementOccurredLastStep, false)
        assert.equal(state.managementStatusDueThisStep, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
        assert.equal(state.managementActivityGeneration, 1, "no-op clear does not advance")
    })

    it("bare clear removes all staged ops and clears primary targets", () => {
        const state = stageQueueFixture()
        state.contextAwareness.managementPhaseActive = true

        const result = handleQueueClear(state, [], noopLogger, [], makeConfig())

        assert.equal(result.success, true)
        assert.equal(result.message, "Cleared 3 staged operation(s).")
        assert.equal(state.stagedOps.length, 0)
        assert.equal(state.stagedPrimaryTargets.size, 0)
        assert.equal(state.cliManagementOccurredLastStep, true)
        assert.equal(state.managementStatusDueThisStep, true)
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
        assert.equal(state.managementActivityGeneration, 4, "three stages plus one nonempty clear")
    })

    it("per-tool clear removes prune ops only and recompiles the heterogeneous remainder", () => {
        const state = stageQueueFixture()
        state.contextAwareness.managementPhaseActive = true

        const result = handleQueueClear(
            state,
            ["prune"],
            noopLogger,
            stagedQueueMessages(),
            makeConfig(),
        )

        assert.equal(result.success, true)
        assert.equal(result.message, "Cleared 1 staged prune operation(s).")
        assert.deepEqual(
            state.stagedOps.map((op: any) => op.tool),
            ["extract-distill", "compress"],
        )
        assert.deepEqual([...state.stagedPrimaryTargets], ["call-distill"])
        assert.equal(state.composedPlan.valid, true)
        assert.equal(state.composedPlan.empty, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
    })

    it("per-tool clear removes compress ops only and preserves all primary targets", () => {
        const state = stageQueueFixture()
        state.contextAwareness.managementPhaseActive = true

        const result = handleQueueClear(
            state,
            ["compress"],
            noopLogger,
            stagedQueueMessages(),
            makeConfig(),
        )

        assert.equal(result.success, true)
        assert.equal(result.message, "Cleared 1 staged compress operation(s).")
        assert.deepEqual(
            state.stagedOps.map((op: any) => op.tool),
            ["prune", "extract-distill"],
        )
        assert.deepEqual([...state.stagedPrimaryTargets].sort(), [
            "call-distill",
            "call-prune-a",
            "call-prune-b",
        ])
        assert.equal(state.composedPlan.valid, true)
        assert.equal(state.composedPlan.empty, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
    })

    it("reports and retains an invalid scoped-clear remainder with every compiler error", () => {
        const state = createSessionState()
        state.contextAwareness.managementPhaseActive = true
        stageOperation(state, {
            tool: "prune",
            callIDs: ["call-visible-keyless"],
            plannedDelta: 100,
            origins: new Map(),
        })
        stageOperation(state, {
            tool: "compress",
            anchorMessageId: "removed-anchor",
            expandedSummary: "removed summary",
            consumedBlockIds: [],
            manageableToolIds: [],
            manageableMessageIds: ["removed-anchor"],
            preserveCallIds: [],
            outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] },
            guardCurrentTurn: true,
            newSummaryTokens: 10,
            liveRemoved: 100,
            plannedDelta: 90,
            origins: new Map(),
            authoredKey: authoredKey("call-removed-compress"),
        })
        const logEntries: Array<{ message: string; details: any }> = []
        const logger = {
            ...noopLogger,
            info(message: string, details: any) {
                logEntries.push({ message, details })
            },
        }

        const result = handleQueueClear(
            state,
            ["compress"],
            logger,
            queueTargetMessages("call-visible-keyless"),
            makeConfig(),
        )

        assert.equal(result.success, true)
        assert.equal(state.stagedOps.length, 1, "the invalid remainder is retained")
        assert.equal(state.stagedOps[0]?.tool, "prune")
        assert.deepEqual([...state.stagedPrimaryTargets], ["call-visible-keyless"])
        assert.equal(state.composedPlan.valid, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, true)
        assert.equal(state.cliManagementOccurredLastStep, true)
        assert.equal(state.managementStatusDueThisStep, true)
        assert.equal(state.managementActivityGeneration, 3, "two stages plus the effective clear")

        assert.equal(state.composedPlan.valid, false)
        if (state.composedPlan.valid) assert.fail("fixture must retain an invalid plan")
        const compilerMessages = state.composedPlan.errors.map((error: any) => error.message)
        assert.deepEqual(compilerMessages, [
            "Staged prune (seq 1) has no §2.14 authored key, so its record could not be ordered or identified at commit.",
        ])
        assert.equal(
            result.message,
            `Cleared 1 staged operation(s). 1 operation(s) remain, but the queue is invalid and cannot execute: ${compilerMessages.join("; ")}. Clear and re-queue the affected operations, or run \`icm-cmd queue-clear\` with no argument to clear the whole queue.`,
        )
        assert.doesNotMatch(result.message, /cleared nothing/i)
        assert.match(result.message, /Clear and re-queue the affected operations/)
        assert.match(result.message, /queue-clear` with no argument to clear the whole queue/)

        const queueLog = logEntries.find((entry) => entry.message === "Queue cleared")
        assert.ok(queueLog)
        assert.equal(queueLog.details.remainingPlanValid, false)
        assert.deepEqual(queueLog.details.planErrors, [
            {
                seq: 1,
                code: "missing-authored-key",
                message: compilerMessages[0],
            },
        ])
    })

    it("keeps the existing byte-exact result when a scoped clear leaves a valid remainder", () => {
        const state = createSessionState()
        state.contextAwareness.managementPhaseActive = true
        stageOperation(state, {
            tool: "prune",
            callIDs: ["call-valid-remainder"],
            plannedDelta: 100,
            origins: new Map(),
            authoredKey: authoredKey("call-author-prune"),
        })
        stageOperation(state, {
            tool: "compress",
            anchorMessageId: "removed-anchor",
            expandedSummary: "removed summary",
            consumedBlockIds: [],
            manageableToolIds: [],
            manageableMessageIds: ["removed-anchor"],
            preserveCallIds: [],
            outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] },
            guardCurrentTurn: true,
            newSummaryTokens: 10,
            liveRemoved: 100,
            plannedDelta: 90,
            origins: new Map(),
            authoredKey: authoredKey("call-removed-compress"),
        })

        const result = handleQueueClear(
            state,
            ["compress"],
            noopLogger,
            queueTargetMessages("call-valid-remainder"),
            makeConfig(),
        )

        assert.equal(result.success, true)
        assert.equal(result.message, "Cleared 1 staged compress operation(s).")
        assert.deepEqual(
            state.stagedOps.map((op: any) => op.tool),
            ["prune"],
        )
        assert.deepEqual([...state.stagedPrimaryTargets], ["call-valid-remainder"])
        assert.equal(state.composedPlan.valid, true)
        assert.equal(state.composedPlan.empty, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
    })

    it("keeps the existing byte-exact valid branch when a scoped clear empties the queue", () => {
        const state = createSessionState()
        state.contextAwareness.managementPhaseActive = true
        stageOperation(state, {
            tool: "prune",
            callIDs: ["call-only-prune"],
            plannedDelta: 100,
            origins: new Map(),
        })
        state.turnHasUnresolvedManagementRetry = true

        const result = handleQueueClear(state, ["prune"], noopLogger, [], makeConfig())

        assert.equal(result.success, true)
        assert.equal(result.message, "Cleared 1 staged prune operation(s).")
        assert.equal(state.stagedOps.length, 0)
        assert.equal(state.stagedPrimaryTargets.size, 0)
        assert.deepEqual(state.composedPlan, { valid: true, empty: true, displaySummaries: [] })
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
    })
})

// ================================================================
// C2: no-tool management exit notice (E.4b) via insertManagementContext
// ================================================================
describe("no-tool management exit notice (C2)", () => {
    function cooldownState(phaseHadTool: boolean, exitTier: number): any {
        const state = createSessionState()
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.contextAwareness.managementCycleCount = 0
        state.cooldownPending = true
        state.resetActive = false
        state.phaseHadManagementTool = phaseHadTool
        state.lastExitTier = exitTier
        state.phaseReason = "optimization-checkpoint"
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.contextAwareness.lastTokenCount = 500_000
        state.contextAwareness.lastUsagePct = 50
        return state
    }

    it("no tool used → neutral E.4b notice, no cycle increment", () => {
        const state = cooldownState(false, 3) // sunset exit, no tool
        const messages = [makeUserMessage("raw_u1")]
        insertManagementContext(state, makeConfig(), noopLogger, messages)

        const injected = collectInjectedText(messages)
        assert.match(
            injected,
            /Management phase closed — no management this cycle/,
            "E.4b neutral notice (phase-truthful)",
        )
        assert.doesNotMatch(injected, /Management cycle \d+ complete/, "no E.4 cycle notice")
        assert.equal(state.contextAwareness.managementCycleCount, 0, "cycle count NOT incremented")
        assert.equal(state.contextAwareness.managementPhaseActive, false, "phase closed")
    })

    it("tool used → E.4 cycle-complete notice + cycle increment", () => {
        const state = cooldownState(true, 2) // turn-end exit, tool succeeded
        const messages = [makeUserMessage("raw_u2")]
        insertManagementContext(state, makeConfig(), noopLogger, messages)

        const injected = collectInjectedText(messages)
        assert.match(injected, /Management complete/, "E.4 concluding notice (variant a)")
        assert.equal(state.contextAwareness.managementCycleCount, 1, "cycle count incremented")
    })

    it("sunset close has ordinary feedback without the retired E.7 notice", () => {
        const state = cooldownState(false, 3)
        const messages = [makeUserMessage("raw_u3")]
        insertManagementContext(state, makeConfig(), noopLogger, messages)

        const injected = collectInjectedText(messages)
        assert.doesNotMatch(injected, /per-cycle retention floor/)
        assert.match(injected, /Management phase closed — no management this cycle/)
    })
})

// ================================================================
// B6: manageable-items base is DURABLE during management (every step)
// ================================================================
describe("manageable-items base durable during management (B6)", () => {
    function listState(): any {
        const state = createSessionState()
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.phaseReason = "optimization-checkpoint"
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.contextAwareness.lastTokenCount = 500_000
        state.contextAwareness.lastUsagePct = 50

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

    function baseMessages(rawId: string, callID: string): any[] {
        return [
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
    }

    // CP-ctx-047 step 6 — TWO OF B6's THREE TESTS ARE RETIRED, AND THE REASON MATTERS.
    //
    // B6 was a claim about the LIST: injected once at entry, re-rendered byte-identically every
    // management step, re-armed by clearing `managementListInitialized` at phase exit. Step 6
    // deletes the entry freeze, the wrapper and that field, so:
    //
    //   - "base injected at entry AND re-rendered byte-identically" is retired. Its subject was
    //     the entry freeze itself, which is not merely removed but removed as UNSOUND: the drift
    //     item "Byte-stability does not protect cache in the request-only tail — position does"
    //     records `inject.ts:911`'s "byte-identical to entry → cache-safe" as resting on a false
    //     premise, since bookmarks sit on the last two DURABLE messages and request-only content
    //     falls after them regardless of its bytes. Re-pointing a byte-stability assertion at some
    //     other surface would have preserved the defect, not the guard.
    //   - "flag cleared on phase exit re-arms the list" is retired with its field. Phase-exit
    //     canonicalization is still asserted exhaustively by the D2 shared-field snapshot at the
    //     bottom of this file, and by `tests/phase-lifecycle.test.ts`.
    //
    // The THIRD test's property is real and survives, so it is kept and strengthened below.

    it("a managed item stops being advertised on the next step", () => {
        const { state, callID, rawId } = listState()
        const NONE_ELIGIBLE =
            /No tool outputs or Task callback regions currently eligible for extract-distill or prune\./

        // ENTRY: one eligible output, so the carrier must NOT claim the population is empty.
        // This is the positive control the old `msg0001-` ref match used to provide. It is
        // load-bearing, not symmetry: without it the assertion after management passes on a
        // fixture that never had an eligible output at all — which is exactly the failure a
        // removal makes easy, since the ref it used to look for no longer appears anywhere.
        const m1 = baseMessages(rawId, callID)
        insertManagementContext(state, makeConfig(), noopLogger, m1)
        assert.doesNotMatch(collectInjectedText(m1), NONE_ELIGIBLE, "FIXTURE GUARD: entry has an eligible output")

        // The agent manages (prunes) the only eligible item.
        seedCurrentOutputRepresentation(state, { callId: callID })
        const m2 = baseMessages(rawId, callID)
        insertManagementContext(state, makeConfig(), noopLogger, m2)

        // CP-ctx-047 §3.5/C: the starvation text is derived from the eligible POPULATION, not from
        // a render happening to be empty — which is why this property outlived the render it was
        // originally observed through.
        assert.match(
            collectInjectedText(m2),
            NONE_ELIGIBLE,
            "§3.5: the carrier states the none-eligible claim from the population",
        )
    })
})

// ================================================================
// D2: both cooldown branches route through exitManagementPhase
// ================================================================
describe("D2: exitManagementPhase shared by both cooldown branches", () => {
    const read13 = (s: any) => ({
        cooldownPending: s.cooldownPending,
        managementPhaseActive: s.contextAwareness.managementPhaseActive,
        managementPhaseShown: s.contextAwareness.managementPhaseShown,
        stepsSinceManagement: s.stepsSinceManagement,
        promotedCallIdsSize: s.promotedCallIds.size,
        phaseReason: s.phaseReason,
        manageableIdMapSize: s.manageableIdMap.size,
        manageableIdMapFrozen: s.manageableIdMapFrozen,
        lastExitTier: s.lastExitTier,
        phaseHadManagementTool: s.phaseHadManagementTool,
        cliManagementOccurredLastStep: s.cliManagementOccurredLastStep,
    })
    const CANONICAL = {
        cooldownPending: false,
        managementPhaseActive: false,
        managementPhaseShown: false,
        stepsSinceManagement: 0,
        promotedCallIdsSize: 0,
        phaseReason: null,
        manageableIdMapSize: 0,
        manageableIdMapFrozen: false,
        lastExitTier: null,
        phaseHadManagementTool: false,
        cliManagementOccurredLastStep: false,
    }

    // A management phase at exit, with every shared field dirty.
    function dirtyExitState(): any {
        const s = createSessionState()
        s.contextAwareness.activated = true
        s.contextAwareness.managementPhaseActive = true
        s.contextAwareness.managementPhaseShown = true
        s.cooldownPending = true
        s.phaseHadManagementTool = true
        s.lastExitTier = 2
        s.promotedCallIds.add("toolu_z")
        s.manageableIdMap.set("msg0001-aaaaaa", "toolu_z")
        s.manageableIdMapFrozen = true
        s.stepsSinceManagement = 4
        s.cliManagementOccurredLastStep = true
        s.modelContextLimit = 1_000_000
        s.contextAwareness.usableCapacity = 1_000_000
        s.contextAwareness.lastTokenCount = 500_000
        s.contextAwareness.lastUsagePct = 50
        return s
    }

    // CP-ctx-047 step 6: 13 → 12. `managementListInitialized` left this snapshot with the
    // `<manageable-outputs>` list that owned it — deleted from `SessionState`, so the type checker
    // now refuses its reintroduction. The snapshot's contract is unchanged: it still asserts the
    // two exit branches canonicalize IDENTICALLY and that both match the canonical values, so a
    // missed clear on either branch still fails here.
    it("reset-completion and normal-cooldown leave the 12 shared fields identical + canonical", () => {
        // Normal cooldown exit (this is also the capacity-path exit — P3 oracle).
        const normal = dirtyExitState()
        normal.resetActive = false
        normal.phaseReason = "capacity-threshold"
        insertManagementContext(normal, makeConfig(), noopLogger, [makeUserMessage("u_n")])

        // Reset-completion exit.
        const reset = dirtyExitState()
        reset.resetActive = true
        reset.allPromoted = true
        reset.phaseReason = "in-session-reset"
        insertManagementContext(reset, makeConfig(), noopLogger, [makeUserMessage("u_r")])

        assert.deepEqual(
            read13(normal),
            read13(reset),
            "both branches canonicalize the 13 shared fields identically",
        )
        assert.deepEqual(read13(normal), CANONICAL, "and match the canonical post-exit state")
    })
})
