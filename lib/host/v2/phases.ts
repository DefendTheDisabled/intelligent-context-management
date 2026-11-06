import type { PluginConfig } from "../../config"
import { ensureEnrolledContextAwarenessPolicy } from "../../config"
import type { Logger } from "../../logger"
import type { SessionState } from "../../state/types"
import { markPersistPending } from "../../state/persistence"
import { recordPhaseZeroings } from "../../state/accumulation-zeroing"
import { reconcilePhaseOnFigure } from "../../messages/sync"
import { enterCapacityPhaseOnFigure } from "../../hooks"
import { icmReceiptDecisionHeld } from "./state-commit"

/** v1's post-withholding severity only, not another phase/cadence reconciliation. */
export function refreshIcmV2CriticalOnOverflowFigure(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    figure: number | null | undefined,
    effectiveBoundary: number | null,
) {
    if (figure == null) return
    const policy = ensureEnrolledContextAwarenessPolicy(state, config.contextAwareness,
        (message, details) => logger.warn(message, details))
    if (policy && policy.thresholds.critical > 0) {
        const usable = state.contextAwareness.usableCapacity ?? state.modelContextLimit ?? effectiveBoundary
        if (usable === null) return
        state.contextAwareness.criticalActive =
            Math.round((figure / usable) * 100) >= policy.thresholds.critical
    }
}

/** M2a installs its current transform-time figure and accumulation arithmetic in
 * the existing v1 fields. This is the unchanged phase kernel's mechanical applier,
 * not a second counter. The context driver calls it once per new response row. */
export function reconcileIcmV2Phases(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    input: { isNewTurn: boolean; freezeOrdinaryDecisions: boolean; resetsAccumulation: boolean; overflowPending?: boolean },
) {
    const { overflowPending, ...rest } = input
    // F1-R1 backstop: a revert's receipt decision that began after the figure settled it (microtask hops,
    // no read) may re-arm this phase's notice cadence. Make no ordinary decision on its stale cadence: v1's
    // own freeze; the next row decides on the settled one. Synchronous with the decisions it guards.
    const deferred = icmReceiptDecisionHeld(state)
    if (deferred) logger.info("ICM phase decisions deferred one row behind a revert's notice-receipt decision")
    const observation = { ...rest, freezeOrdinaryDecisions: rest.freezeOrdinaryDecisions || deferred }
    const policy = ensureEnrolledContextAwarenessPolicy(
        state,
        config.contextAwareness,
        (message, detail) => logger.warn(message, detail),
    )
    const count = state.contextAwareness.lastTokenCount
    if (!policy || count === null) return undefined
    const usable = state.contextAwareness.usableCapacity ?? 0
    const pct = usable > 0 ? Math.round((count / usable) * 100) : 0
    const next = reconcilePhaseOnFigure({
        state,
        config,
        policy,
        contextLimit: state.modelContextLimit ?? 0,
        count,
        usable,
        thresholdPct: pct,
        rawThresholdPct: pct,
        ...observation,
        accumulation: {
            counter: state.accumulationCounter,
            anchor: state.accumulationAnchor,
            needsDerive: state.accumulationNeedsDerive,
        },
    })
    Object.assign(state.contextAwareness, {
        activated: next.nextActivated,
        criticalActive: next.nextCriticalActive,
        managementPhaseActive: next.nextManagementPhaseActive,
        advisoryShown: next.nextAdvisoryShown,
        managementPhaseShown: next.nextManagementPhaseShown,
        criticalShown: next.nextCriticalShown,
    })
    Object.assign(state, {
        accumulationCounter: next.nextCounter,
        accumulationAnchor: next.nextAnchor,
        accumulationNeedsDerive: next.nextNeedsDerive,
        assessmentCheckpointActive: next.nextCheckpointActive,
        checkpointEpoch: next.nextCheckpointEpoch,
        initManagementUsedThisEpoch: next.nextInitManagementUsedThisEpoch,
        assessmentStepCounter: next.nextAssessmentStepCounter,
        assessmentCompletePending: next.nextAssessmentCompletePending,
        phaseReason: next.nextPhaseReason,
        stepsSinceManagement: next.nextStepsSinceManagement,
        turnBoundaryExit: next.nextTurnBoundaryExit,
        turnBoundaryGeneration: next.nextTurnBoundaryGeneration,
        turnBoundaryVoluntary: next.nextTurnBoundaryVoluntary,
        executeCompletedPendingExit: next.nextExecuteCompletedPendingExit,
        cooldownPending: next.nextCooldownPending,
        lastExitTier: next.nextLastExitTier,
        cliManagementOccurredLastStep: next.nextCliManagementOccurredLastStep,
    })
    for (const reason of next.durableReasons) markPersistPending(state, reason)
    // R41 Phase A: forward each source event of THIS call once - the caller's currency input and the
    // kernel's own flags - as serial edges on the state, never as a latch that outlives the row.
    recordPhaseZeroings(state, {
        resetsAccumulation: input.resetsAccumulation,
        checkpointFired: next.checkpointFired,
        capacityEntered: next.capacityEntered,
    })
    // v1's separate capacity-figure crossing, including its image-only exclusion.
    if (!overflowPending) enterCapacityPhaseOnFigure(state, config, logger, observation.freezeOrdinaryDecisions)
    state.managementPhaseEntryThisStep =
        state.contextAwareness.managementPhaseActive && !state.managementPhaseActiveLastStep
    if (next.checkpointFired)
        logger.info("Assessment checkpoint fired", {
            epoch: state.checkpointEpoch,
            interval: next.accumulationInterval,
        })
    if (next.assessmentClosed === "turn-boundary") logger.info("Assessment closed — turn boundary")
    else if (next.assessmentClosed === "step-limit")
        logger.info("Assessment closed — step limit", { steps: state.assessmentStepCounter })
    else if (next.assessmentClosed === "capacity-override")
        logger.info("Assessment closed — capacity threshold override")
    if (next.activationReason === "assessment-checkpoint")
        logger.info("ICM activated — assessment checkpoint event")
    else if (next.activationReason === "capacity-threshold")
        logger.info("ICM activated — capacity threshold event")
    if (next.capacityEntered)
        logger.info("Management cycle entered", {
            thresholdPct: pct,
            cycleCount: state.contextAwareness.managementCycleCount,
            phaseReason: state.phaseReason,
        })
    if (next.exited)
        logger.info(
            `Management cycle ended — ${
                next.exitTier === 0
                    ? "execute-management completion"
                    : next.exitTier === 2
                      ? "turn-end closure"
                      : "within-turn sunset"
            }`,
            {
                thresholdPct: pct,
                exitTier: next.exitTier,
                ...(next.exitTier === 3
                    ? { stepsSinceManagement: state.stepsSinceManagement }
                    : {}),
            },
        )
    return next
}
