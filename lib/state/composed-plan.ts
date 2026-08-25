import type { QueueCompileResult, SessionState } from "./types"

/**
 * CP-038 §5.3 / CQ-10 / §6.1 — storage and identity for `state.composedPlan`.
 *
 * This is its own module rather than part of `staged-queue.ts` for a structural reason:
 * `staged-queue` imports `phase-lifecycle` (for `stayOpenManagementPhase`), and CQ-10 makes
 * `phase-lifecycle.exitManagementPhase` an owner of plan clearing. Homing the helpers in
 * `staged-queue` would therefore close an import cycle between them. Both now depend on this
 * leaf, which imports nothing but types — so the resting value keeps ONE definition without
 * either module depending on the other.
 */

/**
 * Store a compiled plan as authority and advance TRUE plan identity (G-03).
 *
 * The generation advance is bound to the STORE, not to any particular caller, so a future
 * path that stores a plan cannot forget to date it.
 *
 * `managementActivityGeneration` is deliberately NOT touched here. §5.3 states the two
 * counters "advance on different events, are consumed by different code, and neither
 * substitutes for the other": this one counts PLAN revisions, while that one counts
 * phase-lifecycle activity and advances on `icm-cmd promote`, which revises no plan. Coupling
 * them here would recreate exactly the conflation G-03 was raised to undo.
 */
export function storeComposedPlan(state: SessionState, result: QueueCompileResult): void {
    state.composedPlan = result
    state.planGeneration++
}

/**
 * Store the RESTING/CLOSED plan — `{valid:true, empty:true, displaySummaries:[]}`.
 *
 * §6.1's totality rule: after ANY queue mutation or reconciliation whose resulting staged
 * intent set is empty, this variant is stored **regardless of cause** — session init,
 * clear-all, scoped clear of the last operation, successful execute or overflow apply,
 * ordinary phase close (CQ-10), reset clearing, successful compaction, restart, and cleanup
 * that removes every orphaned intent.
 *
 * That the empty variant is a CONSTANT is what makes the rule reachable everywhere: paths
 * like phase close and compaction hold no messages to compile against, so a rule expressed
 * only as "recompile" could not have been honoured there. It carries no reading, no effects
 * and no commit draft, which is the property that stops a consumer reading stale authority
 * out of a closed phase.
 */
export function restComposedPlan(state: SessionState): void {
    storeComposedPlan(state, { valid: true, empty: true, displaySummaries: [] })
}
