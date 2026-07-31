/**
 * ICM reset CLI command handler.
 * Initiates in-session reset for full context management.
 *
 * CLI command (NOT a registered tool) — requires deliberate, prompt-informed
 * invocation. Anti-eagerness by design (§8.1).
 *
 * Reset leverages existing v2 mechanisms:
 *   - allPromoted: bypasses all protection checks
 *   - Hard floor suspended via resetActive flag
 *   - Turn protection bypassed during reset
 *   - Management phase with phaseReason "in-session-reset"
 *
 * Gated access (§13.5.1): agents learn about reset ONLY through one-shot
 * notice E.12, injected when trigger criteria are met.
 */

import type { SessionState, WithParts } from "../state"
import type { PluginConfig } from "../config"
import type { Logger } from "../logger"
// sendIgnoredMessage removed — handlers called from IPC server (F46).
// Feedback via IPC JSON response + hook injection on next step.
import type { CommandResult } from "./types"
import { clearStagedOps } from "../state/staged-queue"

export interface ResetContext {
    client: any
    state: SessionState
    config: PluginConfig
    logger: Logger
    sessionId: string
    messages: WithParts[]
}

export async function handleReset(ctx: ResetContext): Promise<CommandResult> {
    const { state, config, logger } = ctx

    // === VALIDATION (§13.5.3, E.13) ===

    // Already in reset
    if (state.resetActive) {
        const message = "icm-cmd reset unavailable: reset already active."
        logger.info("reset rejected — already active")
        return { success: false, message }
    }

    // Reset disabled in config
    if (!config.contextAwareness.reset.enabled) {
        const message = "In-session reset is disabled in the current configuration."
        logger.info("reset rejected — disabled in config")
        return { success: false, message }
    }

    // B3 (§13.5.3, E.13): criteria gate. resetNoticeShown is the single source of truth —
    // it is set only when the E.12 notice fired (criteria met, §13.5.2). There is NO
    // user-directed bypass: the handler enforces criteria for ALL invocations. This gate
    // also guarantees the agent saw the E.12 state-persistence MUST before any reset proceeds.
    if (!state.resetNoticeShown) {
        const message =
            "icm-cmd reset unavailable: reset criteria not yet met. Continue with normal management."
        logger.info("reset rejected — criteria not met (resetNoticeShown false)")
        return { success: false, message }
    }

    // Invariant: a reset should not be initiated mid-cooldown — the prior injection should
    // have consumed cooldownPending. Surface a violation rather than silently overriding.
    if (state.cooldownPending) {
        logger.warn("INVARIANT: cooldownPending true at reset command time", {
            cooldownPending: state.cooldownPending,
        })
    }

    // === STATE TRANSITION (§13.5.3) ===

    // A3: rebuild the frozen manageable map under all-promote. Clearing the frozen flag
    // forces buildManageableIdMap to re-run on the next injection with allPromoted active,
    // so formerly-protected items enter the list. The manage.toolIds skip stays intact, so
    // managed/auto-removed content is correctly excluded (P4).
    state.manageableIdMap.clear()
    state.manageableIdMapFrozen = false
    state.promotedCallIds.clear()

    // Step 1: allPromoted — bypasses protected-tool + step-protection checks for EXISTING
    // content (does NOT resurrect managed content or auto-removals; file-path safeguards stay — P4)
    state.allPromoted = true

    // Step 2: resetActive — gates reset-specific behavior (and hard-floor suspension)
    state.resetActive = true

    // D1: reset phase-local exit/management state so stale values from a prior management
    // phase cannot cause premature closure during reset review/planning (defect 4).
    state.stepsSinceManagement = 0
    state.managementActivityGeneration = 0
    state.turnBoundaryExit = false
    state.turnBoundaryGeneration = null
    state.turnBoundaryVoluntary = false
    state.turnHasUnresolvedManagementRetry = false
    state.lastExitTier = null
    state.phaseHadManagementTool = false
    state.managementListInitialized = false
    state.entryListLines = []
    state.entryListOverflow = ""
    state.cliManagementOccurredLastStep = false

    const clearedQueue = state.stagedOps.length
    const clearedPlanned = state.stagedOps.reduce((sum, op) => sum + op.plannedDelta, 0)
    clearStagedOps(state)
    if (clearedQueue > 0) {
        logger.info("Reset cleared pre-reset staged queue", { clearedQueue, clearedPlanned })
    }

    // CP-ICM-sticky-baseline-accounting (MED-3): clear any PRE-EXISTING baseline at reset
    // INITIATION (a stale hold from prior management must not survive into the reset). NOT
    // cleared at reset completion — that would erase the reset op's own fresh post-op baseline.
    state.contextAwareness.postManagementBaseline = null
    state.postManagementBaselineNeedsValidation = false // uniform with resetOnCompaction (clears both)
    // CP-ICM-reasoning-token-overflow-accounting (M3): clear the paired carry alongside the nulled
    // baseline, else the live carry orphans and leaks into the next projection as phantom reasoning.
    state.contextAwareness.overflowReasoningCarry = 0

    // Step 3: Close assessment if active
    if (state.assessmentCheckpointActive) {
        state.assessmentCheckpointActive = false
        state.assessmentStepCounter = 0
        state.assessmentCompletePending = false
    }

    // Step 4: Enter management phase. No self-activation — reset is reachable only after
    // resetNoticeShown, which requires prior ICM activation (B2/B3 verified foundation).
    state.contextAwareness.managementPhaseActive = true
    state.phaseReason = "in-session-reset"

    // Step 5: Capture managementEntryTokenCount (for relative hard floor — suspended during reset)
    state.managementEntryTokenCount = state.contextAwareness.lastTokenCount ?? 0

    // CP-ICM-cache-injection-gating (audit M2): reset typically starts INSIDE an already-active
    // management phase, so managementPhaseEntryThisStep is false next transform and the status
    // line would not accompany the reset manageable-items list. Flag the status as due so the
    // phase-transition + list-refresh event carries status. Independent of the sunset-reset flag.
    state.managementStatusDueThisStep = true

    logger.info("In-session reset initiated", {
        phaseReason: state.phaseReason,
        entryTokens: state.managementEntryTokenCount,
        resetCount: state.resetCount,
    })

    const message =
        "In-session reset initiated. All content eligible for management. Hard floor suspended. Review context, plan management in batches, execute in close sequence." +
        (clearedQueue > 0 ? ` Cleared ${clearedQueue} pre-reset queued operation(s).` : "")
    return { success: true, message }
}
