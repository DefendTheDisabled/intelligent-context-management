import type {
    ContextUsageTransition,
    EnrolledContextAwarenessPolicy,
    ExitTier,
    ManagementMode,
    PostManagementBaseline,
    OrdinaryReadingIdentity,
    AcceptedReadingBinding,
    OrdinaryEpochRelation,
    SessionState,
    WithParts,
} from "../state"
import type { Logger } from "../logger"
import type { PluginConfig } from "../config"
import type { JournalReconciliationResult } from "./journal-reconciliation"
import { getDisplayCeiling } from "../shared-utils"
import {
    getAssistantReasoningTokens,
    hasTokenizedAssistantUsage,
    requiresFullCurrentViewProjection,
} from "../token-utils"
import {
    estimatePostAnchorGrowth,
    maxRealMessageCreatedAt,
    resolvePostManagementUsage,
    isAtOrBeforeAnchor,
} from "../state/post-management-baseline"
import { OrdinaryAccountingError, resolveEpochBodyCounter } from "../state/ordinary-accounting"
import { evaluateExitCondition } from "../state/phase-transitions"
import { capacityThresholdHolds, resolveCapacityThreshold } from "../compact-threshold"
import { selectLastStepFinishIdentity } from "./reading-identity"
import { effectiveDelivery } from "../request-context"

/**
 * Sync manage origins with current message state.
 * Removes orphaned origins (tool no longer in the manage set) and
 * reconciles undo operations (origin message removed → undo the management).
 */
// Output undo is selection over the immutable canonical journal. No flat origin store
// exists to reconcile destructively before rendering.

// ============================================================================
// CP-038 §2.8 (PA-1/PA-2/PA-3) — pre-accounting reconciliation as a PURE transition.
//
// PA-1: reconciliation runs after compaction detection and BEFORE accounting, and it
// owns the provider reading. `updateContextUsage` is reduced to a mechanical applier
// that writes the resulting slices — no provider scan, no phase recomputation.
//
// This module MUST NOT write session state (§10: "no direct state write"). Purity is
// enforced by test (`tests/pre-accounting-transition.test.ts`) against a deep-frozen
// state, with a deliberately-mutating positive control proving the instrument fires.
// ============================================================================

/** Inputs to the pure reconciliation. `state` is read-only by contract. */
export interface ReconciliationInput {
    state: SessionState
    config: PluginConfig
    /** Resolved by the caller — `ensureEnrolledContextAwarenessPolicy` has an ensure
     *  side-effect, so it stays in the applier's guards (§1 precondition block). */
    policy: EnrolledContextAwarenessPolicy
    messages: WithParts[]
    /** CP-ctx-051 §4.4 boundary-1 replay result; required for every whole-model-view walk. */
    compressionOmittedMessageIds: ReadonlySet<string>
    isNewTurn: boolean
    /** Core's preRender binds accounting; its row-identified context hook owns policy. */
    deferPhasePolicy?: boolean
    /** V2's normalized K-8 has a token anchor but no restored live epoch. */
    resumeUnestablished?: boolean
    /** False when the user's context awareness is off: v2 binds accounting with awareness forced
     *  on for the figure, but counts no accumulation work and captures no anchor, as v1 does. */
    accumulate?: boolean
    /** Canonical v2 row ordering is authoritative, including inverted timestamps. */
    positionGrowth?: boolean
    selectedReading?: ProviderReadingSelection | null
    ordinaryCurrency: {
        identity: OrdinaryReadingIdentity
        epoch: string
        relation: OrdinaryEpochRelation
        requestMismatch: boolean
        preserveLegacyBaseline: boolean
        binding: AcceptedReadingBinding | null
    }
    /**
     * PA-1's journal half, supplied by the caller as a bound producer rather than performed
     * here (`lib/messages/journal-reconciliation.ts`). Two constraints meet at this seam:
     * the classification needs the semantic request cutoff, which only the reading scan
     * below can supply, so it cannot be precomputed; and this module stays free of journal
     * machinery, so it cannot compute it. A callback satisfies both — the only import it
     * costs is the result TYPE, which erases at runtime.
     *
     * Optional because every accounting fixture that predates the journal builds a valid
     * input without one; absent, the transition reports no revision change and no growth,
     * which is the correct answer for a session with neither journal.
     */
    journalReconciliation?: (cutoff: {
        messageId: string
        partId: string
    }) => JournalReconciliationResult
}

/**
 * Everything observability needs that is NOT a state write.
 *
 * PA-2's `ContextUsageTransition` is deliberately the set of *resulting state writes*;
 * the debug/info log line additionally needs denominators, the resolved interval, and
 * WHICH event fired. Carrying those in the transition would widen a certified contract
 * with non-state fields, so they ride alongside it instead. The observability sink reads
 * only from here and from the transition — never by rescanning state (PA-1).
 */
export interface ReconciliationDiagnostics {
    contextLimit: number
    usable: number
    displayPct: number
    thresholdPct: number
    /** The RAW scan thresholdPct before the baseline branch may replace it (tripwire only). */
    rawThresholdPct: number
    effectiveMode: Exclude<ManagementMode, "auto">
    accumulationInterval: number
    managementPhaseThreshold: number
    criticalThreshold: number
    baseline: { held: boolean; released: boolean; reconciled: boolean; growth: number } | null
    stickyBaselineAvertedPathAPin: boolean
    activationReason: "assessment-checkpoint" | "capacity-threshold" | null
    checkpointFired: boolean
    assessmentClosed: "turn-boundary" | "step-limit" | "capacity-override" | null
    capacityEntered: boolean
    exitTier: ExitTier
    exited: boolean
    advisoryRearmed: boolean
    managementPhaseRearmed: boolean
    criticalRearmed: boolean
    /** The accounting decision, including CP-068's resume-establishment exception. */
    resetsAccumulation: boolean
}

/**
 * Total and single-valued. `readingUsable:false` is PA-3's conservative-unknown branch:
 * no genuine provider reading was available this step, so ordinary phase logic writes
 * NOTHING (it cannot exit or relax on a guessed lower count) and overflow full-projects
 * the current provider view. That is exactly the pre-extraction behaviour — the backward
 * scan finding no tokenized assistant fell out of `updateContextUsage` without a write.
 */
export type ReconciliationOutcome =
    | {
          readingUsable: false
          overflow: { fullProjectionRequired: true; growthCharge: number }
      }
    | {
          readingUsable: true
          transition: ContextUsageTransition
          diagnostics: ReconciliationDiagnostics
      }

/**
 * The subset of an assistant message the reading scan consumes. Declared structurally
 * rather than imported as `AssistantMessage` because the accounting scan must tolerate
 * the loose fixtures the pinned suites build (`{ info: { id, role, time, tokens } }`),
 * exactly as the pre-extraction `as any` access did.
 */
export interface AssistantReadingInfo {
    id: string
    /** Optional because the pinned suites build token-only fixtures with no `time`. The
     *  pre-extraction code reached `time.created` ONLY on the sticky-baseline branch, so
     *  those fixtures never dereferenced it; `providerReading.identity` now reads it on
     *  every step and must tolerate the absence. Absent → 0, which `isAtOrBeforeAnchor`
     *  treats as older-than-anchor, i.e. the conservative HOLD branch. */
    time?: { created: number }
    providerID?: string
    modelID?: string
    tokens?: {
        input?: number
        output?: number
        reasoning?: number
        cache?: { read?: number; write?: number }
    }
}

export interface ProviderReadingSelection {
    message: WithParts
    info: AssistantReadingInfo
}

export function selectProviderReading(messages: WithParts[]): ProviderReadingSelection | null {
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i]
        if (message.info.role !== "assistant") continue
        const info = message.info as AssistantReadingInfo
        if (hasTokenizedAssistantUsage(info.tokens)) return { message, info }
    }
    return null
}

/** Last part of the message, for the semantic request cutoff when no step-finish exists. */
function findLastPartId(msg: WithParts): string | null {
    const parts = Array.isArray(msg.parts) ? msg.parts : []
    for (let i = parts.length - 1; i >= 0; i--) {
        const part = parts[i] as { id?: string }
        if (typeof part?.id === "string") return part.id
    }
    return null
}

/**
 * PA-1/PA-2/PA-3 — compute the complete pre-accounting transition. PURE: reads `state`,
 * `config` and `messages`; writes nothing.
 *
 * The body is a faithful hoist of the pre-extraction `updateContextUsage` (`hooks.ts`
 * `305-810` at `44837f0`) — same order, same predicates, same arithmetic — with every
 * `state.X = v` replaced by a local `nextX` that lands in the transition. Two of its
 * hardest pieces (`resolvePostManagementUsage`, `evaluateExitCondition`) were already
 * pure and are reused verbatim rather than re-derived.
 */
export function computeReconciliation(input: ReconciliationInput): ReconciliationOutcome {
    const {
        state,
        config,
        policy,
        messages,
        compressionOmittedMessageIds,
        isNewTurn,
        journalReconciliation,
        ordinaryCurrency,
    } = input

    // --- provider reading -------------------------------------------------
    // Backward scan for the last assistant with a genuine tokenized reading (§2.6):
    // output > 0 OR reasoning > 0. MUST NOT use input > 0 — Anthropic's input excludes
    // cached tokens and can be 0 with efficient caching, and a completed reasoning-only
    // step (stored output = 0, reasoning > 0) is a valid omitted-reasoning source.
    const reading = input.selectedReading ?? selectProviderReading(messages)
    if (reading === null) {
        // PA-3 conservative-unknown: no reading → no phase logic, and overflow must
        // full-project the current provider view rather than relax on a guess.
        return { readingUsable: false, overflow: { fullProjectionRequired: true, growthCharge: 0 } }
    }
    const selected = reading.message
    const assistantInfo = reading.info

    // Single-homed so the identity and the sticky-baseline discriminator can never
    // disagree about which instant the reading came from.
    const selectedCreatedAt = assistantInfo.time?.created ?? 0
    const inputTokens = assistantInfo.tokens?.input ?? 0
    const cacheRead = assistantInfo.tokens?.cache?.read ?? 0
    const cacheWrite = assistantInfo.tokens?.cache?.write ?? 0
    const outputTokens = assistantInfo.tokens?.output ?? 0
    const reasoning = assistantInfo.tokens?.reasoning ?? 0
    // Reasoning-EXCLUSIVE base D. opencode's stored tokens.output already has reasoning
    // subtracted (PR #21047), so D matches the TUI and the thresholds. Reasoning is
    // captured separately below and added back ONLY in the overflow projection.
    let count = inputTokens + cacheRead + cacheWrite + outputTokens

    const previousTokenCount = state.contextAwareness.lastTokenCount
    const contextLimit = state.modelContextLimit as number
    const usable = state.contextAwareness.usableCapacity ?? contextLimit
    let displayPct = Math.round((count / getDisplayCeiling(state)) * 100)
    let thresholdPct = Math.round((count / usable) * 100)
    const rawThresholdPct = thresholdPct

    const durableReasons: string[] = []

    // --- sticky post-management baseline ----------------------------------
    const currencyTransition = ordinaryCurrency.relation === "transition"
    const establishingCurrency = ordinaryCurrency.relation === "unestablished"
    const baselineAllowed =
        !currencyTransition && (!establishingCurrency || ordinaryCurrency.preserveLegacyBaseline)
    const baseline = baselineAllowed ? state.contextAwareness.postManagementBaseline : null
    let nextBaseline: PostManagementBaseline | null = baseline
    let resumedGuardOccupancy: number | null = null
    let provenance: "measured" | "derived"
    let nextCarry: number
    let ranCleanTotal = false
    let diagBaseline: ReconciliationDiagnostics["baseline"] = null

    if (baseline && baseline.active) {
        const ordinaryCounter = resolveEpochBodyCounter(state, ordinaryCurrency.epoch)
        if (!ordinaryCounter) {
            throw new Error("Accepted ordinary epoch has no initialized body counter")
        }
        // CP-ctx-058 L6b — THE PAIRED-BASELINE LINEAGE GATE IS GONE WITH THE SECOND WALK.
        //
        // It read `ordinaryCounterpart.baseline`, required it to match the sticky baseline on
        // anchor, epoch AND ordinary count, and threw "Modern sticky baseline has no same-lineage,
        // same-scope legacy counterpart" otherwise. Its whole duty was to decide whether the
        // twin's stored `legacyCount` was a safe base for the SECOND growth walk. There is no
        // second walk and no stored counterpart, so the gate guards nothing. §5.5 row 4's
        // preserved properties are the ORDINARY ones, and they are untouched below: freshness
        // (`resolvePostManagementUsage`'s held/released/reconciled), genuine model-change handling
        // (`ordinaryCurrency.relation`, which still gates `baselineAllowed` above), retained E, and
        // the separate reasoning carry.
        //
        // CP-ctx-058 §5.4 REQUEST-BOUNDARY RULE.
        //
        // This walk counts text BEFORE the transport floor runs — autonomous ordinary
        // bookkeeping on the way to a projection. A counter failure inside it used to escape
        // `updateContextUsage` entirely, which does not merely lose the estimate: it prevents
        // overflow from running at all, on the one path whose job is to keep the request sendable.
        // "Never let an uncaught counter error abort the request" is not satisfied by a policy at
        // the projection sites alone if the step never reaches them.
        //
        // Declining is the whole remedy, and it maps onto an outcome that already exists.
        // `readingUsable: false` is PA-3's conservative-unknown branch: it writes NOTHING, so the
        // last valid scalar, basis and scope are retained exactly as §5.4 requires, and it sets
        // `fullProjectionRequired`, which is how the fallback projection transaction is
        // established from that valid lineage before any queue or render mutation. No new state,
        // no rollback of earlier independent operations, and no publication of an unvalued count.
        //
        // ⚠ NARROWED TO `OrdinaryAccountingError` ON PURPOSE, AND THE REASON OUTLIVES THE TWIN.
        // This used to name "the two throws that bracket this block" — the missing same-lineage
        // counterpart and the freshness divergence — both of which L6b retired with the second
        // walk. The narrowing still matters: catching broadly here would convert ANY structural
        // invariant that later brackets this block into a silent conservative step and destroy the
        // evidence it exists to produce. Only a count-time failure is a §5.4 failure.
        const derivingGuardRelease =
            state.accumulationNeedsDerive &&
            baseline.removalGuard &&
            !isAtOrBeforeAnchor(
                assistantInfo.id,
                selectedCreatedAt,
                baseline.anchorMessageId,
                baseline.anchorCreatedAt,
            )
        const walked = ((): { growth: number } | null => {
            try {
                return {
                    growth: estimatePostAnchorGrowth(
                        state,
                        derivingGuardRelease
                            ? messages.slice(0, messages.indexOf(selected))
                            : messages,
                        baseline,
                        compressionOmittedMessageIds,
                        ordinaryCounter,
                        false,
                        input.positionGrowth ? messages.findIndex((message) => message.info.id === baseline.anchorMessageId) : undefined,
                    ),
                }
            } catch (cause) {
                if (!(cause instanceof OrdinaryAccountingError)) throw cause
                return null
            }
        })()
        if (!walked) {
            return {
                readingUsable: false,
                overflow: { fullProjectionRequired: true, growthCharge: 0 },
            }
        }
        const { growth } = walked
        const resolved = resolvePostManagementUsage({
            baseline,
            scanMsgId: assistantInfo.id,
            scanMsgCreatedAt: selectedCreatedAt,
            rawReading: count,
            growth,
            isNewTurn,
            maxRealMessageCreatedAt: maxRealMessageCreatedAt(messages),
        })
        count = resolved.effectiveCount
        if (derivingGuardRelease && resolved.released) {
            // Resume reconstructs progress from a saved effective accumulation anchor.
            // Reconstruct the prior HOLD occupancy, not the provider correction; the
            // normal positive-delta suppression below does not run on a derive step.
            resumedGuardOccupancy = baseline.baselineCount + growth
        }
        // CP-ctx-058 L6b — THE SECOND `resolvePostManagementUsage` AND ITS DIVERGENCE THROW ARE
        // GONE. The throw ("Ordinary and legacy sticky-baseline freshness dispositions diverged")
        // compared the twin's held/released/reconciled disposition against the ordinary one; with
        // one currency there is one disposition, so the comparison has no second operand rather
        // than a weakened one. FRESHNESS ITSELF IS UNCHANGED and is §5.5 row 4's preserved
        // property: `resolved` below still drives provenance, the next baseline and the carry.
        // Recompute both pcts from the effective count using the SAME denominators as the
        // clean-step path, so a held/reconciled step can never flip denominators.
        displayPct = Math.round((count / getDisplayCeiling(state)) * 100)
        thresholdPct = Math.round((count / usable) * 100)
        provenance = resolved.released ? "measured" : "derived"
        nextBaseline = resolved.newBaseline
        // RELEASE adopts a genuine strictly-post-anchor total, so the carry becomes THAT
        // message's own reasoning. HOLD/RECONCILE keeps the base missing both R_prev (the
        // baseline's own carry, `?? 0` for a legacy/unpopulated baseline — M2c) and
        // R_anchor (the anchor's reasoning, looked up BY ID so an R2 reconcile that
        // advances anchorCreatedAt while retaining anchorMessageId stays correct).
        nextCarry = resolved.released
            ? reasoning
            : (baseline.overflowReasoningCarry ?? 0) +
              getAssistantReasoningTokens(messages, baseline.anchorMessageId)
        if (resolved.reconciled && resolved.newBaseline) {
            // R2: the pure resolver cannot compute getDisplayCeiling, so the paired display
            // % is supplied here. CANDIDATE CONSTRUCTION, not a post-resolve mutation —
            // the producer writes nothing, including the resolver's own return value.
            nextBaseline = { ...resolved.newBaseline, baselineUsagePct: displayPct }
            durableReasons.push("baseline-turn-end-reconcile")
        } else if (resolved.released) {
            durableReasons.push("baseline-released")
        }
        if (resolved.released) ranCleanTotal = true
        diagBaseline = {
            held: resolved.held,
            released: resolved.released,
            reconciled: resolved.reconciled,
            growth,
        }
    } else {
        provenance = "measured"
        nextCarry = reasoning
        ranCleanTotal = true
    }

    // --- accumulation anchor / resume rebuild ------------------------------
    // CP-ctx-068 R2: the resume rebuild runs at the FIRST ORDINARY COUNTED STEP - any step that
    // reaches here publishes a count - held or clean, but not a currency reset. The saved anchor
    // is the effective one (`lastTokenCount - accumulationCounter` at the save), in the units of
    // the held count, so rebuilding against a held count is consistent. Before, the rebuild
    // waited for a clean total while positive changes were skipped, so under a restored hold the
    // growth before the release was lost (closure C-M1). The anchor CAPTURES - deferred
    // re-anchor after a reset or compaction, session-start seed - still need a clean total.
    // Precedence: currency reset > resume rebuild > deferred re-anchor > session-start seed.
    const resetsAccumulation = currencyTransition || (establishingCurrency && !input.resumeUnestablished)
    const derivedThisStep = !resetsAccumulation && state.accumulationNeedsDerive
    let nextCounter = state.accumulationCounter
    let nextAnchor = state.accumulationAnchor
    let nextNeedsDerive = state.accumulationNeedsDerive
    let nextAnchorNeedsReset = state.accumulationAnchorNeedsReset
    // v1 with awareness off (V lib/hooks.ts updateContextUsage -> applyCurrencyMetadataOnly) counts no
    // work and captures no anchor; a currency transition or an unestablished reading retires them. An
    // unestablished resume with a saved anchor keeps it, as the accumulating path does above (v1 restores
    // the accepted binding, so its resume is not unestablished; R-92 brings that evidence to 3.x).
    const accumulating = input.accumulate !== false
    if (!accumulating) {
        if (resetsAccumulation) {
            nextCounter = 0
            nextAnchor = undefined
            nextNeedsDerive = false
            nextAnchorNeedsReset = true
        }
    } else if (resetsAccumulation) {
        nextCounter = 0
        nextNeedsDerive = false
        // A true transition bypasses the old baseline and therefore has a clean raw reading to
        // anchor immediately. Legacy establishment may preserve a matching sticky baseline; its
        // held count is still derived, so keep the existing safe-capture path armed until a later
        // clean total arrives rather than granting the old accumulation anchor invented currency.
        if (ranCleanTotal) {
            nextAnchor = count
            nextAnchorNeedsReset = false
        } else {
            nextAnchor = undefined
            nextAnchorNeedsReset = true
        }
        durableReasons.push("ordinary-counter-epoch-reanchor")
    } else if (state.accumulationNeedsDerive) {
        if (state.accumulationAnchor !== undefined) {
            nextCounter = Math.max(0, (resumedGuardOccupancy ?? count) - state.accumulationAnchor)
        }
        nextNeedsDerive = false
    } else if (ranCleanTotal) {
        if (state.accumulationAnchorNeedsReset) {
            nextAnchor = count
            nextAnchorNeedsReset = false
            durableReasons.push("accumulation-anchor-reset")
        } else if (state.accumulationAnchor === undefined) {
            nextAnchor = count
            durableReasons.push("accumulation-anchor-session-start")
        }
    }

    // Only positive deltas count. Skipped on a resume-derive step: the derive above
    // already reconstructed the FULL `count - anchor`, so adding the delta would
    // double-count a resume-mid-hold RELEASE whose genuine reading exceeds the estimate.
    if (accumulating && previousTokenCount !== null && !derivedThisStep && !resetsAccumulation) {
        const delta = count - previousTokenCount
        if (delta > 0 && !(baseline?.removalGuard && diagBaseline?.released)) nextCounter += delta
    }

    const freezeOrdinaryDecisions = ordinaryCurrency.requestMismatch || input.deferPhasePolicy === true
    // Freeze ordinary accumulation consumption, not mandatory currency sanitation.
    // A newly accepted epoch must never inherit the preceding epoch's anchor/counter.
    // CP-ctx-068 R2: the freeze KEEPS a resume rebuild (the rebuilt counter and the cleared flag)
    // and restores everything else. A frozen step still publishes its count; leaving the rebuild
    // pending would let its eventual net change charge every frozen step's growth, which the
    // running process deliberately excludes (closure C3-M1).
    if (accumulating && ordinaryCurrency.requestMismatch && !resetsAccumulation) {
        if (!derivedThisStep) {
            nextCounter = state.accumulationCounter
            nextNeedsDerive = state.accumulationNeedsDerive
        }
        nextAnchor = state.accumulationAnchor
        nextAnchorNeedsReset = state.accumulationAnchorNeedsReset
    }

    const phase = reconcilePhaseOnFigure({
        state,
        config,
        policy,
        contextLimit,
        count,
        usable,
        thresholdPct,
        rawThresholdPct,
        isNewTurn,
        freezeOrdinaryDecisions,
        resetsAccumulation,
        accumulation: { counter: nextCounter, anchor: nextAnchor, needsDerive: nextNeedsDerive },
    })
    if (accumulating) ({ nextCounter, nextAnchor, nextNeedsDerive } = phase)
    const {
        effectiveMode,
        accumulationInterval,
        managementPhaseThreshold,
        criticalThreshold,
        nextActivated,
        nextCriticalActive,
        nextManagementPhaseActive,
        nextAdvisoryShown,
        nextManagementPhaseShown,
        nextCriticalShown,
        nextCheckpointActive,
        nextCheckpointEpoch,
        nextInitManagementUsedThisEpoch,
        nextAssessmentStepCounter,
        nextAssessmentCompletePending,
        nextPhaseReason,
        nextStepsSinceManagement,
        nextTurnBoundaryExit,
        nextTurnBoundaryGeneration,
        nextTurnBoundaryVoluntary,
        nextExecuteCompletedPendingExit,
        nextCooldownPending,
        nextLastExitTier,
        nextCliManagementOccurredLastStep,
        stickyBaselineAvertedPathAPin,
        activationReason,
        checkpointFired,
        assessmentClosed,
        capacityEntered,
        exitTier,
        exited,
        advisoryRearmed,
        managementPhaseRearmed,
        criticalRearmed,
    } = phase
    durableReasons.push(...phase.durableReasons)

    // --- assemble ----------------------------------------------------------
    const stepFinish = selectLastStepFinishIdentity(selected)
    const stepFinishPartId = stepFinish?.partId ?? null
    // PA-3 classifies a same-assistant `execute-management` commit that lands BEFORE the
    // physical step-finish as semantically post-reading. The cutoff is that step-finish;
    // with none present the message's last part bounds it. A malformed last step-finish
    // withholds part identity instead of backfilling from an older event. The journal
    // classifier uses message ordinal, so this does not weaken its same-message post-reading rule.
    const semanticRequestCutoff = {
        messageId: assistantInfo.id,
        partId: stepFinish ? (stepFinishPartId ?? "") : (findLastPartId(selected) ?? ""),
    }

    // --- PA-1 journal half (§9.4 conservative growth charge) ----------------
    const journal = journalReconciliation?.(semanticRequestCutoff) ?? {
        changes: [],
        postReadingOutputGrowth: 0,
        postReadingRegionGrowth: 0,
        compressionUndoGrowth: 0,
        restoredOutputGrowth: 0,
    }
    // The compression term is charged ONLY while the effective count is a CARRIED estimate,
    // and the scoping is the whole reason the charge is safe to add unconditionally per
    // step. Cleanup removes a contiguous branch, so whenever a compression record's commit
    // is gone every surviving MEASURED reading necessarily predates that compression and is
    // therefore already large enough — charging on top of it would over-project permanently,
    // for the rest of the session, since a dead commit never revives.
    //
    // The genuinely dangerous case is the other one, and it is why §9.4 exists: the sticky
    // post-management baseline HOLDs a count measured when the block was still standing, and
    // after the undo `estimatePostAnchorGrowth` finds nothing post-anchor to add because the
    // anchor itself is gone. That is the stale-low base an overflow projection must not
    // reuse. `provenance === "derived"` is exactly that state, and it self-clears the moment
    // a genuine strictly-post-anchor reading is adopted (R1 RELEASE).
    //
    // The output term needs no such scoping: `relation` already carries it, and a revision
    // becomes `included-in-reading` as soon as a newer reading exists.
    //
    // ACCEPTED OVERLAP, stated rather than hidden: on the held path the report-only
    // post-anchor growth term and this charge can both cover the same content. §9.4 says
    // "prefer overestimation", so the overlap is resolved in favour of over-projecting. The
    // field-test rider on this change measures it (projection vs actual after an undo).
    //
    // ⚠ A SECOND OVERLAP THE ABOVE DOES NOT COVER (B1-4), because the implication runs one
    // way only. "Derived ⟸ the baseline predates the undo" is sound; the converse is not.
    // The journal is append-only with no ordinary GC, so a dead record persists — and a LATER
    // unrelated management operation can arm a FRESH derived baseline from a view that
    // already reflects that record's undo. The counterfactual then values the same old
    // restoration again and charges it, solely because the NEW baseline is `derived`. Nothing
    // here ties the restoration to a baseline or reading that could actually predate it.
    //
    // Live scope today, stated precisely rather than as a general alarm: the source-message
    // half of `compressionUndoGrowth` is structurally zero while the flat omit floor outlives
    // the record (see `journal-reconciliation.ts`), so only the PREDECESSOR-REACTIVATION term
    // can repeat — bounded by summary size, not by the compressed source behind it. Step 9
    // unmasks the larger half, so the discriminator is owed BEFORE that lands, not after.
    //
    // Not fixed here, and the direction is why: this over-projects, which §9.4 prefers, so it
    // costs recoverable capacity rather than transport safety.
    //
    // THE DISCRIMINATOR, designed and approved but NOT LANDED — recorded so the pickup is
    // mechanical rather than a re-derivation. Charge only the records whose undo the CURRENT
    // baseline could not already reflect:
    //
    //   1. `armPostManagementBaseline` (`post-management-baseline.ts`) already receives
    //      `messages`, so at arm time it can replay the journal and snapshot the set of block
    //      IDs ALREADY skipped — those whose restoration `baselineCount` necessarily includes,
    //      because the tool's post-op estimate was measured against a view that already had
    //      them back.
    //   2. This charge then values `skippedBlockIds \ snapshotAtArm` instead of every skip.
    //   3. Absent snapshot ⇒ charge everything, i.e. exactly today's behaviour. That fallback
    //      is what lets the field be LIVE-ONLY and keeps this off the persisted-literal
    //      cascade (`snapshotPersistedSessionState` + `remapForkedState`): a restart or fork
    //      degrades to over-projection, which is the safe direction, rather than to silence.
    //
    // Deliberately not improvised beside the existing rule while the lane that owns the
    // charge's denomination was still open — two scoping rules written independently is how
    // they drift. Owed BEFORE §15 step 9, which unmasks the larger (source-message) half.
    // The REGION term is summed unconditionally, exactly like its tool-output sibling and unlike
    // the compression term. The distinction is the one drawn two paragraphs above: the compression
    // charge needs `provenance === "derived"` scoping because a dead commit never revives and
    // charging on top of a surviving MEASURED reading would over-project permanently. A region
    // revision carries no such asymmetry — `relation` already scopes it, and the revision
    // classifies `included-in-reading` as soon as a newer reading exists, so the term returns to
    // zero on its own without anyone clearing it (CP-040 §3.5.3, audit F-1).
    // Gate C re-audit S-B3 — the OUTPUT-RESTORATION term takes the compression term's scoping,
    // for the compression term's reason, which the paragraphs above already state in full: a dead
    // commit never revives, so charging it on top of a surviving MEASURED reading over-projects
    // permanently rather than transiently. The output half was summed unconditionally, and
    // `relation` does NOT scope it the way it scopes ordinary post-reading growth — an unlocatable
    // commit classifies `post-reading` forever, so no number of genuine readings retires it.
    // Measured: 164 tokens charged identically against three successive genuine readings, each of
    // which had already measured the restored body. That is lost usable capacity on an honest
    // count, not a transport-safety margin.
    //
    // RESIDUAL, stated rather than implied: this makes the charge baseline-RELATIVE only in the
    // sense that a carried estimate gates it. It does NOT tie a restoration to the particular
    // baseline that could have predated it, so the second overlap described at length above —
    // a LATER unrelated management operation arming a fresh derived baseline from a view that
    // already reflects an old undo — still double-charges that old restoration. The
    // snapshot-at-arm discriminator sketched above remains the fix for both terms, and remains
    // unimplemented; it is owed before §15 step 9, not by this repair.
    const growthCharge = Math.max(
        0,
        journal.postReadingOutputGrowth +
            journal.postReadingRegionGrowth +
            (provenance === "derived"
                ? journal.compressionUndoGrowth + journal.restoredOutputGrowth
                : 0),
    )

    const transition: ContextUsageTransition = {
        providerReading: {
            identity: {
                messageId: assistantInfo.id,
                // No usable last step-finish ID → no part-level identity is claimed. `""` is the
                // absence, never a fabricated id (F-46): PA-3's part-aware baseline
                // conversion admits only "uniquely proven part identity" and otherwise
                // clears, so the conservative branch is the one an absence selects.
                stepFinishPartId: stepFinishPartId ?? "",
                timeCreated: selectedCreatedAt,
            },
            usage: {
                input: inputTokens,
                output: outputTokens,
                reasoning,
                cacheRead,
                cacheWrite,
            },
            provider: assistantInfo.providerID ?? "",
            model: assistantInfo.modelID ?? "",
            semanticRequestCutoff,
        },
        readingUsable: true,
        // Every target whose ACTIVE revision differs from the one this reading was
        // denominated against, classified by `relation` (PA-2). Produced journal-side and
        // bound through `ReconciliationInput`.
        selectedRevisionChanges: journal.changes,
        ordinary: {
            // Names the counting instrument the effective count is denominated in, so a
            // later `affectedViewDelta` cannot be summed across currencies (PA-3).
            counterId: provenance === "measured" ? "provider-usage" : "icm-estimate",
            counterEpoch: ordinaryCurrency.epoch,
            readingIdentity: ordinaryCurrency.identity,
            acceptedReadingBinding: ordinaryCurrency.binding,
            epochRelation: ordinaryCurrency.relation,
            requestMismatch: ordinaryCurrency.requestMismatch,
            affectedViewDelta: 0,
            effectiveCount: count,
        },
        overflow: {
            // A usable reading exists, so overflow projects from it (§9.3) — UNLESS the
            // reading it would anchor to is one this session INHERITED rather than earned
            // (§9.4 F2-FIRST-PROJECTION).
            //
            // This widens the GROWTH term; it deliberately does NOT suppress the reading.
            // Suppressing it was the first shape tried and it is wrong: the
            // conservative-unknown branch returns before the applier, so `lastTokenCount`
            // is never established, `getProjectionBase` returns null, and `projectOverflow`
            // declines to project AT ALL. That trades an under-projection for no projection
            // — strictly worse, and silently so.
            //
            // The governing distinction: the inherited reading is usable as a same-currency
            // BASE (an honest measured total of what the provider last saw) and NOT usable as
            // a GROWTH ANCHOR for this changed view — because restored source precedes it,
            // and an anchored projection cannot see anything earlier.
            //
            // Evaluated through the SHARED predicate, not a local field read: the same
            // question is asked at the overflow projection seam, so overflow-only mode — where
            // this producer never runs at all — reaches the identical answer.
            fullProjectionRequired: requiresFullCurrentViewProjection(state, messages),
            // §9.4 conservative growth charge, computed above. A base adjustment only —
            // never an eighth summed projection component (see `getProjectionBase`).
            growthCharge,
        },
        resultingContextAwareness: {
            // One discriminated datum, not three loose fields (CP-046): the applier hands
            // this straight to `setContextCount`, the sole post-construction writer.
            count: {
                count,
                usagePct: displayPct,
                provenance,
                // R1 — THIS PRODUCER ALWAYS ESTABLISHES, and `provenance` already selects which
                // lineage it establishes: a genuine accepted reading → `provider-measured`, a HOLD
                // recomputation → `ordinary-epoch`.
                //
                // ⚠ THE HOLD ARM IS FINDING B, AND IT IS WHY THERE IS NO DEFAULT. This branch
                // re-derives its number as `baselineCount + estimatePostAnchorGrowth(...)` using the
                // epoch's own counter — new arithmetic from an anchor, i.e. a DIFFERENT PRODUCER
                // from whatever last wrote the scalar. Under the superseded "derived carries" rule
                // it inherited a preceding overflow projection's label: measured, a HOLD of 73,151
                // arriving after an O value of 77,312 was tagged `overflow-projection` and re-armed
                // its 900 consumed reasoning. The value is anchored E, and it says so.
                //
                // Note what this does NOT do: when the observer finds no usable reading, this
                // producer never runs (`readingUsable: false` returns above the applier), so nothing
                // is written and the retained value and its basis survive intact. (v1's binders read
                // a surviving overflow-written O value there to continue it; 3.x writes none, fu1 F5.)
                basis: { kind: "establish", removalGuard: nextBaseline?.removalGuard ?? null },
            },
            overflowReasoningCarry: nextCarry,
            activated: nextActivated,
            criticalActive: nextCriticalActive,
            managementPhaseActive: nextManagementPhaseActive,
            advisoryShown: nextAdvisoryShown,
            managementPhaseShown: nextManagementPhaseShown,
            criticalShown: nextCriticalShown,
            postManagementBaseline: nextBaseline,
        },
        resultingAccumulation: {
            counter: nextCounter,
            anchor: nextAnchor,
            needsDerive: nextNeedsDerive,
            anchorNeedsReset: nextAnchorNeedsReset,
        },
        resultingPhaseState: {
            assessmentCheckpointActive: nextCheckpointActive,
            checkpointEpoch: nextCheckpointEpoch,
            initManagementUsedThisEpoch: nextInitManagementUsedThisEpoch,
            assessmentStepCounter: nextAssessmentStepCounter,
            assessmentCompletePending: nextAssessmentCompletePending,
            phaseReason: nextPhaseReason,
            stepsSinceManagement: nextStepsSinceManagement,
            turnBoundaryExit: nextTurnBoundaryExit,
            turnBoundaryGeneration: nextTurnBoundaryGeneration,
            turnBoundaryVoluntary: nextTurnBoundaryVoluntary,
            executeCompletedPendingExit: nextExecuteCompletedPendingExit,
            cooldownPending: nextCooldownPending,
            lastExitTier: nextLastExitTier,
            cliManagementOccurredLastStep: nextCliManagementOccurredLastStep,
        },
        application: {
            class: durableReasons.length > 0 ? "durable" : "local",
            durableReasons,
        },
    }

    return {
        readingUsable: true,
        transition,
        diagnostics: {
            contextLimit,
            usable,
            displayPct,
            thresholdPct,
            rawThresholdPct,
            effectiveMode,
            accumulationInterval,
            managementPhaseThreshold,
            criticalThreshold,
            baseline: diagBaseline,
            stickyBaselineAvertedPathAPin,
            activationReason,
            checkpointFired,
            assessmentClosed,
            capacityEntered,
            exitTier,
            exited,
            advisoryRearmed,
            managementPhaseRearmed,
            criticalRearmed,
            resetsAccumulation,
        },
    }
}

/** The unchanged v1 phase policy, separated from provider accounting so v2 can
 * feed Core's usage figure without inventing a synthetic provider reading.
 * Pure: the caller applies its candidate, and settles provisional exits later. */
export function reconcilePhaseOnFigure(input: {
    state: SessionState
    config: PluginConfig
    policy: EnrolledContextAwarenessPolicy
    contextLimit: number
    count: number
    usable: number
    thresholdPct: number
    rawThresholdPct: number
    isNewTurn: boolean
    freezeOrdinaryDecisions: boolean
    resetsAccumulation: boolean
    accumulation: { counter: number; anchor: number | undefined; needsDerive: boolean }
}) {
    const {
        state,
        config,
        policy,
        contextLimit,
        count,
        usable,
        thresholdPct,
        rawThresholdPct,
        isNewTurn,
        freezeOrdinaryDecisions,
        resetsAccumulation,
    } = input
    let {
        counter: nextCounter,
        anchor: nextAnchor,
        needsDerive: nextNeedsDerive,
    } = input.accumulation
    const durableReasons: string[] = []
    // Defence-in-depth: resolve "auto" here too. If hook ordering leaves resolvedMode
    // unset, "auto" would fall through to the cyclic interval (0) and disable checkpoints
    // permanently — a deadlock.
    let effectiveMode: ManagementMode = state.resolvedMode ?? policy.configuredMode
    if (effectiveMode === "auto") {
        effectiveMode =
            contextLimit >= config.contextAwareness.modeAutoThreshold ? "optimize" : "cyclic"
    }
    const accumulationInterval =
        effectiveMode === "compact"
            ? policy.accumulationInterval.compact
            : effectiveMode === "optimize"
              ? policy.accumulationInterval.optimize
              : policy.accumulationInterval.cyclic
    const managementPhaseThreshold = policy.thresholds.managementPhase
    const capacity = resolveCapacityThreshold(state, policy)
    const capacityHeld = capacityThresholdHolds(capacity, count, usable)
    const wouldCapacityFire = capacityHeld === true && !state.contextAwareness.managementPhaseActive
    let nextActivated = state.contextAwareness.activated
    let nextCheckpointActive = state.assessmentCheckpointActive
    let nextAssessmentStepCounter = state.assessmentStepCounter
    let nextAssessmentCompletePending = state.assessmentCompletePending
    let nextCheckpointEpoch = state.checkpointEpoch
    let nextInitManagementUsedThisEpoch = state.initManagementUsedThisEpoch
    let activationReason: ReconciliationDiagnostics["activationReason"] = null
    let checkpointFired = false
    let assessmentClosed: ReconciliationDiagnostics["assessmentClosed"] = null
    if (
        !freezeOrdinaryDecisions &&
        !resetsAccumulation &&
        accumulationInterval > 0 &&
        !state.contextAwareness.managementPhaseActive &&
        !state.assessmentCheckpointActive &&
        !isNewTurn && // C2: defer checkpoint to next step at a turn boundary
        !wouldCapacityFire && // M2: capacity takes priority (§3.3)
        nextCounter >= accumulationInterval
    ) {
        if (!nextActivated) {
            nextActivated = true
            activationReason = "assessment-checkpoint"
        }
        nextCheckpointActive = true
        nextAssessmentStepCounter = 0
        nextAssessmentCompletePending = false
        nextCheckpointEpoch = state.checkpointEpoch + 1
        nextCounter = 0
        nextAnchor = count // DD-1/B5: re-anchor at the live zeroing
        nextNeedsDerive = false // CP-ctx-068 R2: a re-zeroing cancels a pending rebuild
        nextInitManagementUsedThisEpoch = false
        checkpointFired = true
        durableReasons.push("checkpoint-fire")
    }
    // Reads the POST-fire value, exactly as the pre-extraction source did: a checkpoint
    // firing this step immediately advances its own step counter 0 → 1.
    const storedNoticeDelivery = effectiveDelivery(state.requestContext) === "refuse"
    // Lifetime origin survives a serving-model/policy switch. First sight on an allowing
    // request still cannot credit the response that preceded that presentation.
    const checkpointNoticeGated =
        state.noticeDelivery.checkpoint?.requestOnly === false ||
        state.noticeDelivery.checkpointRestatement ||
        (storedNoticeDelivery && checkpointFired)
    const managementEntryNoticePending =
        storedNoticeDelivery &&
        state.contextAwareness.managementPhaseActive &&
        !state.managementPhaseActiveLastStep
    const managementNoticeGated =
        state.noticeDelivery.management?.requestOnly === false ||
        state.noticeDelivery.managementRestatement ||
        managementEntryNoticePending
    if (
        nextCheckpointActive &&
        !freezeOrdinaryDecisions &&
        (!checkpointNoticeGated || state.noticeDelivery.checkpointEvidence || checkpointFired)
    ) {
        nextAssessmentStepCounter++
        // A newly fired stored checkpoint reserves counter 1 for its one-time directive, but
        // cannot close on the response or user boundary that preceded first presentation.
        if (checkpointNoticeGated && checkpointFired) {
            // First-sight evidence is supplied by the caller, never manufactured.
        } else if (isNewTurn) {
            nextCheckpointActive = false
            nextAssessmentCompletePending = true
            assessmentClosed = "turn-boundary"
        } else if (nextAssessmentStepCounter >= config.contextAwareness.assessmentStepLimit) {
            nextCheckpointActive = false
            nextAssessmentCompletePending = true
            assessmentClosed = "step-limit"
        }
    }
    const criticalThreshold = policy.thresholds.critical
    let nextCriticalActive = state.contextAwareness.criticalActive
    if (!freezeOrdinaryDecisions && criticalThreshold > 0)
        nextCriticalActive = thresholdPct >= criticalThreshold
    let nextManagementPhaseActive = state.contextAwareness.managementPhaseActive
    let nextPhaseReason = state.phaseReason
    let capacityEntered = false
    if (!freezeOrdinaryDecisions && (capacity.kind === "reserve" || capacity.enabled)) {
        if (capacityHeld === true && !state.contextAwareness.managementPhaseActive) {
            // §3.3: capacity threshold overrides an open assessment checkpoint.
            if (nextCheckpointActive) {
                nextCheckpointActive = false
                nextAssessmentStepCounter = 0
                assessmentClosed = "capacity-override"
            }
            // C3: unconditionally clear a pending assessment notice — turn-boundary
            // closure may have set it before capacity entry runs.
            nextAssessmentCompletePending = false
            if (!nextActivated) {
                nextActivated = true
                activationReason = "capacity-threshold"
            }
            nextManagementPhaseActive = true
            nextPhaseReason = "capacity-threshold"
            // H6: cycle count increments at EXIT (inject.ts), not entry (§3.6).
            nextCounter = 0
            nextAnchor = count // DD-1/B5: re-anchor at the live zeroing
            nextNeedsDerive = false // CP-ctx-068 R2: a re-zeroing cancels a pending rebuild
            nextInitManagementUsedThisEpoch = false
            capacityEntered = true
            durableReasons.push("capacity-entry")
        }
    }
    // C3 (defect 13): a SIBLING of the capacity-entry gate, not nested inside it, so an
    // active phase exits regardless of managementPhaseThreshold.
    let nextStepsSinceManagement =
        isNewTurn && !freezeOrdinaryDecisions ? 0 : state.stepsSinceManagement
    let nextTurnBoundaryExit = state.turnBoundaryExit
    let nextTurnBoundaryGeneration = state.turnBoundaryGeneration
    let nextTurnBoundaryVoluntary = state.turnBoundaryVoluntary
    let nextExecuteCompletedPendingExit = state.executeCompletedPendingExit
    let nextCooldownPending = state.cooldownPending
    let nextLastExitTier = state.lastExitTier
    let nextCliManagementOccurredLastStep = state.cliManagementOccurredLastStep
    let stickyBaselineAvertedPathAPin = false
    let exitTier: ExitTier = null
    let exited = false
    if (nextManagementPhaseActive && !freezeOrdinaryDecisions) {
        // C1 (§3.5): consume the promote-management signal for this step before exit
        // evaluation. Its clear is part of the exit computation, not a separate write.
        const cliManaged = state.cliManagementOccurredLastStep
        nextCliManagementOccurredLastStep = false
        // Surface 7 (observability only): the sticky baseline suppressed a stale-high
        // reading that WOULD have hit PATH A on the raw scan. Not a discriminator.
        stickyBaselineAvertedPathAPin =
            managementPhaseThreshold > 0 &&
            rawThresholdPct >= managementPhaseThreshold &&
            capacityHeld === false
        const exitResult = evaluateExitCondition({
            compact: effectiveMode === "compact",
            noticeEvidence:
                !managementEntryNoticePending &&
                (!managementNoticeGated || state.noticeDelivery.managementEvidence),
            capacityHeld,
            thresholdPct,
            managementPhaseThreshold,
            turnBoundaryExit: state.turnBoundaryExit,
            turnBoundaryGeneration: state.turnBoundaryGeneration,
            turnBoundaryVoluntary: state.turnBoundaryVoluntary,
            managementActivityGeneration: state.managementActivityGeneration,
            lastStepHadManagementTool: state.lastStepHadManagementTool,
            lastManagementSucceeded: state.lastManagementSucceeded,
            stepsSinceManagement: nextStepsSinceManagement,
            sunsetTurns: config.contextAwareness.sunsetSteps,
            cliManagementOccurred: cliManaged,
            executeCompleted: state.executeCompletedPendingExit,
            stagedOpsEmpty: state.stagedOps.length === 0,
        })
        nextStepsSinceManagement = exitResult.newStepsSinceManagement
        if (exitResult.turnBoundaryConsumed) {
            nextTurnBoundaryExit = false
            nextTurnBoundaryGeneration = null
            // A matching Tier-2 candidate carries its grade through overflow to inject;
            // stale / non-Tier-2 signals are fully cleared now.
            nextTurnBoundaryVoluntary = exitResult.admittedTurnBoundaryGrade === "V"
        }
        if (exitResult.executeCompletedConsumed) nextExecuteCompletedPendingExit = false
        if (exitResult.shouldExit) {
            // Phase preservation: managementPhaseActive stays true while cooldownPending
            // is set, so inject.ts's threshold gate can fire the cooldown and clear it.
            nextCooldownPending = true
            nextLastExitTier = exitResult.exitTier
        }
        exitTier = exitResult.exitTier
        exited = exitResult.shouldExit
    }
    let nextAdvisoryShown = state.contextAwareness.advisoryShown
    const advisoryRearmed =
        !freezeOrdinaryDecisions &&
        nextAdvisoryShown &&
        policy.thresholds.advisory > 0 &&
        thresholdPct < policy.thresholds.advisory
    if (advisoryRearmed) nextAdvisoryShown = false
    let nextManagementPhaseShown = state.contextAwareness.managementPhaseShown
    const managementPhaseRearmed =
        !freezeOrdinaryDecisions &&
        nextManagementPhaseShown &&
        (capacity.kind === "reserve" || capacity.enabled) &&
        capacityHeld === false
    if (managementPhaseRearmed) nextManagementPhaseShown = false
    let nextCriticalShown = state.contextAwareness.criticalShown
    const criticalRearmed =
        !freezeOrdinaryDecisions &&
        nextCriticalShown &&
        criticalThreshold > 0 &&
        thresholdPct < criticalThreshold
    if (criticalRearmed) nextCriticalShown = false
    return {
        effectiveMode,
        accumulationInterval,
        managementPhaseThreshold,
        criticalThreshold,
        nextCounter,
        nextAnchor,
        nextNeedsDerive,
        nextActivated,
        nextCriticalActive,
        nextManagementPhaseActive,
        nextAdvisoryShown,
        nextManagementPhaseShown,
        nextCriticalShown,
        nextCheckpointActive,
        nextCheckpointEpoch,
        nextInitManagementUsedThisEpoch,
        nextAssessmentStepCounter,
        nextAssessmentCompletePending,
        nextPhaseReason,
        nextStepsSinceManagement,
        nextTurnBoundaryExit,
        nextTurnBoundaryGeneration,
        nextTurnBoundaryVoluntary,
        nextExecuteCompletedPendingExit,
        nextCooldownPending,
        nextLastExitTier,
        nextCliManagementOccurredLastStep,
        stickyBaselineAvertedPathAPin,
        activationReason,
        checkpointFired,
        assessmentClosed,
        capacityEntered,
        exitTier,
        exited,
        advisoryRearmed,
        managementPhaseRearmed,
        criticalRearmed,
        durableReasons,
    }
}
