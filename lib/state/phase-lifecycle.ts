import type { SessionState } from "./types"

/**
 * Shared management-phase EXIT cleanup (CP-ICM-cli-gating D2).
 *
 * Extracted verbatim from the two cooldown branches in `messages/inject.ts`
 * (reset-completion and normal cooldown), which previously duplicated these 13
 * field resets identically. Centralizing them prevents the divergence hazard that
 * Stage 1 exposed (the two new fields had to be added to BOTH branches).
 *
 * This helper owns ONLY the cleanup shared by both branches. The following stay
 * inline at each call site because they differ between branches (or must be ordered
 * around captures):
 *   - reset-specific resets (allPromoted, resetActive, resetCount++, accumulationCounter,
 *     managementCycleCount=0, capacityManagementOccurred, initManagementUsedThisEpoch,
 *     assessmentCheckpointActive, resetNoticeShown) — reset-completion branch only
 *   - cycle-count handling (capture before zero vs. conditional ++ then capture)
 *   - capacityManagementOccurred (normal branch, conditioned on phaseReason)
 *   - notice emission (E.4 vs E.7/E.4b/E.4) and logging
 *
 * `lastObservedTerminalAssistantId` is intentionally NOT reset here. It is
 * session-local duplicate-observation protection, not phase authority.
 *
 * Behavior-neutral: a literal extraction. Callers must read any soon-to-be-cleared
 * fields (`phaseReason`, `lastExitTier`) BEFORE invoking this helper.
 */
export function exitManagementPhase(state: SessionState): void {
    state.cooldownPending = false
    state.contextAwareness.managementPhaseActive = false
    state.contextAwareness.managementPhaseShown = false
    state.stepsSinceManagement = 0
    state.promotedCallIds.clear()
    state.phaseReason = null
    state.manageableIdMap.clear()
    state.manageableIdMapFrozen = false
    state.lastExitTier = null
    state.phaseHadManagementTool = false
    state.managementListInitialized = false
    state.entryListLines = []
    state.entryListOverflow = ""
    state.stagedOps = []
    state.stagedPrimaryTargets.clear()
    state.executeCompletedPendingExit = false
    state.cliManagementOccurredLastStep = false
    state.overflowEventThisStep = false
    state.overflowQueueAppliedThisStep = undefined
    state.lastOverflowProjection = undefined
    // CP-ICM-capacity-list-refresh: phase-local surfacing state (must-fix 9)
    state.manageableListSurfacedRefs.clear()
    state.capacitySurfaceCounter = 0
    state.capacityRearmCount = 0
    state.managementActivityGeneration = 0
    clearTurnBoundary(state)
    state.turnHasUnresolvedManagementRetry = false
}

/** Clear every field carried by a terminal-assistant boundary signal. */
export function clearTurnBoundary(state: SessionState): void {
    state.turnBoundaryExit = false
    state.turnBoundaryGeneration = null
    state.turnBoundaryVoluntary = false
}

/**
 * Shared stay-open transition for every provisional-exit unwind (CP-042 §4.4).
 * Deliberately leaves phase authority, queue, promotion, complete-application
 * evidence, and caller-owned retry state intact.
 */
export function stayOpenManagementPhase(state: SessionState): void {
    state.cooldownPending = false
    state.lastExitTier = null
    state.stepsSinceManagement = 0
    clearTurnBoundary(state)
}

/**
 * Minimum CP-042 routing for a reset that closes before any queue application.
 * Precondition: resetActive && !phaseHadManagementTool. Reset maturity, capacity,
 * grant, and count evidence deliberately remain untouched for CP-036.
 */
export function cancelUnappliedReset(state: SessionState): void {
    state.allPromoted = false
    state.resetActive = false
    exitManagementPhase(state)
}
