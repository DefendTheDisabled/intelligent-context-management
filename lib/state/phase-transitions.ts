/**
 * Pure functions for management phase transition evaluation.
 * Extracted from hooks.ts for testability (deterministic scenario tests
 * for the four-tier exit hierarchy).
 *
 * Four-tier exit hierarchy:
 *   Tier 0: execute-management completion signal (after PATH A authority)
 *   Tier 1: Hard floor (thresholdPct < overManagementFloor)
 *   Tier 2: Turn-end closure (turnBoundaryExit signal)
 *   Tier 3: Within-turn sunset (steps since last management >= sunsetTurns)
 */

// Single-homed in `types.ts` (CP-038 §2.8 / F-45) and re-exported here so existing
// importers of `ExitTier` from this module are unaffected.
export type { ExitTier } from "./types"
import type { ExitTier } from "./types"

export type TerminalGrade = "V" | "I"

export interface ExitEvaluationInput {
    /** Compact has neither the hard-floor closer nor the six-step sunset. */
    compact?: boolean
    /** Only a response generated after the phase notice's first sight can close its lifetime. */
    noticeEvidence?: boolean
    /** Exact compact boundary, including reserve form; null is not recovery evidence. */
    capacityHeld?: boolean | null
    thresholdPct: number
    managementPhaseThreshold: number
    overManagementFloor: number
    turnBoundaryExit: boolean
    turnBoundaryGeneration: number | null
    turnBoundaryVoluntary: boolean
    managementActivityGeneration: number
    lastStepHadManagementTool: boolean
    lastManagementSucceeded: boolean
    stepsSinceManagement: number
    sunsetTurns: number
    /** C1 (§3.5): true for the step after a successful `icm-cmd promote`. Resets the within-turn
     *  sunset counter ONLY — distinct from lastStepHadManagementTool so it does not touch the
     *  post-management token writeback or managementCycleCount. */
    cliManagementOccurred: boolean
    /** True after execute-management applied the queue; consumed by PATH A or Tier 0. */
    executeCompleted: boolean
    /** Tier 0 can close only if no new queue entries were staged after execution. */
    stagedOpsEmpty: boolean
}

export interface ExitEvaluationResult {
    exitTier: ExitTier
    shouldExit: boolean
    /** Whether turnBoundaryExit was consumed (should be set false in state) */
    turnBoundaryConsumed: boolean
    /** Updated stepsSinceManagement value */
    newStepsSinceManagement: number
    /** Whether executeCompleted was consumed and should be cleared by caller */
    executeCompletedConsumed: boolean
    /** Grade retained only for an admitted, generation-matching Tier-2 candidate. */
    admittedTurnBoundaryGrade: TerminalGrade | null
}

/**
 * Evaluate management phase exit conditions. Pure function — does not
 * mutate state. Caller applies the result to session state.
 *
 * Precondition: managementPhaseActive === true (caller guards this).
 */
export function evaluateExitCondition(input: ExitEvaluationInput): ExitEvaluationResult {
    const {
        thresholdPct,
        managementPhaseThreshold,
        overManagementFloor,
        turnBoundaryExit,
        turnBoundaryGeneration,
        turnBoundaryVoluntary,
        managementActivityGeneration,
        lastStepHadManagementTool,
        lastManagementSucceeded,
        stepsSinceManagement,
        sunsetTurns,
        cliManagementOccurred,
        executeCompleted,
        stagedOpsEmpty,
    } = input

    // In-session reset: hard floor (Tier 1) is SUSPENDED by the caller passing
    // overManagementFloor = 0 (`messages/sync.ts` computes 0 when resetActive; CP-038's 1e-ii
    // extracted `computeReconciliation` out of `updateContextUsage`, so this is no longer in
    // `hooks.ts`). Tier 2 (turn-end)
    // and Tier 3 (sunset) still evaluate normally — SPEC §13.5.5: "Exit via exit hierarchy
    // or explicit completion." The exit hierarchy works during reset, just without hard floor.

    // PATH A: Above threshold — phase active by threshold authority, counter stays 0.
    // C3 (defect 13) guard: a disabled/zero managementPhaseThreshold has no "stay above
    // threshold" authority. Skip PATH A so CLI-entered (init-management/reset) phases fall
    // through to the exit tiers below. For threshold > 0 this is identical to the prior
    // condition (`X > 0 && t >= X` ≡ `t >= X` when X > 0).
    if (
        (input.compact && input.capacityHeld === null) ||
        (input.capacityHeld ??
            (managementPhaseThreshold > 0 && thresholdPct >= managementPhaseThreshold))
    ) {
        return {
            exitTier: null,
            shouldExit: false,
            turnBoundaryConsumed: input.noticeEvidence === false && turnBoundaryExit,
            newStepsSinceManagement: 0,
            executeCompletedConsumed: executeCompleted,
            admittedTurnBoundaryGrade: null,
        }
    }

    // PATH B: Below threshold — four-tier exit evaluation

    // TIER 0: execute-management completion. PATH A above outranks this signal; the queue-empty
    // guard prevents an execute-then-requeue same step from closing and discarding new intent.
    if (executeCompleted && stagedOpsEmpty) {
        return {
            exitTier: 0,
            shouldExit: true,
            turnBoundaryConsumed: true,
            newStepsSinceManagement: stepsSinceManagement,
            executeCompletedConsumed: true,
            admittedTurnBoundaryGrade: null,
        }
    }

    // TIER 1: Hard floor (highest priority)
    if (!input.compact && thresholdPct < overManagementFloor && stagedOpsEmpty) {
        return {
            exitTier: 1,
            shouldExit: true,
            turnBoundaryConsumed: true, // consume stale signal if present
            newStepsSinceManagement: stepsSinceManagement,
            executeCompletedConsumed: false,
            admittedTurnBoundaryGrade: null,
        }
    }

    // TIER 2: Turn-end closure (primary exit)
    let staleTurnBoundaryConsumed = false
    if (turnBoundaryExit) {
        if (input.noticeEvidence !== false && turnBoundaryGeneration === managementActivityGeneration) {
            return {
                exitTier: 2,
                shouldExit: true,
                turnBoundaryConsumed: true,
                newStepsSinceManagement: stepsSinceManagement,
                executeCompletedConsumed: false,
                admittedTurnBoundaryGrade: turnBoundaryVoluntary ? "V" : "I",
            }
        }
        // Activity after observation invalidates the terminal signal. Consume it and continue
        // to unchanged Tier-3 evaluation; staleness itself is not exit evidence.
        staleTurnBoundaryConsumed = true
    }

    // TIER 3: Within-turn sunset (fallback)
    if (input.compact || input.noticeEvidence === false)
        return {
            exitTier: null,
            shouldExit: false,
            turnBoundaryConsumed: staleTurnBoundaryConsumed,
            newStepsSinceManagement: stepsSinceManagement,
            executeCompletedConsumed: false,
            admittedTurnBoundaryGrade: null,
        }
    // Sunset counter logic:
    //   - Reset to 0 when agent successfully uses management tool
    //     (requires BOTH per-step detection AND success filter)
    //   - Reset to 0 on a successful `icm-cmd promote` (cliManagementOccurred, C1 §3.5):
    //     promotion is active management work, so the sunset fallback must not advance
    //     and force a premature exit before the agent reaches extract-distill/prune/compress.
    //   - Increment when no management tool on last step
    //   - Failed tool attempt: counter neither resets nor increments
    //     (intent-based: attempt keeps phase active, but failed attempt
    //     cannot hold sunset at 0 indefinitely)
    //   - Expire when counter reaches sunsetTurns
    let newSteps = stepsSinceManagement
    if ((lastStepHadManagementTool && lastManagementSucceeded) || cliManagementOccurred) {
        newSteps = 0 // Agent resumed management (tool use or successful `icm-cmd promote`)
    } else if (!lastStepHadManagementTool) {
        newSteps = stepsSinceManagement + 1
    }

    // shouldSunset stays false when cliManagementOccurred reset newSteps to 0
    // (0 >= sunsetTurns is false for any positive sunsetTurns).
    const shouldSunset = !lastStepHadManagementTool && newSteps >= sunsetTurns

    return {
        exitTier: shouldSunset ? 3 : null,
        shouldExit: shouldSunset,
        turnBoundaryConsumed: staleTurnBoundaryConsumed,
        newStepsSinceManagement: newSteps,
        executeCompletedConsumed: false,
        admittedTurnBoundaryGrade: null,
    }
}
