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
 * NOTE: `turnHadSuccessfulManagement` is intentionally NOT reset here — it is a
 * per-TURN field (reset at turn boundary, hooks.ts) that drives Tier-2 turn-end
 * closure across within-turn phases, not a per-phase field. Reset entry (D1) clears
 * it deliberately; phase exit must not.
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
}
