import { currentHostPermissions, type PluginConfig } from "../config"
import type { PhaseReason, SessionState } from "./types"
import { stagedTotals } from "./staged-queue"
import { capacityThresholdHolds, type CapacityThreshold } from "../compact-threshold"
import { managementToolsView } from "../request-context"

/**
 * CP-036 §3 — the ONE reset-eligibility definition, shared by the E.12 notice and the
 * `icm-cmd reset` handler.
 *
 * WHY THIS MODULE EXISTS. R-1: until CP-036 the handler's only criteria check was
 * `if (!state.resetNoticeShown)` (`commands/reset.ts:58`) — a PRESENTATION record used as an
 * authority token, which a restart even restored as one. That is the state this module REPLACED: the handler now consumes `evaluateResetEligibility` and the latch carries no authority. The notice and the handler are two
 * separate conditions that can disagree, and drift between them is the defect class. A single
 * side-effect-free predicate is the only non-drifting form (DD-1); the latch becomes
 * presentation state with no authority role (DD-2).
 *
 * PURITY IS LOAD-BEARING, not stylistic. §3.3 requires that an ineligible invocation mutate
 * NOTHING — queue, maps, promotions, phase state, reset fields, baselines, counters,
 * persistence dirtiness. A predicate that touched state could not be called by the notice
 * path, which runs on every qualifying transform.
 */

export type ResetIneligibilityCode =
    | "reset-disabled"
    | "context-awareness-disabled"
    | "not-activated"
    | "capacity-management-required"
    | "already-active"
    | "cooldown-pending"
    | "queue-not-empty"
    | "no-usable-management-path"

export type ResetEligibility =
    | { eligible: true }
    | {
          eligible: false
          code: ResetIneligibilityCode
          /** Always truthful when `code === "queue-not-empty"` (§3.3). */
          queueOpCount?: number
          /** Rendered ONLY when the queue representation provides an authoritative total. */
          queuePlannedDelta?: number
      }

/**
 * The effective stage+execute capability view (§3.1, change 20).
 *
 * THREE SITES computed this independently before extraction, which is exactly the drift the
 * shared resolver closes:
 *   - `index.ts:199-229`  — tool REGISTRATION, config-only
 *   - `inject.ts:838-848` — injection's manageable-list gating, config + per-agent host deny
 *   - `hooks.ts:1270-1272` — conditional prompt rendering, config + per-agent host deny
 */
export interface ManagementCapabilities {
    prune: boolean
    distill: boolean
    compress: boolean
    /** At least one staging tool can stage under the effective view. */
    anyStageTool: boolean
    /** `execute-management` is registered AND not host-denied for this agent. */
    execute: boolean
    /** §3.1's `hasUsableManagementAndExecutePath`: something can stage AND be executed. */
    hasUsableManagementAndExecutePath: boolean
}

/**
 * Resolve the effective capability view for THIS session's agent.
 *
 * The `execute` term carries a real asymmetry that must not be smoothed away. ICM registers
 * `execute-management` at plugin init when ANY of the three staging tools is config-enabled
 * (`index.ts:226-229`) — registration happens before any agent exists, so it cannot consult
 * per-agent host permissions. Host deny is therefore applied HERE, at runtime, against the
 * resolved agent. Modelling `execute` as "registered && not host-denied" is what makes the
 * predicate true of the system rather than of the config file.
 */
export function resolveManagementCapabilities(
    state: SessionState,
    config: PluginConfig,
): ManagementCapabilities {
    const view = managementToolsView(state.requestContext)
    const agentPerms = view.kind === "config" && state.agentName
        ? currentHostPermissions(config).agentToolPermissions.get(state.agentName)
        : undefined
    const hostDenies = (toolName: string): boolean => view.kind === "observed"
        ? !view.names.includes(toolName)
        : view.kind === "unobserved" || (agentPerms?.deny?.includes(toolName) ?? false)

    const prune = config.tools.prune.permission !== "deny" && !hostDenies("prune")
    const distill = config.tools.distill.permission !== "deny" && !hostDenies("extract-distill")
    const compress = config.tools.compress.permission !== "deny" && !hostDenies("compress")
    const anyStageTool = prune || distill || compress

    // Registration is config-only and disregards host deny (see the doc comment above).
    const executeRegistered =
        config.tools.prune.permission !== "deny" ||
        config.tools.distill.permission !== "deny" ||
        config.tools.compress.permission !== "deny"
    const execute = executeRegistered && !hostDenies("execute-management")

    return {
        prune,
        distill,
        compress,
        anyStageTool,
        execute,
        hasUsableManagementAndExecutePath: anyStageTool && execute,
    }
}

/**
 * §3.3 / DD-19 — the tri-state queue diagnostic.
 *
 * The op count is always truthful: it comes from the staged intents themselves. The planned
 * delta is reported ONLY when the queue representation provides an authoritative total. An
 * INVALID compiled plan deliberately carries errors without effects (`QueueCompileResult`'s
 * `{valid:false}` variant), and consumers are forbidden from reading stale sums — so the delta
 * is WITHHELD rather than fabricated, and E.13 renders its "not fully estimable" variant.
 */
export function resolveQueueDiagnostic(state: SessionState): {
    opCount: number
    plannedDelta?: number
} {
    const totals = stagedTotals(state)
    const planAuthoritative = state.composedPlan?.valid === true
    return planAuthoritative
        ? { opCount: totals.opCount, plannedDelta: totals.plannedTotal }
        : { opCount: totals.opCount }
}

/**
 * §4.2 — the pre-apply facts, captured BEFORE the queue mutates anything.
 *
 * WHY A CAPTURE STRUCT rather than reading state at the decision point. Evidence records at
 * the apply boundary, and by then `resetActive`, the phase reason and the token count may all
 * have moved. Capturing once and threading the result is the same discipline `execute.ts`
 * already applies to `now` — "a second Date.now() here would make the projection unfaithful in
 * a way no type could catch". The explicit path additionally needs the SAME verdict in two
 * places (the persisted candidate and the live install), and a struct is what guarantees they
 * cannot disagree.
 *
 * This is also what makes CP-036 arrival-order-tolerant by design (§2.2): every contract is
 * stated as an as-of-the-apply fact, so none of it turns on authored order.
 */
export interface PreApplyEvidenceCapture {
    wasResetActive: boolean
    phaseReason: PhaseReason | null
    /** Management denominator (`usableCapacity`), NEVER the display ceiling (§4.2). */
    preApplyThresholdPct: number
    managementPhaseThreshold: number
    applyPath: "explicit" | "overflow"
    /** Compact capture keeps the exact reserve and count, not a rounded percent substitute. */
    compactCapacity?: {
        threshold: CapacityThreshold
        preApplyCount: number | null
        usableCapacity: number | null
    }
}

export function capturePreApplyEvidence(
    state: SessionState,
    managementPhaseThreshold: number,
    applyPath: "explicit" | "overflow",
    capacityThreshold?: CapacityThreshold,
): PreApplyEvidenceCapture {
    const usable = managementDenominator(state)
    const count = state.contextAwareness.lastTokenCount ?? 0
    return {
        wasResetActive: state.resetActive,
        phaseReason: state.phaseReason,
        preApplyThresholdPct: usable > 0 ? (count / usable) * 100 : 0,
        managementPhaseThreshold,
        applyPath,
        ...(state.resolvedMode === "compact" && capacityThreshold
            ? {
                  compactCapacity: {
                      threshold: capacityThreshold,
                      preApplyCount: state.contextAwareness.lastTokenCount,
                      usableCapacity: state.contextAwareness.usableCapacity,
                  },
              }
            : {}),
    }
}

/**
 * The MANAGEMENT denominator — the same one the phase machine uses (`inject.ts`'s
 * `getThresholdPct`, `sync.ts`). Using the display ceiling instead would silently shift both
 * the evidence qualification boundary and the completion boundary for input-limited models,
 * where the two denominators genuinely differ.
 */
function managementDenominator(state: SessionState): number {
    return state.contextAwareness.usableCapacity ?? state.modelContextLimit ?? 0
}
// F-7 (§13.5 design audit, INFO) — the fallback's BIAS, recorded because its direction is worth
// knowing. `usableCapacity` is `limit.context − maxOutput` or `limit.input − reserved`, so the
// `modelContextLimit` fallback is the LARGER number and yields a LOWER percentage. In a session
// whose limits never resolved, completion therefore becomes more likely and evidence
// qualification less likely — opposite directions, both toward leniency. Not a defect: the
// fallback is deliberate, both boundaries provably share one rule (a test pins
// `capturePreApplyEvidence` and `postApplyThresholdPct` to the same value), and a degraded-limits
// session has no better denominator available.

/**
 * §6.1 — the POST-apply estimate expressed in the management denominator.
 *
 * `null` tokens means there is no reading to measure (the count has never been established),
 * which reports as 0: no measurable pressure is holding a phase open, so nothing is left for
 * the completion test to refuse.
 */
export function postApplyThresholdPct(
    state: SessionState,
    postApplyTokens: number | null,
): number {
    if (postApplyTokens === null) return 0
    const usable = managementDenominator(state)
    return usable > 0 ? (postApplyTokens / usable) * 100 : 0
}

/**
 * §6.1 — the completion boundary, in the same shape as `qualifiesForCapacityEvidence` and for
 * the same reason: on the explicit path the persisted candidate and the live install must
 * reach ONE verdict, and a shared pure function over a shared capture is what guarantees they
 * cannot disagree.
 *
 * An applied reset completes at the successful nonempty application that leaves capacity BELOW
 * the management threshold. An apply that leaves capacity at or above it does not complete the
 * reset: the phase and its full eligibility persist and the agent keeps staging under the same
 * elevation (DD-17's capacity-recovery model).
 *
 * U-4 needs no latch of its own, but NOT for the reason first recorded here. `installStagedQueue`
 * sets `phaseHadManagementTool` on `ops.length > 0` alone, with no test of what the operations
 * achieved, so a zero-delta or net-ADDITIVE queue is observed as a qualifying application.
 *
 * The original argument was arithmetic: the post-apply estimate is `max(0, count − delta)` with
 * `delta ≤ 0`, hence at or above the pre-apply count, hence unable to cross a boundary the count
 * did not already sit below. **That holds on the EXPLICIT path only.** The §13.5 audit falsified
 * it for the overflow path, which estimates from `preAnchorDelta` — a genuine PARTITION of the
 * same signed deltas (`totalDelta = preAnchorDelta + postAnchorDelta`, `staged-queue.ts:398-404`).
 * So `preAnchorDelta > 0` with `totalDelta ≤ 0` is reachable — pruning an old pre-anchor output
 * while a compress injects post-anchor summary growth — and a net-additive queue CAN complete a
 * reset there.
 *
 * The conclusion survives on this section's own separate ground: **the amount any single apply
 * recovers is not a criterion for completion.** Completion tracks CAPACITY, not merit (§6.1), so
 * non-positive work earns no reset-specific persistence either — above the threshold the phase is
 * held by PATH A exactly as an ordinary capacity phase would be, and below it the ordinary exit
 * tiers govern. That is §6.1's disposition, with no apparatus added for it (DD-14, §6.2).
 *
 * Do not restate the arithmetic as though it governed both paths. The reason it survived review
 * is worth keeping: a fixture that re-implements the estimate locally, with a parameter named
 * `totalDelta`, structurally cannot discriminate between two callers that pass different deltas.
 * §13.1 now requires U-4 fixtures to drive the real callers on both paths.
 */
export function qualifiesForResetCompletion(
    capture: PreApplyEvidenceCapture,
    opCount: number,
    postApplyPct: number,
    postApplyTokens?: number | null,
): boolean {
    if (!capture.wasResetActive) return false
    // "Successful NONEMPTY apply" — the same nonemptiness the evidence rule requires.
    if (opCount <= 0) return false
    if (capture.compactCapacity)
        return (
            capacityThresholdHolds(
                capture.compactCapacity.threshold,
                postApplyTokens ?? null,
                capture.compactCapacity.usableCapacity,
            ) === false
        )
    // A disabled/zero threshold has no boundary to be "below", so any successful nonempty
    // apply completes (§6.1).
    if (capture.managementPhaseThreshold <= 0) return true
    return postApplyPct < capture.managementPhaseThreshold
}

/**
 * §4.1 — evidence means exactly: "at least one nonempty management queue has successfully
 * applied in this session under capacity conditions." It does NOT mean the context is
 * optimized, mature, high-signal, or at a plateau (DD-4).
 *
 * §4.3's non-events fall out of this rather than needing their own list: staging, promotion,
 * queue-clear, an empty execute, a validation failure and a zero-applied result all reach here
 * with `opCount === 0` or never reach it at all; a reset-phase apply is excluded by
 * `wasResetActive`; and a passive phase exit no longer records evidence at all, because the
 * exit-time site is removed (R-3/R-15).
 */
export function qualifiesForCapacityEvidence(
    capture: PreApplyEvidenceCapture,
    opCount: number,
): boolean {
    // Reset's own work never establishes the prerequisite for entering reset.
    if (capture.wasResetActive) return false
    // "Successful NONEMPTY apply" — the whole of R-15's repair.
    if (opCount <= 0) return false
    // Overflow only applies a queue when the transport floor is binding, which is a capacity
    // condition by construction regardless of the phase's nominal reason.
    if (capture.applyPath === "overflow") return true
    if (capture.compactCapacity)
        return (
            capacityThresholdHolds(
                capture.compactCapacity.threshold,
                capture.compactCapacity.preApplyCount,
                capture.compactCapacity.usableCapacity,
            ) === true
        )
    if (capture.phaseReason === "capacity-threshold" || capture.phaseReason === "overflow") {
        return true
    }
    // An optimization-origin phase still qualifies when utilization was genuinely at or above
    // the management threshold at apply time. A disabled/zero threshold has no boundary to be
    // "at or above", so it qualifies nothing here.
    return (
        capture.managementPhaseThreshold > 0 &&
        capture.preApplyThresholdPct >= capture.managementPhaseThreshold
    )
}

/**
 * The pure predicate (§3.1). Reads live state plus the resolved capability view; mutates
 * nothing. Contains no `resetNoticeShown`, cycle count, token target, or plateau inference —
 * eligibility is a mechanical prerequisite, never a claim about the context's quality (DD-4).
 *
 * REASON PRECEDENCE (§3.2) is the §3.1 listing order and is test-pinned so the handler's E.13
 * message and the notice's diagnostics cannot disagree:
 *   disabled → awareness-disabled → not-activated → evidence-absent → already-active →
 *   cooldown → queue-nonempty → no-path
 *
 * Note this REORDERED the pre-CP-036 handler, which returned `already-active` first
 * (`commands/reset.ts:41`). The new order reports the more fundamental cause: a reset invoked
 * while disabled reports "disabled", not "already active". Deliberate, and pinned.
 *
 * Under CP-038 the QF-2 `ICM_CALL_ID` invoker fence runs BEFORE this predicate — transport-
 * layer authentication, layered rather than merged; the predicate is unchanged by it.
 */
export function evaluateResetEligibility(
    state: SessionState,
    config: PluginConfig,
    capabilities: ManagementCapabilities,
): ResetEligibility {
    if (!config.contextAwareness.reset.enabled) {
        return { eligible: false, code: "reset-disabled" }
    }
    if (!config.contextAwareness.enabled) {
        return { eligible: false, code: "context-awareness-disabled" }
    }
    // Reset does NOT self-activate (§1.2). `activated` becomes an explicit prerequisite here,
    // and this module never sets it — the "Y (stronger)" preservation row.
    if (!state.contextAwareness.activated) {
        return { eligible: false, code: "not-activated" }
    }
    // §4 semantics: at least one nonempty management queue has successfully applied in this
    // session under capacity conditions. A weak anti-first-action prerequisite (DD-4).
    if (!state.capacityManagementOccurred) {
        return { eligible: false, code: "capacity-management-required" }
    }
    if (state.resetActive) {
        return { eligible: false, code: "already-active" }
    }
    if (state.cooldownPending) {
        return { eligible: false, code: "cooldown-pending" }
    }
    if (state.stagedOps.length > 0) {
        // DD-5: reset NEVER discards staged work. The diagnostic tells the agent its real
        // options; entry is refused before any mutation.
        const diagnostic = resolveQueueDiagnostic(state)
        return {
            eligible: false,
            code: "queue-not-empty",
            queueOpCount: diagnostic.opCount,
            ...(diagnostic.plannedDelta !== undefined
                ? { queuePlannedDelta: diagnostic.plannedDelta }
                : {}),
        }
    }
    if (!capabilities.hasUsableManagementAndExecutePath) {
        // R-13: reset must not enter when the machinery it needs cannot function.
        return { eligible: false, code: "no-usable-management-path" }
    }
    return { eligible: true }
}
