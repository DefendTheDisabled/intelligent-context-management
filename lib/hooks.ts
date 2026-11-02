import { readHostMessages } from "./shared-utils"
import { semanticToolInList } from "./host/tool-binding"
import {
    guardQueueApplication,
    prepareApplicationBaseline,
    queueRemovalAccounting,
} from "./tools/guarded-queue-accounting"
import { projectPostInstallState } from "./tools/execute"
import {
    guardRemovalApplication,
    removalTotal,
    type RemovalAdjustment,
    type ScopedRemovalAccounting,
} from "./accounting/removal-guard"
import type { OpencodeClient } from "@opencode-ai/sdk"
import type {
    ContextUsageTransition,
    EnrolledContextAwarenessPolicy,
    ModelLimitIdentity,
    OrdinaryReadingIdentity,
    OverflowProjectionProfile,
    SessionState,
    WithParts,
} from "./state"
import type { PluginInput } from "@opencode-ai/plugin"
import type { ConfigProvidersResponses, Model, Provider } from "@opencode-ai/sdk/v2"
import type { Logger } from "./logger"
import type { PluginConfig } from "./config"
import {
    bodyProtectedColumnApplies,
    compressedBlocksProtected,
    distilledOutputsProtected,
} from "./messages/body-protected"
import {
    ensureEnrolledContextAwarenessPolicy,
    resolveEnrolledContextAwarenessPolicy,
} from "./config"
import { logEnrolledContextAwarenessPolicy, normalizeDisabledAgentNames } from "./enrollment"
import {
    projectOverflow,
    resolveOverflowAnchorIndex,
    resolveOverflowCounterIdentity,
    resolveQueueCurrencyIdentity,
} from "./messages/overflow-protection"
import {
    applyRetainedOverflowContinuation,
    buildOverflowProjectionTransaction,
    resolveTransactionCounter,
    recordDegradation,
} from "./messages/overflow-currency"
// CP-ctx-058 L5a fixes B1 — needed to tell "this route qualifies nothing" from "this route
// qualifies the legacy profile", which `resolvePreferred` deliberately does not distinguish.
import { LEGACY_BODY_PROFILE_ID } from "./accounting/legacy-body-counter"
import { computeJournalReconciliation } from "./messages/journal-reconciliation"
import { createCertifiedSiblingValuer } from "./messages/certified-closure-valuation"
import {
    computeReconciliation,
    selectProviderReading,
    type ReconciliationDiagnostics,
} from "./messages/sync"
import { checkSession, setContextCount, getCapacityFigure, getCapacityThresholdPct } from "./state"
import {
    buildOrdinaryCounterEpoch,
    hasStaleOrdinaryEpochOperation,
    logOrdinaryEpochObservation,
    parseOrdinaryCounterEpoch,
    rekeyOrdinaryEpochState,
} from "./state/ordinary-counter-epoch"
import { observeReadingCurrency, sameAcceptedReadingBinding } from "./state/reading-provenance"
import { recomposeStagedPlan } from "./state/bind"
import { renderSystemPrompt } from "./prompts"
import { effectiveDelivery } from "./request-context"
import { resolveRequestMode } from "./request-mode"
import { capacityThresholdHolds, resolveCapacityThreshold } from "./compact-threshold"
import { handleStatsCommand } from "./commands/stats"
import { handleContextCommand } from "./commands/context"
import { handleHelpCommand } from "./commands/help"
import { handleSweepCommand } from "./commands/sweep"
import { ICM_CLI_COMMANDS } from "./commands/types"
import { createSessionState, restoreFromPersistence } from "./state/state"
import {
    capturePreApplyEvidence,
    postApplyThresholdPct,
    qualifiesForCapacityEvidence,
    qualifiesForResetCompletion,
    resolveManagementCapabilities,
} from "./state/reset-eligibility"
import { markPersistPending } from "./state/persistence"
import {
    installStagedQueue,
    logQueueExecuted,
    prepareDegradedCommitCandidate,
    prepareStagedQueue,
    settleFailedManagementAttempt,
    valueQueueApplication,
    type ApplyStagedQueueResult,
    type RealSummaryValuation,
} from "./state/staged-queue"
import {
    bindPreparedQueue,
    COMMIT_BOUNDARY_UNRESOLVED,
} from "./state/bind"
import { measureMessageTokensFor } from "./tools/compress"
import {
    projectionBindInputsFor,
    requiresProjectionValuation,
    valueStagedQueueInProjectionCurrency,
    type ProjectionQueueEffect,
} from "./tools/projection-queue-valuation"
import { activeOrdinaryCounter } from "./state/ordinary-accounting"
import { clearTurnBoundary, completeAppliedReset } from "./state/phase-lifecycle"
import {
    recordAccumulationZeroing,
    recordPhaseZeroings,
    type PhaseZeroingEvents,
} from "./state/accumulation-zeroing"
import {
    armPostManagementBaseline,
    estimatePostAnchorGrowth,
    // CP-ctx-058 L5a fixes 2 B5(b) — the HOLD-release predicate, imported rather than
    // reimplemented so the binder's lineage decision cannot drift from the producer that
    // actually performs the release.
    isAtOrBeforeAnchor,
} from "./state/post-management-baseline"
import { getDisplayCeiling } from "./shared-utils"
import { sendIgnoredMessage } from "./ui/notification"
import {
    getCurrentParams,
    hasTokenizedAssistantUsage,
    observeAppliedCallFirstTransform,
    type OverflowTokenCounter,
} from "./token-utils"

export type TerminalAssistantGrade = "V" | "I" | null

export interface TerminalAssistantObservation {
    assistantId: string | null
    observed: boolean
    finish: string | null
    providerExecutedPart: boolean
    grade: TerminalAssistantGrade
    lengthSetRetry: boolean
    liveContinuationTool: boolean
}

/**
 * Chronological order for message records: finite `time.created` first, raw id only as a
 * same-millisecond (or missing/non-finite timestamp) tie-break.
 *
 * Deliberately a local duplicate of OpenCode's `compareChronological` (CP-029), NOT an import:
 * ICM and OpenCode ship separately, and a cross-repo API dependency is not worth buying to
 * share five lines. Kept textually identical to OpenCode's copy so the two can be diffed —
 * the `typeof` guards are redundant with `Number.isFinite` by design, not by oversight.
 *
 * Raw `<`/`>` only, NEVER `localeCompare`: locale collation disagrees with raw order on
 * case-differing id suffixes, and reports 0 for distinct ids differing only by Unicode
 * normalization, which would let one message silently displace another.
 */
function compareChronological(
    a: { id: string; time?: { created?: number } },
    b: { id: string; time?: { created?: number } },
): number {
    const left = a.time?.created
    const right = b.time?.created
    if (
        typeof left !== "number" ||
        typeof right !== "number" ||
        !Number.isFinite(left) ||
        !Number.isFinite(right)
    )
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    if (left < right) return -1
    if (left > right) return 1
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/**
 * Observe the newest non-summary assistant exactly once and classify durable terminal evidence.
 * Selection is chronological rather than transformed-array position, because
 * compaction/injection may reorder the view presented to the hook (CP-042 P-1).
 *
 * It is chronological rather than maximum-ID because message IDs are NOT monotonic (CP-029):
 * OpenCode's `Identifier` keeps only the low 36 bits of the millisecond clock, so ascending ids
 * wrap every ~795 days (most recently 2026-08-14T11:19:55.136Z) and post-wrap `msg_000f…` ids
 * sort below every id from the preceding cycle; January-2026 legacy short ids sort low too.
 * Under max-ID selection a resumed pre-wrap session would pin this observation to a stale
 * assistant permanently — the terminal boundary would never arm, a management phase could
 * outlive its turn, and `finish:"length"` would never set the retry latch.
 */
export function observeTerminalAssistant(
    state: SessionState,
    messages: WithParts[],
    logger: Pick<Logger, "debug">,
): TerminalAssistantObservation {
    let latest: WithParts | undefined
    for (const message of messages) {
        if (message.info.role !== "assistant" || message.info.summary === true) continue
        if (!latest || compareChronological(message.info, latest.info) > 0) {
            latest = message
        }
    }

    if (!latest) {
        return {
            assistantId: null,
            observed: false,
            finish: null,
            providerExecutedPart: false,
            grade: null,
            lengthSetRetry: false,
            liveContinuationTool: false,
        }
    }

    const assistantId = String(latest.info.id)
    const info = latest.info as any
    const finish = typeof info.finish === "string" ? info.finish : null
    const parts = Array.isArray(latest.parts) ? latest.parts : []
    const providerExecutedPart = parts.some(
        (part: any) => part.type === "tool" && part.metadata?.providerExecuted === true,
    )
    const liveContinuationTool = parts.some(
        (part: any) =>
            part.type === "tool" &&
            part.metadata?.providerExecuted !== true &&
            !(part.state?.status === "error" && part.state?.metadata?.interrupted === true),
    )

    if (state.lastObservedTerminalAssistantId === assistantId) {
        return {
            assistantId,
            observed: false,
            finish,
            providerExecutedPart,
            grade: null,
            lengthSetRetry: false,
            liveContinuationTool,
        }
    }

    state.lastObservedTerminalAssistantId = assistantId
    clearTurnBoundary(state)

    let grade: TerminalAssistantGrade = null
    let lengthSetRetry = false
    if (info.error === undefined) {
        if (finish === "length") {
            if (state.contextAwareness.managementPhaseActive) {
                state.turnHasUnresolvedManagementRetry = true
                lengthSetRetry = true
            }
        } else if (info.structured !== undefined) {
            // StructuredOutput is an explicit successful terminal path even though its completed
            // local tool part remains in the message record.
            grade = "V"
        } else if (!liveContinuationTool) {
            if (finish === "stop") {
                grade = providerExecutedPart ? "I" : "V"
            } else if (finish === "unknown") {
                grade = "I"
            }
        }
    }

    if (grade !== null && state.contextAwareness.managementPhaseActive) {
        state.turnBoundaryExit = true
        state.turnBoundaryGeneration = state.managementActivityGeneration
        state.turnBoundaryVoluntary = grade === "V"
    }

    logger.debug("Terminal assistant observed", {
        assistantId,
        finish,
        providerExecutedPart,
        grade,
        lengthSetRetry,
        liveContinuationTool,
        assistantError: info.error !== undefined,
        phaseActive: state.contextAwareness.managementPhaseActive,
        queuePresent: state.stagedOps.length > 0,
        generation: state.managementActivityGeneration,
    })

    return {
        assistantId,
        observed: true,
        finish,
        providerExecutedPart,
        grade,
        lengthSetRetry,
        liveContinuationTool,
    }
}

export function applyQueueOnOverflowPreflight(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
    compressionOmittedMessageIds: ReadonlySet<string>,
    counter?: OverflowTokenCounter,
): ApplyStagedQueueResult | null {
    if (state.persistedStateUnreadable ||
        state.outputAuthority?.outputs.outputRepresentationAuthority !== "journal") {
        logger.warn("Overflow autoapply refused: journal authority is not installed")
        return null
    }
    if (config.contextAwareness.overflowProtection?.enabled === false) {
        return null
    }
    if (state.stagedOps.length === 0) {
        return null
    }

    // §9 rule 7 HEALTH GATE — "overflow persistence failure → do not autoapply; withhold."
    //
    // The explicit execute path realizes rule 7 by persisting the candidate BEFORE installing
    // it (`execute.ts`, ML-3). That mechanism is structurally unavailable here: this runs
    // inside the synchronous region of the message-transform hook, and `hooks.ts` above
    // depends on that synchrony ("Nothing between updateContextUsage and
    // insertManagementContext mutates managementPhaseActive"). Introducing an `await` would
    // open a window for a concurrent tool call or IPC command to mutate state mid-transform,
    // on every provider request's critical path — a cost out of all proportion to the risk.
    //
    // So rule 7's SUBSTANCE is honored synchronously instead: decline to auto-apply while
    // persistence is unhealthy, and let overflow fall back to WITHHOLDING, which is its
    // native behaviour and always transport-safe. The request still gets sendable; it simply
    // recovers capacity by withholding recoverable output rather than by applying a queue
    // whose result could not be durably recorded.
    //
    // `persistFailedOutstanding` is the discriminator because neither existing signal can be
    // one: `persistPending` is equally true for ordinary dirtiness, and `persistPendingReason`
    // is not rewritten by the flush's re-arm.
    //
    // ACCEPTED RESIDUAL: on the healthy path the post-apply flush is still deferred, so a
    // crash between apply and flush can lose the record of an applied queue. Bounded by the
    // re-arm, and by `compileQueue`'s fail-closed validation of any stale queue resurrected
    // afterwards. Same class as the `flushPendingPersistence` last-step residual.
    if (state.persistFailedOutstanding) {
        logger.warn(
            "Overflow queue auto-apply skipped — persistence unhealthy; withholding instead",
            {
                opCount: state.stagedOps.length,
                persistPendingReason: state.persistPendingReason,
            },
        )
        return null
    }

    // CP-ctx-058 L5 AUDIT SHOULD-FIX 1 - HOISTED ABOVE THE VALUATION, and the disposition is
    // unchanged: this gate always declined and withheld. What moved is WHEN it declines.
    //
    // It used to sit below `valueStagedQueueInProjectionCurrency`, so a P != E queue on a stale
    // ordinary epoch paid for a state clone, a clone-prepare, a clone-BIND and two full-view
    // renders and tokenizations - on the transform hook's synchronous critical path - to produce
    // a figure this gate then guaranteed nothing would consume. The decline is traceless, so that
    // was cost rather than incorrectness; it is still cost nothing buys.
    //
    // It also closes a DISCLOSURE defect measured while moving it: a stale epoch makes the
    // queue fail closed INSIDE the valuation, so the step declined wearing the valuation-failure
    // signature ("unvalued in this step's projection currency") and the real cause never reached
    // the operator. The cause-specific warn now fires first.
    //
    // It joins the persistence-health gate above for the reason that one sits there: both answer
    // "may this queue be applied at all", which is prior to "what is it worth".
    if (hasStaleOrdinaryEpochOperation(state)) {
        logger.warn("Overflow queue auto-apply skipped — stale ordinary counter epoch; withholding instead", {
            disposition: "retained-and-withheld",
            opCount: state.stagedOps.length,
            ordinaryCounterEpoch: state.ordinaryCounterEpoch,
        })
        return null
    }

    const projection = projectOverflow(state, config, messages, compressionOmittedMessageIds, counter)
    if (projection === null || projection.projected <= projection.triggerThreshold) {
        return null
    }

    // CB-4 — the exact raw request-tail boundary, HOISTED ABOVE THE VALUATION (R-C6).
    //
    // It moved because the valuation now BINDS on its clone, and a bind needs this boundary. The
    // gate keeps its disposition exactly: `null` means the tail sequence cannot be proven, and
    // CJ-5/§2.4/§4.2/§9 rule 2 all give one answer — do not autoapply, retain the queue and
    // withhold. Resolving it here also means a queue that cannot commit is never valued, and the
    // `COMMIT_BOUNDARY_UNRESOLVED` disclosure still fires for exactly the population it described.
    //
    // It does NOT degrade the way CB-3 does, and the asymmetry is the point. Overflow's autoapply
    // is ICM's own convenience, not something the agent asked for: declining it costs nothing the
    // agent chose, the queue survives intact for a later *explicit* execute that can bind it with
    // exact records, and withholding is overflow's native, always transport-safe recovery.
    // Applying here without records would spend the queue's one chance at an exact commit to save
    // a step ICM was going to protect anyway.
    //
    // Resolving before `prepareStagedQueue` remains deliberate: preparing first would advance
    // `managementActivityGeneration` (CP-042 obligation 1) for an attempt that never mutates
    // anything.
    const bindInputs = projectionBindInputsFor(state, config, messages)
    const commitBoundary = bindInputs.commitBoundary
    if (!commitBoundary) {
        // The shared signature, with the disposition that distinguishes this site from the
        // two degrade entrances: nothing is applied here, so `noteCommitDegraded` is
        // deliberately NOT called — there is no capability loss for an operator warning to
        // report, and raising one would be a false positive.
        logger.warn(COMMIT_BOUNDARY_UNRESOLVED, {
            path: "overflow-preflight",
            disposition: "retained-and-withheld",
            reason: "no provable raw request-tail sequence (CB-4) — queue retained, withholding instead",
            opCount: state.stagedOps.length,
        })
        return null
    }

    // CP-ctx-058 R-C6 — THE BIND INPUTS, BUILT ONCE AND SPENT ON BOTH BINDS.
    //
    // The clone-bind inside the valuation and the live bind below must be denominated by the same
    // arithmetic, and building them once is what guarantees that rather than leaving two call
    // sites to happen to agree. The counters are safe to share because `ordinaryCounters`' object
    // identity is preserved BY REFERENCE through `cloneStateForValuation`, so a counter built here
    // IS the clone's counter. `valueCertifiedSiblings` is deliberately NOT built here: it captures
    // its state by reference and memoizes a compression snapshot, so each bind builds its own over
    // the state it values (see `ProjectionBindInputs`).
    // Built above by `projectionBindInputsFor`, the single construction the tests drive too.

    // CP-ctx-058 §5.3 step 4 — ACTIVATED. P != E NO LONGER MEANS "RETAIN"; IT MEANS "VALUE IN P".
    //
    // Staged effects are valued in E, the ordinary epoch's arithmetic. When an admitted
    // provider-measured base binds P = Q and Q differs from E, auto-applying an E-denominated saving
    // against a P-denominated projection is the mixed basis §5 exists to close, arriving through the
    // credit rather than through the base. The superseded behaviour here took step 4's own FAILURE
    // clause unconditionally — retain and withhold — which is safe but spends queue-first recovery,
    // the floor's cheapest tier, on precisely the sessions whose currencies disagree.
    //
    // THE USER'S RULING IS QUEUE-FIRST ON MISMATCH. So the queue is valued in the transaction's own
    // currency by rendering the request as it stands and as it would stand installed, and pricing
    // the difference in P (`projection-queue-valuation.ts`). The whole valuation runs against clones,
    // so a DECLINE leaves no trace — `managementActivityGeneration` cannot record an event that did
    // not happen, and `output.messages` reaches the authoritative render at `:3073` untouched.
    //
    // The failure clause survives, narrowed to what it is for: if the valuation cannot produce a
    // figure, retain and withhold. Never install unvalued.
    let projectionEffect: ProjectionQueueEffect | null = null
    const unvaluedTransaction = state.overflowBoundEffects?.transaction
    if (unvaluedTransaction?.requiresPValuation === true) {
        // A STALE transaction is refused rather than valued, and the reason is the consumer's:
        // the adjustment site below declines to spend a figure against a stale record, so valuing
        // one would be work whose result nothing may consume. This preserves the pre-activation
        // disposition for exactly the population that still cannot be served.
        if (!requiresProjectionValuation(unvaluedTransaction)) {
            logger.warn(
                "Overflow queue auto-apply skipped — staged effects are unvalued in this step's projection currency and the transaction is stale; withholding instead",
                {
                    opCount: state.stagedOps.length,
                    projectionProfile: unvaluedTransaction.currency.profile?.profileId ?? null,
                    projectionOrigin: unvaluedTransaction.origin,
                },
            )
            return null
        }
        try {
            projectionEffect = valueStagedQueueInProjectionCurrency({
                state,
                config,
                logger,
                messages,
                compressionOmittedMessageIds,
                // R-C6 — the SAME object the live bind below spends.
                bind: bindInputs,
            })
        } catch (error) {
            logger.warn(
                "Overflow queue auto-apply skipped — staged effects are unvalued in this step's projection currency; withholding instead",
                {
                    disposition: "retained-and-withheld",
                    opCount: state.stagedOps.length,
                    projectionProfile: unvaluedTransaction.currency.profile?.profileId ?? null,
                    projectionOrigin: unvaluedTransaction.origin,
                    error,
                },
            )
            return null
        }
        logger.info("Overflow queue valued in projection currency", {
            opCount: state.stagedOps.length,
            projectionProfile: unvaluedTransaction.currency.profile?.profileId ?? null,
            projectionOrigin: unvaluedTransaction.origin,
            projectionCounter: projectionEffect.counterKind,
            projectionPreAnchorDelta: projectionEffect.preAnchorDelta,
            projectionPostAnchorDelta: projectionEffect.postAnchorDelta,
            projectionTotalDelta: projectionEffect.totalDelta,
        })
    }

    // The SECOND commit path (grounding §3.2): overflow may apply the whole queue
    // autonomously, so irreversibility begins here just as it does at `execute-management`.
    // It therefore binds too — CJ-3's "one commit boundary for the whole batch" must hold
    // for an overflow-applied batch, or an autonomously committed compress would create a
    // block with no exact record and silently lose exact undo.
    //
    // What it does NOT do is acquire the mutation lane or persist first. §9 rule 7 settles
    // that: this runs inside the synchronous region of the transform hook, and introducing
    // an `await` would open a mid-transform mutation window on every provider request's
    // critical path. Bind is pure and synchronous, so it takes §6.1 step (12)'s LOCAL-SWAP
    // branch; `candidateState` and persist-before-install remain the explicit path's alone.
    // RULING 2 — this whole region runs inside the message-transform hook, which has NO
    // top-level try/catch (`createChatMessageTransformHandler`). An escaping throw is
    // therefore not a failed operation but a failed PROVIDER REQUEST. OpenCode prevents that
    // request's dispatch and returns the session to idle; a future request may retry after the
    // exceptional state is repaired. Avoiding a repeated request failure remains worthwhile.
    //
    // Overflow already owns a correct answer to "the queue cannot be applied" — withhold
    // instead, which is its native, always transport-safe recovery and exactly what the
    // CB-4-unresolvable and persistence-unhealthy branches above do. Returning null routes
    // this failure into that same fallback with the queue retained whole, so a later
    // explicit execute can still bind it with exact records.
    //
    // `installStagedQueue` is no-throw by construction, so reaching the catch means nothing
    // was installed and "retained whole" is a fact rather than a hope.
    // CP-036 §4.2 — capacity-evidence inputs, captured BEFORE the apply. `setContextCount`
    // below rewrites `lastTokenCount` from the applied delta, so reading the threshold after
    // the install would measure the post-apply world and silently narrow qualification.
    const evidencePolicy = ensureEnrolledContextAwarenessPolicy(
        state,
        config.contextAwareness,
        (message, details) => logger.warn(message, details),
    )
    const evidenceCapture = capturePreApplyEvidence(
        state,
        evidencePolicy?.thresholds.managementPhase ?? 0,
        "overflow",
        evidencePolicy ? resolveCapacityThreshold(state, evidencePolicy) : undefined,
    )
    // Capture the pre-apply value before installation changes the representation.
    //
    // ⚠ CP-ctx-058 L6b — THE COUNTERPART L5a CONTAINED IS NOW DELETED, and the containment it
    // needed goes with it. L5a had moved `currentLegacyPathCount` inside the `try` because the
    // predicate no longer guarded any arithmetic this function performs — it only threw, and
    // outside the containment a defect in it could disable queue-first recovery and withholding on
    // the transport floor. That hazard is now structurally absent rather than contained: there is
    // no second base to look up, so nothing here can throw on the twin's behalf.
    const baseTokensBeforeApply = state.contextAwareness.lastTokenCount

    let applied: ApplyStagedQueueResult
    let projectionGuard: RemovalAdjustment | undefined
    let projectionAccountingForApplied: ScopedRemovalAccounting | undefined
    let withheldProjectionCredit = 0
    // CP-ctx-058 §5.3 step 4 — the hoisted `appliedRepresentation` that used to live here is
    // GONE, and its removal is the point. It was computed as `bound ? "V3-bound-real" :
    // "V2-staged-placeholder"`, which is a proxy that can no longer answer the question: an
    // unbound application now reports committed bytes when its valuation succeeds and the staged
    // plan when it does not, and only `installStagedQueue` knows which happened. The label now
    // travels on the result, so this path cannot report one arm while applying another.
    try {
        // CP-037 B-1F — same apply-time valuation as the explicit path, from the one shared
        // definition. Overflow is the path where inherited accounting does its damage: it
        // reports a post-apply count from `preAnchorDelta`, so crediting a message that was
        // withheld would under-report the request by bytes that are still there — the one error
        // direction the transport floor cannot absorb.
        const prepared = prepareStagedQueue(
            state,
            messages,
            logger,
            measureMessageTokensFor(state, compressionOmittedMessageIds),
        )
        // CP-ctx-058 §5.3 step 4 — the real-byte valuations this path supplies, built ONCE and
        // handed to both the binder and the installer. One object rather than two literals
        // because the bound and degraded arms must be denominated by the same functions: if they
        // were constructed separately, the only thing keeping a bound apply and a degraded apply
        // on the same currency would be that two call sites happened to agree.
        const realSummaryValuation: RealSummaryValuation = {
            // R-C6 — the counters HOISTED above the valuation, so the clone-bind and this bind are
            // denominated by one construction rather than by two that happen to agree.
            countSummaryTokens: bindInputs.countSummaryTokens,
            // ONE valuer for this application, for the same reason the object itself is built
            // once: the binder and the degraded arm must price the certified closure against the
            // same snapshot and the same counter pair, not merely reach equal numbers.
            //
            // ⚠ Built HERE rather than hoisted, and that is R-C6's one deliberate exception. This
            // valuer captures its state by reference and memoizes a compression snapshot on first
            // use, so a single instance shared with the clone-bind would value this bind against a
            // snapshot cached over the CLONE. Each bind builds its own over the state it values.
            valueCertifiedSiblings: createCertifiedSiblingValuer(state, messages),
        }
        const bound = bindPreparedQueue({
            state,
            messages,
            prepared,
            // R-C5 — resolved against LIVE here, exactly as it was before R-C6 hoisted the
            // construction. The mark lands where it always did: on a step that actually binds.
            currency: bindInputs.resolveCurrency(state),
            commitBoundary,
            countSummaryTokens: realSummaryValuation.countSummaryTokens,
            valueCertifiedSiblings: realSummaryValuation.valueCertifiedSiblings,
            path: "overflow-preflight",
            logger,
        })
        const commitPrepared = prepareDegradedCommitCandidate(state, prepared, bound)
        // CP-ctx-058 §5.3 step 4 — valued ONCE, then installed. This path installs only once (it
        // has no persisted projection to keep faithful), so the record changes no number here;
        // building it the same way the explicit path does is what keeps ONE contract for "what
        // this application did" rather than two that happen to agree.
        const guardedEffects = guardQueueApplication(
            state,
            commitPrepared,
            valueQueueApplication(commitPrepared, bound, realSummaryValuation, logger),
            messages,
            bound,
        )
        // P can share E's counter without sharing its HOLD anchor. Partition the same
        // typed effects against the projection walk, not the ordinary baseline's timestamp.
        const projectionAnchorIndex = resolveOverflowAnchorIndex(state, messages)
        const projectionAnchor = messages[projectionAnchorIndex]
        const projectionBasis = {
            id: projectionAnchor?.info.id ?? "",
            created: projectionAnchor?.info.time.created ?? -1,
            held: false,
        }
        const projectionAccounting =
            projectionEffect?.removalAccounting ??
            queueRemovalAccounting(commitPrepared, guardedEffects, bound, projectionBasis)
        projectionAccountingForApplied = projectionAccounting
        if (projectionAccounting) {
            projectionGuard = guardRemovalApplication(
                state.overflowBoundEffects?.transaction?.base ?? projection.components.baseTokens,
                projection.components.postReadingGrowth,
                projectionAccounting,
                projectionEffect?.beforePostTokens ??
                    estimatePostAnchorGrowth(
                        state,
                        messages,
                        {
                            active: true,
                            baselineCount: 0,
                            baselineUsagePct: 0,
                            anchorMessageId: projectionBasis.id,
                            anchorCreatedAt: projectionBasis.created,
                            overflowReasoningCarry: 0,
                        },
                        compressionOmittedMessageIds,
                        activeOrdinaryCounter(state),
                        true,
                    ),
            )
            if (projectionGuard.withheldCredit) {
                // Restore all credit withheld by this application. The base's normal
                // pre-anchor adjustment is still gated by the projection walk below;
                // an unanchored whole-view walk must not debit the same content twice.
                withheldProjectionCredit = Math.max(
                    0,
                    removalTotal(projectionAccounting.pre.removed) -
                        projectionAccounting.pre.added +
                        removalTotal(projectionAccounting.post.removed) -
                        projectionAccounting.post.added -
                        projectionGuard.preDelta -
                        projectionGuard.postDelta,
                )
            }
        }
        // Prepare the tail on the existing detached post-install projection. A required
        // counter failure still reaches the retain-and-withhold catch before live install.
        const projected = projectPostInstallState(
            state,
            commitPrepared,
            bound,
            Date.now(),
            evidenceCapture,
            config,
            messages,
            guardedEffects,
        )
        const effects = prepareApplicationBaseline(guardedEffects, projected, messages)
        applied = installStagedQueue(state, commitPrepared, bound, effects, logger)
    } catch (error) {
        // `prepareStagedQueue` settles its own throws before rethrowing; settling again is
        // free (every act is an assignment to a fixed value) and is what keeps every other
        // source — bind, the CJ-4 validator, currency resolution — from being a subset.
        settleFailedManagementAttempt(state, logger, { stage: "overflow-commit", error })
        logger.warn("Overflow queue auto-apply failed — withholding instead; queue retained", {
            opCount: state.stagedOps.length,
            error,
        })
        return null
    }
    logQueueExecuted(logger, applied)
    // CP-036 §6.4 — a reset apply on this path, which drives both the baseline supersession
    // below and the completion test. `opCount > 0` is what makes it an APPLY rather than an
    // attempt.
    const isResetApply = evidenceCapture.wasResetActive && applied.opCount > 0
    const baseTokens = baseTokensBeforeApply
    // Ordinary occupancy and the P transaction are distinct readers. The prepared E
    // adjustment includes its own growth; P alone uses the projection's pre-anchor delta.
    let postApplyTokens: number | null = null
    if (baseTokens !== null || applied.removalGuard) {
        const adjusted = applied.removalGuard
            ? applied.removalGuard.count
            : baseTokens! - applied.preAnchorDelta
        postApplyTokens = adjusted
        const displayCeiling = getDisplayCeiling(state)
        const adjustedPct =
            displayCeiling > 0 ? Math.round((adjusted / displayCeiling) * 100) : null
        if ((isResetApply || applied.removalGuard) && adjustedPct !== null && applied.opCount > 0) {
            // §5.1 item 4 / §6.4 — SUPERSEDE the held pre-reset baseline at the first reset
            // apply. DD-18 now preserves that baseline through reset ENTRY, and this path
            // never armed, so without this line the stale pre-reset `baselineCount` would keep
            // being reported after reset work landed — the exact stale-high count the
            // preservation rule exists to avoid, reintroduced by this CP's own change.
            // (`setContextCount` writes the count but does not touch the baseline, so the
            // discriminator would go on holding the old one.)
            //
            // Supersede, NEVER null: `armPostManagementBaseline` overwrites the baseline and
            // recaptures the LIVE `overflowReasoningCarry` into it, so the carry is carried
            // through untouched. Zeroing it — which every baseline-NULLING path correctly does
            // — would destroy the only provenance for R_prev, and this path is where that
            // does its damage: the body count and reasoning carry are separate summed
            // contributions to the overflow projection, so a lost carry UNDER-projects the
            // next request, the one error direction the transport floor cannot absorb.
            armPostManagementBaseline(state, messages, adjusted, adjustedPct, applied.removalGuard)
            // §6.3's second half — the held baseline's validation flag goes with it. A fresh
            // baseline is not a restored one, so a pending "validate the restored baseline"
            // check has nothing left to mean.
            state.postManagementBaselineNeedsValidation = false
        } else {
            setContextCount(state, {
                count: adjusted,
                usagePct: adjustedPct,
                provenance: "derived",
                // R1 — CARRY, and this is the one site where that is the honest answer.
                //
                // What must be unchanged for a carry is the PROVENANCE, not the magnitude: a basis
                // records what produced the lineage, and removing applied content from a value does
                // not change what counted it, its origin or its scope. This caller contributes no
                // new arithmetic — it subtracts a delta it just applied, in that value's own
                // currency.
                //
                // Contrast the HOLD recomputation, which RE-DERIVES `anchor + growth` with the
                // epoch's counter: that is a different producer and establishes instead. Tagging
                // this one `establish` would erase an overflow lineage the next transform's binder
                // depends on (R2); tagging the HOLD one `carry` is the mislabel R1 exists to close.
                basis: { kind: "carry" },
            })
        }
        // CP-ctx-058 L5b-ii — THE APPLIED QUEUE ADJUSTS THIS TRANSACTION'S OWN BASE.
        //
        // The second half of the E/P base separation. `getProjectionBase` no longer reads the
        // shared scalar, so without this line a queue applied here would be invisible to the
        // re-projection below — losing exactly the mid-step visibility the superseded rule in
        // `getProjectionBase` was written to protect. The separation keeps that property and
        // changes only WHOSE number carries it.
        //
        // Applied as a DELTA to the transaction's own base rather than assigned from `adjusted`,
        // and that is not a stylistic preference. `adjusted` is derived from the shared scalar as
        // it stood before the apply; assigning it would re-import the scalar's lineage through the
        // back door on precisely the path this landing is separating. Subtracting the delta leaves
        // the base in its own lineage and records only the in-scope adjustment — which is what
        // §5.3 step 5 means by "adjust only for effects inside the projection base's counted
        // scope". The two agree whenever the scalar and the base agree; they should, and where
        // they do not the transaction's own value is the correct one.
        //
        // ⚠ CP-ctx-058 §5.3 step 4 ACTIVATION — THE FIGURE SUBTRACTED HERE IS DENOMINATED IN THE
        // BASE'S OWN CURRENCY, WHICH IS NOT ALWAYS E.
        //
        // `applied.preAnchorDelta` is the E-denominated pre-anchor half. It was the only figure
        // available while `requiresPValuation` retained every P != E queue, so nothing could reach
        // this line unless P and E were the same arithmetic. Activation removes that guarantee: a
        // P != E queue now installs, and subtracting its E figure from a P-denominated base would
        // re-admit the mixed basis through the base after the gate had just shut the door on it.
        //
        // So the P figure is used whenever one was produced, and the E-valued `AppliedEffectsRecord`
        // continues, untouched, to credit / stats / baseline. TWO NUMBERS, TWO READERS: the E record
        // describes what the queue did in the ordinary epoch's arithmetic (which is what lifetime
        // credit and the post-management baseline are denominated in), while this one describes what
        // it did to THIS projection. Mutation `ci` swaps them.
        //
        // PRE-ANCHOR ONLY, and the partition is not cosmetic: the base covers the measured reading,
        // and the growth walk re-measures everything after that reading from the post-apply view.
        // The post-anchor half is therefore already the growth term's business, and charging it
        // here would double-count it. Mutation `cp` ignores the partition.
        //
        // CP-ctx-058 L5 AUDIT BLOCKER 1 - AND THE WARRANT ABOVE HOLDS ONLY WHILE THE WALK IS
        // ANCHORED AT ALL. This comment used to say "everything AFTER THE ANCHOR" without naming
        // the condition, and the sentence was false on a live path. `resolveOverflowAnchorIndex`
        // answers -1 on three branches - a full-projection requirement, a bound record's
        // `fullProjectionRequired`, and a bound reading whose message has left the array - and at
        // -1 `estimatePostReadingGrowthForOverflow` starts at index 0 with `includeAllParts` true
        // for every message. The walk then re-measures the WHOLE view, pre-anchor material
        // included, so nothing is left for the base to carry and subtracting anything here removes
        // the same saving twice. Measured before the repair: a queue that removed S moved the
        // projection by 2S (389 in P, 112 in E) - an UNDER-projection, the one error direction the
        // transport floor cannot absorb.
        //
        // ASKED OF THE WALK'S OWN RESOLVER, not of a second predicate restating it, so the two can
        // never drift apart again. `preAnchorMessageIdsOf` now derives the P figure's partition
        // from the same function, which is why the P branch below is already zero here; this gate
        // is what carries the E branch, where no P valuation runs and the only figure available is
        // partitioned by the ORDINARY rule (CP-ctx-058 section 5.3 step 5: the ordinary and
        // transport partitions need not coincide).
        //
        // L9-R1 - AND THE ANCHOR MESSAGE ITSELF IS NOW PART OF THE WARRANT RATHER THAN ITS
        // EXCEPTION. The remaining case L9-R measured was a target ON the anchor message: the
        // partition called the whole message pre-anchor while the walk charged every TOOL part on
        // it "regardless of the anchor rule", so a prune there moved BOTH terms - measured 429/429
        // (P) and 112/112 (P=E), a 2S drop, against 389/0 for a genuinely pre-anchor target on an
        // earlier message.
        //
        // WHICH SURFACE IS RIGHT DEPENDS ON THE STEP THAT DELIVERED THE PART, and the host settles
        // it. Every `step-start` and `step-finish` is appended to the SAME assistant message and
        // `assistantMessage.tokens` is overwritten at each step-finish
        // (`session/processor.ts:709-746`), so a message's reading is its FINAL step's usage. A tool
        // part carried in an EARLIER step of that message is inside the base - the partition was
        // right and the walk's charge was a standing conservative over-charge. A part at the
        // message's FINAL step was produced after the reading and is NOT inside the base, so
        // subtracting its saving here removed a saving the base never held: an UNDER-projection.
        //
        // ONE RULE NOW ANSWERS BOTH SURFACES: `anchorPartSide` (`state/utils.ts`), read by this
        // partition through `isPreAnchorOperation`, by the P partition through
        // `priceViewInProjectionCurrency`, and by the growth walk at `i === anchorIdx` including its
        // covered-part recount. It reads the same `step-start` delimiter `stepChronology` counts and
        // mints no second definition of "step". It answers `null` for a message carrying no step
        // boundary - not a production shape, but the ordinary shape of this project's fixtures -
        // and every consumer then keeps its pre-existing disposition, which scopes the repair to the
        // evidence that supports it.
        //
        // REACHABILITY, since it is what made this worth building: a final-step part has age 0 by
        // construction, so `isStepProtected` holds it and `syncToolCache` never admits it
        // (`tool-cache.ts:100-102`). Two routes lift the hold - a configured
        // `contextAwareness.stepProtection: 0`, and the reset bypass, which LATCHES because
        // admission is decided once. Both are pinned in
        // `tests/cp058-l9r-anchor-message-admission.test.ts`; the arithmetic they reach is pinned in
        // `tests/cp058-l9r1-anchor-part-side.test.ts`.
        const appliedTo = state.overflowBoundEffects?.transaction
        if (appliedTo && appliedTo.stale !== true && appliedTo.base !== null) {
            const growthAnchorIndex = resolveOverflowAnchorIndex(state, messages)
            const baseCurrencyPreAnchorDelta =
                growthAnchorIndex < 0
                    ? 0
                    : projectionEffect !== null
                      ? projectionEffect.preAnchorDelta
                      : projectionAccountingForApplied
                        ? removalTotal(projectionAccountingForApplied.pre.removed) -
                          projectionAccountingForApplied.pre.added
                        : applied.preAnchorDelta
            appliedTo.base = appliedTo.base - baseCurrencyPreAnchorDelta + withheldProjectionCredit
            if (projectionGuard?.degraded) {
                const previousDegradation = appliedTo.degradation
                recordDegradation(appliedTo, "removal")
                if (!previousDegradation && appliedTo.degradation) {
                    appliedTo.degradation.status = "removal-guard-hold"
                }
            }
        }
    }
    // CP-036 §4.2 — capacity evidence on the overflow path.
    //
    // DURABILITY IS PER-PATH, and this is the half that cannot persist-before-install. The
    // explicit path folds evidence into the candidate `runDurableMutation` persists first;
    // this path runs inside the synchronous region of the transform hook and must not `await`
    // (see the §9 rule-7 note above), so it takes §6.1's local-swap branch. Evidence is
    // therefore written live and marked dirty, exactly as the queue-applied event and the
    // corrected count immediately around it are. The residual — a crash between apply and
    // flush — is the one already accepted and bounded in this function, not a new exposure.
    if (qualifiesForCapacityEvidence(evidenceCapture, applied.opCount)) {
        state.capacityManagementOccurred = true
    }
    // CP-036 §6.1/§6.4 — completion SITE (a) on the overflow path. Same boundary and the same
    // rule as the explicit path: the reset completes only when this apply leaves capacity
    // BELOW the management threshold; otherwise it persists with full eligibility and overflow
    // recovery continues under the same elevation.
    //
    // `Date.now()` rather than a threaded value: this path has no persisted candidate to keep
    // a timestamp consistent with (§4.2 — it takes the local-swap branch), so the completion
    // instant IS the only instant.
    const completesReset = qualifiesForResetCompletion(
        evidenceCapture,
        applied.opCount,
        postApplyThresholdPct(state, postApplyTokens),
        postApplyTokens,
    )
    if (completesReset) {
        completeAppliedReset(state, Date.now())
    }
    // §6.4's ORDERING CONSTRAINT — the event is assigned AFTER completion, and the order is
    // the substance. `completeAppliedReset` ends in `exitManagementPhase`, which sets
    // `overflowQueueAppliedThisStep = undefined`; assigning the event first — the natural
    // reading of "the event gains one field" — would erase the marker with NO error and no
    // naive-fixture breakage.
    //
    // THE BLAST RADIUS IS LARGER THAN "the directive omits the reset" (sharpened by the §13.5
    // design audit). The same helper also clears `overflowEventThisStep` and
    // `lastOverflowProjection`, and the branch that rebuilds them
    // (`overflow-protection.ts:449-466`, the under-trigger case this completion produces) is
    // itself GATED ON `overflowQueueAppliedThisStep`. So the siblings recover *because* this
    // assignment happened, not independently of it. Under the wrong order they do not recover:
    // `overflowEventThisStep` never becomes true, `inject.ts`'s directive gate never fires, and
    // the ENTIRE overflow directive is suppressed — the agent is told nothing at all about a
    // transform that applied its queue and closed its reset.
    //
    // That coupling is also why `completedReset` is REQUIRED rather than optional on the event
    // type: the one field nothing downstream rebuilds is the field everything downstream
    // depends on.
    state.overflowQueueAppliedThisStep = {
        opCount: applied.opCount,
        totalDelta: applied.totalDelta,
        completedReset: completesReset,
        guardedRemoval: Boolean(
            applied.removalGuard?.withheldCredit || projectionGuard?.withheldCredit,
        ),
    }
    markPersistPending(state, "overflow-queue-apply")
    logger.info("Overflow queue-execution applied", {
        opCount: applied.opCount,
        totalDelta: applied.totalDelta,
        preAnchorDelta: applied.preAnchorDelta,
        completedReset: completesReset,
    })
    return applied
}

/**
 * Extract token usage from the last assistant message and update context awareness state.
 *
 * Dual-denominator system:
 *   - displayPct: count / display ceiling (limit.input || contextLimit; matches TUI, shown to model)
 *   - thresholdPct: count / usableCapacity (internal, for all threshold comparisons)
 *
 * Counts all tokens the model processes:
 *   count = input + cache.read + cache.write + output
 *
 * For Anthropic, input/cache.read/cache.write are disjoint partitions of total input
 * (per Anthropic docs: total_input = input_tokens + cache_read + cache_creation).
 * cache.write MUST be included — excluding it causes dramatic underreporting,
 * especially with ICM active (message modifications invalidate prefix caches,
 * shifting tokens from cache.read to cache.write).
 *
 * NOTE (CP-ICM-reasoning-token-overflow-accounting): `count` here is deliberately the
 * reasoning-EXCLUSIVE quantity D (= input + cache.read + cache.write + output). opencode's stored
 * `tokens.output` is ALREADY reasoning-exclusive — getUsage() stores safe(outputTokens −
 * reasoningTokens) and keeps `reasoning` separate (opencode PR #21047) — so D is what the TUI
 * display and the management thresholds are calibrated on, and it must stay that way. The step's
 * reasoning IS replayed into the next request, so it is captured separately in
 * state.contextAwareness.overflowReasoningCarry and added back ONLY inside the overflow projection
 * (overflow-protection.ts), the sole consumer that needs the true next-request size. (The earlier
 * eecf68a rationale — "outputTokens already includes reasoning, so adding it double-counts" — was
 * false: the stored value already has reasoning subtracted, so the prior `+ reasoning` was a
 * correct compensation that eecf68a wrongly removed.)
 */
/**
 * CP-ctx-058 §5.3 step 2 — the OUTGOING request's identity and limits, for the projection context.
 *
 * The outgoing request is a different question from the accepted reading, and the transaction
 * carries both precisely because they can disagree: §5.2 row 3 is the case where an A-derived
 * estimate is projected for an outgoing B request, and the contract there is to keep A's base and
 * A's profile while retaining **B's real limits**. Reading the limits off the reading, or the
 * profile off the outgoing model, would each collapse that row onto the wrong side.
 */
function outgoingRequestIdentity(state: SessionState) {
    return {
        providerId: state.modelLimitsFor?.providerId ?? null,
        modelId: state.modelLimitsFor?.modelId ?? null,
        apiModelId: state.modelLimitsFor?.apiModelId ?? null,
        inputLimit: state.modelInputLimit ?? null,
        contextLimit: state.modelContextLimit ?? null,
    }
}

/**
 * CP-ctx-058 L5a fixes B1 — **Q**, the profile justified for the OUTGOING request.
 *
 * Separate from `outgoingRequestIdentity` because they answer different questions and §5.2 needs
 * both: the identity is what the request IS (and supplies row 3's "keep the outgoing request's
 * real limits"), while this is the arithmetic that request's own model would use. `null` when the
 * outgoing route qualifies nothing — a real answer, not a missing one, and the builder falls back
 * to E rather than inventing a profile.
 *
 * `resolvePreferred`, not `resolveDescriptor`: the question is "what would this identity select",
 * which is route-first resolution. The ingress prepared it (`prepareOrdinaryDependencies` covers
 * `state.modelLimitsFor` first), so this does not reach for a synchronous fallback in steady
 * state — and `warnOnSynchronousFallbacks` below reports it if some ingress ever missed.
 */
function outgoingRequestProfile(state: SessionState): OverflowProjectionProfile | null {
    const lookup = state.modelLimitsFor
    if (!lookup || !state.ordinaryCounters) return null
    const counter = state.ordinaryCounters.resolvePreferred({
        providerId: lookup.providerId,
        modelId: lookup.modelId,
        apiModelId: lookup.apiModelId ?? null,
    })
    if (!counter) return null
    // ⚠ A LEGACY RESOLUTION IS "NO QUALIFIED PROFILE", NOT A PROFILE — the same rule the epoch side
    // applies, and omitting it here was a real regression that the unqualified-route confusable
    // negative caught. `resolvePreferred` ALWAYS returns a counter: for a route that qualifies
    // nothing it returns the declared legacy fallback. Treating that as Q bound P = legacy for
    // every unqualified route and silently replaced its declared incumbent (`bytelen` for an
    // unknown model, `claude2×factor` for an unqualified Claude one) with unscaled legacy
    // arithmetic — exactly the status quo §5.3's fallback selection protects until Phase B.
    if (counter.profileId === LEGACY_BODY_PROFILE_ID) return null
    return {
        profileId: counter.profileId,
        algorithmRevision: counter.algorithmRevision,
        assetId: counter.assetId,
    }
}

/**
 * §4.1's invariant, made observable at the two binding sites: no ingress should have left an
 * engine unprepared for the synchronous accounting region below.
 *
 * A WARNING, never a throw. The synchronous bounded fallback (CP EP-5) is a real, measured path
 * that produces CORRECT counts — it is only in the wrong place, so the honest response is to say
 * so and continue. Failing the transform over it would convert a latency note into an outage on
 * the transport-safety floor.
 */
function warnOnSynchronousFallbacks(state: SessionState, logger: Logger, surface: string): void {
    const fallbacks = state.ordinaryCounters?.synchronousFallbacks?.() ?? []
    if (fallbacks.length === 0) return
    logger.warn("Ordinary counter took a synchronous fallback inside the transform", {
        surface,
        fallbacks: fallbacks.map((record) => `${record.dependencyId}:${record.surface}`),
    })
}

export function updateContextUsage(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
    compressionOmittedMessageIds: ReadonlySet<string>,
    isNewTurn: boolean,
    binding?: {
        selected: import("./messages/sync").ProviderReadingSelection | null
        deferPhasePolicy?: boolean
        resumeUnestablished?: boolean
        positionGrowth?: boolean
        journalReconciliation?: import("./messages/sync").ReconciliationInput["journalReconciliation"]
    },
): boolean {
    observeAppliedCallFirstTransform(state, config)
    // C-4 — retire LAST step's counter identity before any guard can return.
    //
    // Cleared at entry rather than on each early-return path, and the difference is not
    // stylistic: there are THREE returns above the resolution below (disabled, no model
    // limits, unenrolled), so a per-path clear is three obligations a later fourth guard
    // would silently omit. Clearing once here makes the field's meaning structural — it holds
    // THIS step's identity or nothing — and a stale identity from a step whose accounting
    // never ran is exactly the value that would silently misdenominate the projection.
    state.overflowBoundEffects.counter = null
    // CP-ctx-058 L5a fixes — THE TRANSACTION OBEYS THE SAME RULE, and it was omitted.
    //
    // Clearing only `counter` left the previous step's transaction in place, so a transform that
    // returned on one of those three guards presented yesterday's P, base and scope to every
    // consumer as if bound today — the stale-identity defect the paragraph above describes,
    // reintroduced one field over.
    //
    // MARKED rather than deleted: `null` and "bound by a step that never ran" are different
    // facts, and a consumer that can tell them apart can report the second instead of silently
    // falling through to a fresh scan. `buildOverflowProjectionTransaction` leaves `stale` unset,
    // so a genuine binding below clears the mark by construction.
    if (state.overflowBoundEffects.transaction) {
        state.overflowBoundEffects.transaction.stale = true
    }
    // CP-ctx-058 R11 — AND THE REFUSAL FLAG, for the same reason and at the same point.
    //
    // `projectionRefused` records that THIS transform declined to prove a lineage. It is a decision
    // about one step, not a standing condition, and a decision that is never retired becomes one.
    // Cleared at entry beside the two above so all three obey one rule: this record holds THIS
    // step's answer or nothing.
    //
    // ⚠ HONEST SCOPE: on this binder the property is also achieved incidentally, because both
    // binding exits below REPLACE `overflowBoundEffects` wholesale and neither literal carries the
    // flag. The measured defect was on the overflow-only binder, which mutates in place. This line
    // is therefore a lifecycle STATEMENT rather than the fix — it is what keeps the property true
    // if that incidental rebuild ever stops, and it closes the window at `:1479`, where the fresh
    // transaction is attached to the still-previous record.
    state.overflowBoundEffects.projectionRefused = false

    // Currency observation is shared with overflow-only operation. It establishes no ordinary
    // phase decision by itself; the enabled path below hands the same selected reading to the
    // pure reconciliation.
    const ordinary = binding ? { selected: binding.selected,
        currency: binding.selected ? observeReadingCurrency(state, messages, binding.selected) : null } :
        observeOrdinaryCurrency(state, messages)
    // B3: carry the accounting decision's freeze to the late capacity-entry seam.
    const freezeOrdinaryDecisions = ordinary.currency?.requestMismatch === true

    // --- guards / preconditions (CP-038 §2.8 PA-1: these STAY here) --------
    // `ensureEnrolledContextAwarenessPolicy` has an ensure side-effect, so it cannot move
    // into the pure producer.
    if (!config.contextAwareness.enabled) {
        applyCurrencyMetadataOnly(state, config, logger, messages, ordinary)
        return freezeOrdinaryDecisions
    }

    if (state.modelContextLimit === undefined || state.modelContextLimit === 0) {
        return freezeOrdinaryDecisions // No model limits captured yet
    }

    const enrolledPolicy = ensureEnrolledContextAwarenessPolicy(
        state,
        config.contextAwareness,
        (message, details) => logger.warn(message, details),
    )
    if (!enrolledPolicy) return freezeOrdinaryDecisions

    // --- producer (PURE) ---------------------------------------------------
    // PA-1's journal half is bound in here rather than performed inside the accounting
    // producer: it needs the semantic request cutoff, which only that producer's reading
    // scan can supply, while `sync.ts` deliberately imports no journal machinery. Both
    // halves stay pure — this closure reads state and messages and writes nothing.
    //
    // The counter is resolved ONCE per step, HERE, and its identity is bound to this step's
    // effects so every later consumer reconstructs the same one rather than re-deriving it
    // (C-4). That makes the growth charge and the overflow projection it adjusts provably
    // denominated in the same units.
    //
    // Binding the identity is what earns the word "provably", and re-deriving is what lost it:
    // `resolveOverflowCounter` reads provider/model off the LAST REAL USER MESSAGE, and
    // `applyManagement` rebuilds the message array in place between this site and
    // `applyOverflowProtection`. Under a valid `protectedUserMessages:false` compress does not
    // exclude user messages, so the newest model-bearing one can be omitted in between — a
    // measured `o200k` → `claude2×1.35` swing inside a single transform, which added a charge
    // in one currency to a base in another. Determinism from (model, factor) never closed
    // that: the deterministic function's INPUT was changing. This is the same structural fact
    // that makes `reading` an identity rather than a re-scan, which is why both travel on the
    // same record.
    const overflowCounterIdentity = resolveOverflowCounterIdentity(
        config,
        messages,
        state.requestContext.servingModel,
    )
    // CP-ctx-058 §5.3 steps 1-2 — BIND THE LINEAGE, not just the identity.
    //
    // P comes from the OBSERVER'S OWN DECISION, which has already run at `:1076`: the transition
    // `observeReadingCurrency` produced carries the epoch it selected, and that epoch embeds the
    // body profile. Re-deriving P from the outgoing model here would be a second resolution of a
    // question the observer already answered — and would answer it differently on exactly the
    // supported case the observer exists to handle, a saved Opus reading under an outgoing GPT
    // request (§5.2 row 3: keep the A-derived base, P = E, do NOT relabel E as Q).
    //
    // `heldLegacy` is the one thing the descriptor cannot tell us. §5.2 row 4 retires the ×1.35
    // factor for a resumed pre-058 legacy HOLD, while §5.3's fallback selection KEEPS that factor
    // for an unqualified Claude route on a fresh selection — and both carry the legacy descriptor.
    // Two sources, because the HOLD is visible differently on the step that admits it and on the
    // steps that continue it: `preserveLegacyBaseline` is the observer's own admission, and a
    // still-active baseline under a derived count is a HOLD already in progress.
    const heldLegacy =
        ordinary.currency?.preserveLegacyBaseline === true ||
        (state.contextAwareness.postManagementBaseline?.active === true &&
            state.contextAwareness.lastTokenCountProvenance === "derived")
    // CP-ctx-058 L5a fixes B1 — §5.2 ROW 1 IS A DIFFERENT ROW, and the binder must say which one.
    //
    // L5a took the observed epoch unconditionally, so an admitted PROVIDER-MEASURED base bound E.
    // Row 1 requires **P = Q**: a provider total is not a local estimate, and the local terms
    // added to it belong to the model about to receive the request. Rows 2-3 keep P = E, because
    // there the base itself came out of E's arithmetic and relabelling it Q would claim a
    // reconstruction that never happened.
    //
    // "Measured" is read from the observer, not guessed: a reading was selected AND currency was
    // established AND no post-management baseline is holding an estimate over it. A HOLD is what
    // makes rows 2-4 derived, so its presence is exactly what disqualifies row 1.
    //
    // CP-ctx-058 L5a fixes 2 B5(b) — DECIDE FROM THIS READING, NOT THE PREVIOUS STEP'S FLAG.
    //
    // The former test asked whether a post-management baseline was active BEFORE the transition,
    // so a genuine strictly-post-anchor reading that RELEASES the hold still bound E: the step
    // published a `measured` count while the projection stayed denominated in the held estimate's
    // profile. §5.3 step 1 says the lineage comes from the observer's decision about THIS reading,
    // and "a baseline existed a moment ago" is a fact about the previous one.
    //
    // The release rule is `resolvePostManagementUsage`'s R1, evaluated here from the same two
    // inputs rather than paraphrased: a reading strictly after the anchor is adopted
    // unconditionally — higher or lower — so it is a measured base; a reading at or before the
    // anchor is stale, the hold continues, and the base stays derived. `isAtOrBeforeAnchor` is
    // imported rather than reimplemented, so its createdAt-primary tie-breaking cannot drift from
    // the producer that actually performs the release.
    const holdBaseline = state.contextAwareness.postManagementBaseline
    const releasesHold =
        holdBaseline?.active !== true ||
        !isAtOrBeforeAnchor(
            ordinary.selected?.info?.id ?? null,
            (ordinary.selected?.info as any)?.time?.created ?? null,
            holdBaseline.anchorMessageId,
            holdBaseline.anchorCreatedAt,
        )
    const measuredBase =
        Boolean(ordinary.selected) && ordinary.currency != null && releasesHold
    const projectionTransaction = buildOverflowProjectionTransaction({
        identity: overflowCounterIdentity,
        epoch: ordinary.currency?.epoch ?? state.ordinaryCounterEpoch,
        // R8 — E for the gate. On this binder it usually coincides with `epoch` above, but the two
        // are supplied separately so both binders resolve E by the same rule.
        ordinaryEpoch: state.ordinaryCounterEpoch,
        heldLegacy,
        measuredBase,
        outgoingProfile: outgoingRequestProfile(state),
        base: state.contextAwareness.lastTokenCount,
        outgoing: outgoingRequestIdentity(state),
    })
    state.overflowBoundEffects.transaction = projectionTransaction
    // §5.3 step 2's "resolve its executable counter from the process registry", and the invariant
    // §4.1 states for the whole synchronous accounting region: preparation happened at the
    // ingress, so nothing here may yield. A non-empty fallback list means a consumer reached an
    // engine no ingress prepared — reported, never thrown: a diagnostic must not fail the request
    // it describes.
    warnOnSynchronousFallbacks(state, logger, "ordinary-binding")
    const overflowCounter = resolveTransactionCounter(state, projectionTransaction)
    const bindConservativeOverflowEffects = () => {
        state.overflowBoundEffects = {
            fullProjectionRequired: true,
            growthCharge: 0,
            reading: null,
            counter: overflowCounterIdentity,
            // Carried on the conservative branch too, for the same reason `counter` is: a step
            // with no usable reading still produces charges and still projects, so it still has a
            // currency. Tying the transaction to the reading would re-open C-4's defect on
            // precisely the branch that full-projects.
            transaction: projectionTransaction,
        }
    }
    if (ordinary.selected && !ordinary.currency) {
        logger.warn("Ordinary counter epoch could not be established", {
            providerId: ordinary.selected.info.providerID,
            modelId: ordinary.selected.info.modelID,
        })
        bindConservativeOverflowEffects()
        return freezeOrdinaryDecisions
    }
    const fallbackIdentity: OrdinaryReadingIdentity = {
        providerId: state.modelLimitsFor?.providerId ?? "unknown-provider",
        modelId: state.modelLimitsFor?.modelId ?? "unknown-model",
        apiModelId: state.modelLimitsFor?.apiModelId ?? null,
    }
    const fallbackEpoch =
        state.ordinaryCounterEpoch ?? buildOrdinaryCounterEpoch(fallbackIdentity)
    if (!fallbackEpoch) {
        bindConservativeOverflowEffects()
        return freezeOrdinaryDecisions
    }
    const outcome = computeReconciliation({
        state,
        config,
        policy: enrolledPolicy,
        messages,
        compressionOmittedMessageIds,
        isNewTurn,
        deferPhasePolicy: binding?.deferPhasePolicy,
        resumeUnestablished: binding?.resumeUnestablished,
        positionGrowth: binding?.positionGrowth,
        selectedReading: ordinary.selected,
        ordinaryCurrency: ordinary.currency ?? {
            identity: fallbackIdentity,
            epoch: fallbackEpoch,
            relation: state.ordinaryCounterEpoch === null ? "unestablished" : "same",
            requestMismatch: false,
            preserveLegacyBaseline: false,
            // No usable reading is not loss of retained evidence; PA-3 creates no transition.
            binding: state.acceptedReadingBinding,
        },
        journalReconciliation: binding?.journalReconciliation ?? ((cutoff) =>
            computeJournalReconciliation({ state, messages, counter: overflowCounter, cutoff,
                appliedCallPlaceholders: config.tools?.settings?.appliedCallPlaceholders })),
    })

    // §9.3/§9.4 bound effects are carried on BOTH branches — the conservative-unknown
    // branch is precisely the one overflow must full-project from. Written before the
    // early return so the transient self-resets every accounting step.
    //
    // The reading IDENTITY travels with them (§9.3). Overflow runs after `applyManagement`
    // has rebuilt the message array in place, so it cannot re-derive this reading reliably
    // — it would be scanning a different array than the one this count was denominated
    // against. `null` on the conservative-unknown branch is the honest value: there was no
    // usable reading to bind, which is exactly why `fullProjectionRequired` is set.
    // The counter identity is carried on BOTH branches and is NOT conditioned on
    // `readingUsable`: a step with no usable reading still produces charges and still projects,
    // so it still has a currency. Tying the identity to the reading would have re-opened the
    // same defect on precisely the branch that full-projects (C-4).
    state.overflowBoundEffects = outcome.readingUsable
        ? {
              ...outcome.transition.overflow,
              reading: outcome.transition.providerReading?.identity ?? null,
              counter: overflowCounterIdentity,
              transaction: projectionTransaction,
          }
        : {
              ...outcome.overflow,
              reading: null,
              counter: overflowCounterIdentity,
              transaction: projectionTransaction,
          }
    // §5.3 step 1 — the transaction's reading is the SAME reading the count was denominated
    // against, taken from the transition rather than re-selected.
    projectionTransaction.reading = outcome.readingUsable
        ? (outcome.transition.providerReading?.identity ?? null)
        : null

    // CP-ctx-058 R2 — §5.2 ROW 5: NO USABLE READING, SO CONTINUE THE VALUE'S OWN LINEAGE.
    //
    // Applied at this seam and not at the builder because the builder runs above, before the
    // observer's decision exists — this is the same place the bound `reading` is settled for the
    // same reason. `!readingUsable` is the whole condition: the applier is reached only below the
    // early return underneath this block, so no HOLD recomputation can have run on this path.
    //
    // Without it the successor rebinds P from the ordinary epoch and projects a base it did not
    // produce: the audit measured an o200k O value of 56,732 continuing under Opus.
    const continuation = !outcome.readingUsable
        ? applyRetainedOverflowContinuation(projectionTransaction, state.contextCountBasis)
        : "not-applicable"
    if (continuation === "refused") {
        // R10 — AN UNPROVABLE O IS DECLINED, AND DECLINING MEANS NO TRANSACTION.
        //
        // Leaving the freshly built transaction in place is what made the previous refusal
        // ineffective: the binder simply continued on a guessed currency. With no transaction the
        // consumers take §5.2's null-base row, which is the honest answer for a value whose lineage
        // cannot be proved — a projection is not owed, and a wrong one is worse than none.
        state.overflowBoundEffects.transaction = undefined
        // R10 — and the FLAG, which is the load-bearing half. Clearing the transaction alone leaves
        // the state indistinguishable from a caller that never bound one, and that path reads the
        // shared scalar (R4's deliberately preserved unbound behaviour) — handing the unproved
        // number straight back. Refusal is a DECISION, and this is what records it as one.
        state.overflowBoundEffects.projectionRefused = true
    }
    if (continuation === "continued") {
        // P moved, so the executable counter is re-resolved: this call also refreshes
        // `projectionBasisId`, which the first-use notice gate and §5.4's degraded labels read.
        // Leaving the pre-continuation basis id there would disclose an arithmetic that did not
        // denominate this projection.
        resolveTransactionCounter(state, projectionTransaction)
    }

    // §9.4 F2-FIRST-PROJECTION is NOT retired here, deliberately.
    //
    // A clear at this site was the first shape and it was wrong twice over. It sat below the
    // `contextAwareness.enabled` guard, so the supported overflow-only configuration never
    // reached it; and it fired on the transform rather than on evidence, discarding the
    // correction while the stale reading was still current. Retirement now happens once per
    // transform at the shared seam in the handler, keyed on observing a DIFFERENT reading.

    if (!outcome.readingUsable) {
        // PA-3 conservative-unknown: no genuine reading, so no accounting or phase write.
        // Identical to the pre-extraction behaviour of falling out of the backward scan.
        return freezeOrdinaryDecisions
    }

    // --- applier (the ONLY writer of accounting-mutated fields) ------------
    // R41 Phase A: the zeroings this transition applies arrive as typed source events - the currency
    // relation that sets `resetsAccumulation` in the pure reconciliation, and its own checkpoint and
    // capacity diagnostics - never inferred from a counter or phase-flag difference.
    const epochRelation = outcome.transition.ordinary.epochRelation
    applyContextUsageTransition(state, outcome.transition, {
        resetsAccumulation: epochRelation === "transition" || epochRelation === "unestablished",
        checkpointFired: outcome.diagnostics.checkpointFired,
        capacityEntered: outcome.diagnostics.capacityEntered,
    })

    // CP-ctx-058 §5.3 step 1 — "finalize the base from the same transition before mutation."
    //
    // HERE, and not earlier: the transition has just been applied, so `lastTokenCount` is this
    // transaction's own base; and not later, because `applyManagement` rebuilds the message array
    // further down the transform and queue-first preflight can write a new count on top. This is
    // the last valid scalar §5.4's request-boundary rule retains when a later dependent valuation
    // fails — which is what makes the field load-bearing rather than a record of itself.
    projectionTransaction.base = state.contextAwareness.lastTokenCount
    projectionTransaction.countedScope = state.ordinaryCounterEpoch

    if (outcome.transition.ordinary.epochRelation !== "same") {
        recomposeStagedPlan(
            state,
            messages,
            resolveQueueCurrencyIdentity(state, config, messages),
        )
    }
    logOrdinaryEpochObservation(logger, {
        source: "ordinary-accounting",
        relation: outcome.transition.ordinary.epochRelation,
        requestMismatch: outcome.transition.ordinary.requestMismatch,
        identity: outcome.transition.ordinary.readingIdentity,
        counterEpoch: outcome.transition.ordinary.counterEpoch,
    })

    // --- observability (fed from the transition, never a rescan) -----------
    logContextUsage(state, logger, enrolledPolicy, outcome.transition, outcome.diagnostics)
    return outcome.transition.ordinary.requestMismatch
}

/** CP-ctx-067 B3 item 4: late entry, AFTER overflow and BEFORE every entry-step surface. */
export function enterCapacityPhaseOnFigure(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    freezeOrdinaryDecisions: boolean,
): void {
    if (
        !config.contextAwareness.enabled ||
        freezeOrdinaryDecisions ||
        state.contextAwareness.managementPhaseActive
    )
        return
    const policy = ensureEnrolledContextAwarenessPolicy(
        state,
        config.contextAwareness,
        (message, details) => logger.warn(message, details),
    )
    if (!policy) return
    const capacity = resolveCapacityThreshold(state, policy, (message, details) =>
        logger.warn(message, details),
    )
    const threshold =
        capacity.kind === "percent" ? capacity.percent : policy.thresholds.managementPhase
    const figure = getCapacityFigure(state)
    const storedCount = state.contextAwareness.lastTokenCount
    if (
        !figure ||
        storedCount === null ||
        capacityThresholdHolds(capacity, figure.count, state.contextAwareness.usableCapacity) !==
            true
    )
        return
    const thresholdPct = getCapacityThresholdPct(state)
    // An image-only crossing carries no late-entry authority. Overflow owns its own image rule.
    const imageMediaTokens = state.nextRequestEstimate?.imageMediaTokens ?? 0
    if (
        imageMediaTokens > 0 &&
        capacityThresholdHolds(
            capacity,
            figure.count - imageMediaTokens,
            state.contextAwareness.usableCapacity,
        ) !== true
    )
        return

    const wasActivated = state.contextAwareness.activated
    const hadCheckpoint = state.assessmentCheckpointActive
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.managementPhaseEntryThisStep = true
    state.phaseReason = "capacity-threshold"
    state.assessmentCheckpointActive = false
    state.assessmentStepCounter = 0
    state.assessmentCompletePending = false
    state.accumulationCounter = 0
    state.accumulationAnchor = storedCount
    state.accumulationNeedsDerive = false // CP-ctx-068 R2: a re-zeroing cancels a pending rebuild
    state.initManagementUsedThisEpoch = false
    recordAccumulationZeroing(state, "capacity-entry")
    markPersistPending(state, "capacity-entry")
    // Use accounting's event vocabulary/conditions so the field census sees this entry.
    if (hadCheckpoint) logger.info("Assessment closed — capacity threshold override")
    if (!wasActivated) logger.info("ICM activated — capacity threshold event")
    logger.info("Management cycle entered", {
        thresholdPct,
        cycleCount: state.contextAwareness.managementCycleCount,
        phaseReason: "capacity-threshold",
        source: "capacity-figure",
        figure: figure.count,
        storedCount,
        // Compatibility percentage; the exact boundary below governs reserve-form compact.
        managementPhaseThreshold: threshold,
        capacityThreshold: capacity,
    })
}

/**
 * CP-038 PA-1/PA-2 — the mechanical applier. Writes every slice of the transition
 * verbatim: no provider scan, no phase recomputation, no arithmetic.
 *
 * It is the ONLY writer of the accounting-mutated fields during an accounting step.
 * Two fields the CP's original enumeration listed are deliberately absent and MUST NOT
 * be added back (corrected 2026-08-23, PA-2 class-1 correction at `68b396e`):
 *
 *   - `capacityManagementOccurred` — reset-eligibility EVIDENCE, recorded at the apply
 *     boundary (CP-036 §4.2): inside the persisted candidate in `tools/execute.ts`, and live
 *     in `applyQueueOnOverflowPreflight` below. It was exit-lifecycle state written by
 *     `inject.ts` until CP-036 removed that assignment (R-3/R-4/R-15). The PROHIBITION is
 *     unchanged and still load-bearing: writing it here, on every accounting step, would
 *     clobber the evidence that gates `icm-cmd reset` eligibility.
 *   - `postManagementBaselineNeedsValidation` — armed at restore and consumed/cleared by the
 *     first-use validation in `post-management-baseline.ts`, as PA-3 specifies. CP-036 §6.3
 *     adds one more writer, in THIS file: the first reset apply in
 *     `applyQueueOnOverflowPreflight` releases the held pre-reset baseline's validation flag
 *     along with the baseline itself. So "never assigned in `hooks.ts`" — the premise this
 *     row originally rested on — is no longer true. The exclusion stands on the same ground
 *     as the row above it: the per-step accounting APPLIER must not own the flag, because
 *     consuming it on every accounting step would discard the one-shot resume check that
 *     `post-management-baseline.ts` owns.
 *
 * The phase state applied here is a CANDIDATE, not settled: `resolvePostOverflowDisposition`
 * (`inject.ts`) may afterwards recheck PATH A or resolve Grade × A/Q/R and hold the phase
 * open. That site is a second, later writer of the same fields by design.
 */
export function applyContextUsageTransition(
    state: SessionState,
    transition: ContextUsageTransition,
    zeroings?: PhaseZeroingEvents,
): void {
    const ordinary = transition.ordinary
    const previousEpoch = state.ordinaryCounterEpoch
    if (ordinary.epochRelation === "refinement" && previousEpoch !== null) {
        rekeyOrdinaryEpochState(state, previousEpoch, ordinary.counterEpoch)
    } else {
        state.ordinaryCounterEpoch = ordinary.counterEpoch
    }
    state.ordinaryReadingIdentity = ordinary.readingIdentity
    const bindingChanged = !sameAcceptedReadingBinding(
        state.acceptedReadingBinding,
        ordinary.acceptedReadingBinding,
    )
    state.acceptedReadingBinding = ordinary.acceptedReadingBinding
    if (ordinary.epochRelation !== "same" || bindingChanged) {
        markPersistPending(state, `ordinary-counter-epoch-${ordinary.epochRelation}`)
    }

    const ca = transition.resultingContextAwareness
    // CP-046: the count/usagePct/provenance triple arrives as ONE discriminated datum and
    // is handed straight to the sole setter — the applier never destructures the pair.
    setContextCount(state, ca.count)
    state.contextAwareness.overflowReasoningCarry = ca.overflowReasoningCarry
    state.contextAwareness.activated = ca.activated
    state.contextAwareness.criticalActive = ca.criticalActive
    state.contextAwareness.managementPhaseActive = ca.managementPhaseActive
    state.contextAwareness.advisoryShown = ca.advisoryShown
    state.contextAwareness.managementPhaseShown = ca.managementPhaseShown
    state.contextAwareness.criticalShown = ca.criticalShown
    state.contextAwareness.postManagementBaseline = ca.postManagementBaseline

    const acc = transition.resultingAccumulation
    state.accumulationCounter = acc.counter
    state.accumulationAnchor = acc.anchor
    state.accumulationNeedsDerive = acc.needsDerive
    state.accumulationAnchorNeedsReset = acc.anchorNeedsReset

    const phase = transition.resultingPhaseState
    state.assessmentCheckpointActive = phase.assessmentCheckpointActive
    state.checkpointEpoch = phase.checkpointEpoch
    state.initManagementUsedThisEpoch = phase.initManagementUsedThisEpoch
    state.assessmentStepCounter = phase.assessmentStepCounter
    state.assessmentCompletePending = phase.assessmentCompletePending
    state.phaseReason = phase.phaseReason
    state.stepsSinceManagement = phase.stepsSinceManagement
    state.turnBoundaryExit = phase.turnBoundaryExit
    state.turnBoundaryGeneration = phase.turnBoundaryGeneration
    state.turnBoundaryVoluntary = phase.turnBoundaryVoluntary
    state.executeCompletedPendingExit = phase.executeCompletedPendingExit
    state.cooldownPending = phase.cooldownPending
    state.lastExitTier = phase.lastExitTier
    state.cliManagementOccurredLastStep = phase.cliManagementOccurredLastStep

    // Durability is a real side effect of the transition, carried as ordered reasons so the
    // last-writer-wins `persistPendingReason` matches the pre-extraction emission order.
    for (const reason of transition.application.durableReasons) {
        markPersistPending(state, reason)
    }

    // R41 Phase A: the applier records the zeroing facts it was told of (process-only; see
    // `accumulation-zeroing.ts`), so it stays the only writer of an accounting step's state. A caller
    // that passes none records none.
    if (zeroings) recordPhaseZeroings(state, zeroings)
}

/**
 * Observability for one accounting step. Emits the same entries, with the same messages
 * and in the same order, as the pre-extraction inline logging — but reads only the
 * transition and its diagnostics, never a rescan of post-apply state (PA-1).
 */
function logContextUsage(
    state: SessionState,
    logger: Logger,
    enrolledPolicy: EnrolledContextAwarenessPolicy,
    transition: ContextUsageTransition,
    diag: ReconciliationDiagnostics,
): void {
    const ca = transition.resultingContextAwareness
    const phase = transition.resultingPhaseState
    const count = ca.count.count as number

    if (diag.baseline) {
        logger.debug("Post-management baseline", {
            held: diag.baseline.held,
            released: diag.baseline.released,
            reconciled: diag.baseline.reconciled,
            growth: diag.baseline.growth,
            count,
            displayPct: diag.displayPct,
            thresholdPct: diag.thresholdPct,
        })
    }

    if (diag.activationReason === "assessment-checkpoint") {
        logger.info("ICM activated — assessment checkpoint event")
    }
    if (diag.checkpointFired) {
        logger.info("Assessment checkpoint fired", {
            epoch: phase.checkpointEpoch,
            interval: diag.accumulationInterval,
        })
    }
    if (diag.assessmentClosed === "turn-boundary") {
        logger.info("Assessment closed — turn boundary")
    } else if (diag.assessmentClosed === "step-limit") {
        logger.info("Assessment closed — step limit", { steps: phase.assessmentStepCounter })
    } else if (diag.assessmentClosed === "capacity-override") {
        logger.info("Assessment closed — capacity threshold override")
    }
    if (diag.activationReason === "capacity-threshold") {
        logger.info("ICM activated — capacity threshold event")
    }
    if (diag.capacityEntered) {
        logger.info("Management cycle entered", {
            thresholdPct: diag.thresholdPct,
            cycleCount: state.contextAwareness.managementCycleCount,
            phaseReason: "capacity-threshold",
        })
    }

    if (diag.stickyBaselineAvertedPathAPin) {
        logger.debug("Sticky baseline averted a PATH-A stale pin", {
            rawThresholdPct: diag.rawThresholdPct,
            effectiveThresholdPct: diag.thresholdPct,
            managementPhaseThreshold: diag.managementPhaseThreshold,
        })
    }

    if (diag.exited) {
        const tierName =
            diag.exitTier === 0
                ? "execute-management completion"
                : diag.exitTier === 2
                  ? "turn-end closure"
                  : "within-turn sunset"
        logger.info(`Management cycle ended — ${tierName}`, {
            thresholdPct: diag.thresholdPct,
            exitTier: diag.exitTier,
            ...(diag.exitTier === 3 ? { stepsSinceManagement: phase.stepsSinceManagement } : {}),
        })
    }

    // Stale turnBoundaryExit while the management phase is inactive indicates a signal
    // leak — the guard at boundary detection should prevent this.
    if (!ca.managementPhaseActive && phase.turnBoundaryExit) {
        logger.warn("INVARIANT: stale turnBoundaryExit while management phase inactive", {
            turnBoundaryExit: phase.turnBoundaryExit,
            managementPhaseActive: ca.managementPhaseActive,
            managementCycleCount: state.contextAwareness.managementCycleCount,
        })
    }

    if (diag.advisoryRearmed) {
        logger.debug("Advisory re-armed — utilization dropped below threshold", {
            thresholdPct: diag.thresholdPct,
            threshold: enrolledPolicy.thresholds.advisory,
        })
    }
    if (diag.managementPhaseRearmed) {
        logger.debug("Management-phase re-armed — utilization dropped below threshold", {
            thresholdPct: diag.thresholdPct,
            threshold: diag.managementPhaseThreshold,
        })
    }
    if (diag.criticalRearmed) {
        logger.debug("Critical re-armed — utilization dropped below threshold", {
            thresholdPct: diag.thresholdPct,
            threshold: diag.criticalThreshold,
        })
    }

    const usage = transition.providerReading?.usage
    logger.debug("Context usage updated", {
        count,
        contextLimit: diag.contextLimit,
        displayPct: diag.displayPct,
        thresholdPct: diag.thresholdPct,
        usableCapacity: diag.usable,
        activated: ca.activated,
        criticalActive: ca.criticalActive,
        accumulationCounter: transition.resultingAccumulation.counter,
        configuredMode: enrolledPolicy.configuredMode,
        modeSource: enrolledPolicy.modeSource,
        resolvedMode: state.resolvedMode,
        effectiveAccumulationInterval: diag.accumulationInterval,
        managementPhaseThreshold: diag.managementPhaseThreshold,
        criticalThreshold: enrolledPolicy.thresholds.critical,
        tkInput: usage?.input ?? 0,
        tkCacheRead: usage?.cacheRead ?? 0,
        tkCacheWrite: usage?.cacheWrite ?? 0,
        tkOutput: usage?.output ?? 0,
        tkReasoning: usage?.reasoning ?? 0,
        // The reasoning-exclusive D above (count) plus the carry the overflow projection
        // adds back — logged together for verifiability. reasoningInclusiveTokens = O = D + R.
        overflowReasoningCarry: ca.overflowReasoningCarry,
        reasoningInclusiveTokens: count + ca.overflowReasoningCarry,
        ordinaryCounterEpoch: transition.ordinary.counterEpoch,
        ordinaryEpochRelation: transition.ordinary.epochRelation,
        ordinaryRequestMismatch: transition.ordinary.requestMismatch,
        ordinaryProviderId: transition.ordinary.readingIdentity.providerId,
        ordinaryModelId: transition.ordinary.readingIdentity.modelId,
        ordinaryApiModelId: transition.ordinary.readingIdentity.apiModelId,
        ordinaryBodyProfileId: parseOrdinaryCounterEpoch(transition.ordinary.counterEpoch)
            ?.bodyProfileId,
        // CP-ctx-058 L6b — `legacyPathCurrentSource`, `legacyPathCurrentCount` and
        // `legacyPathBaselineCount` are RETIRED here. They reported the twin's witness; §5.5 row 6
        // retires twin-only telemetry while preserving the ordinary/planned/bound-real
        // distinctions. `ordinaryBodyProfileId` above remains the truthful basis field.
    })
}

export function preflightOverflowAccounting(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
): void {
    observeAppliedCallFirstTransform(state, config)
    if (config.contextAwareness.enabled) return
    if (!config.contextAwareness.overflowProtection.enabled) return
    if (state.modelContextLimit === undefined || state.modelContextLimit === 0) return

    // C-4 on the OVERFLOW-ONLY path — bind this step's counter identity here, because this
    // function is `updateContextUsage`'s stand-in when context awareness is disabled and the
    // single-resolution discipline has to reach every supported configuration, not just the
    // enrolled one.
    //
    // The gap this closes: `updateContextUsage` clears the identity at entry and then returns
    // on its `enabled` guard, so an overflow-only step reached `applyManagement` with NO bound
    // identity. F-17's `suppressionCharge` then fell back to a fresh scan of the RAW array
    // while the final projection fell back to a fresh scan of the MANAGED one — and management
    // can remove the newest model-bearing user message between them. Measured: a charge of
    // 10,801 o200k against a projection denominated in claude2×1.35, where the same text is
    // 11,342. Same defect C-4 exists to forbid, on the branch the enabled-path fixture could
    // not see.
    //
    // Bound HERE, after the guards and BEFORE the reading scan, rather than beside
    // `setContextCount` below: the scan may find no tokenized assistant and return without
    // installing a reading, but `applyManagement` still runs and can still compute a charge.
    // Tying the identity to a found reading would leave exactly that step identity-less. The
    // rule is per-STEP, not per-reading.
    state.overflowBoundEffects.counter = resolveOverflowCounterIdentity(
        config,
        messages,
        state.requestContext.servingModel,
    )

    // CP-ctx-058 R11 — RETIRE THE PREVIOUS TRANSFORM'S REFUSAL. This is the measured defect.
    //
    // This binder mutates `overflowBoundEffects` IN PLACE rather than replacing it, so a refusal
    // set on step N survived every later step: the audit drove a valid new transaction on step N+1
    // — a genuine reading binding base 12,010, and an armed baseline binding 45,000 — and watched
    // `getProjectionBase` return null anyway, because the flag still said "refused". The transport
    // floor went blind on a session whose lineage was perfectly provable, and stayed blind.
    //
    // Cleared at the binding point, not at the continuation below, because a step that binds and
    // then finds nothing to continue has still made no refusal. Refusal is set exclusively by THIS
    // transform's own continuation outcome, which is what the "still refuses" control pins.
    state.overflowBoundEffects.projectionRefused = false

    // CP-ctx-058 §5.3 step 2 on the OVERFLOW-ONLY path, bound at the same point and for the same
    // reason as the identity above: before the scan, because a step that installs no reading still
    // reaches `applyManagement` and still projects.
    //
    // P IS Q HERE, and that is §5.2's first row rather than a shortcut. The base this path writes
    // below is a RAW PROVIDER MEASUREMENT for the outgoing model — `provenance: "measured"`, taken
    // fresh each step, with no ordinary HOLD path to retain an older estimate (the counterpart is
    // explicitly cleared at the `setContextCount` call). So the profile justified for the outgoing
    // request is the profile the base belongs to. The retained epoch is the fallback, not the
    // preference: it is the only lineage left when the outgoing identity qualifies nothing, and it
    // is what §5.2's fifth row means by "carry the projection origin/descriptor explicitly,
    // especially overflow-only" — the ordinary epoch alone is insufficient evidence here.
    const overflowOnlyLookup = state.modelLimitsFor
        ? {
              providerId: state.modelLimitsFor.providerId,
              modelId: state.modelLimitsFor.modelId,
              apiModelId: state.modelLimitsFor.apiModelId ?? null,
          }
        : null
    const outgoingCounter =
        overflowOnlyLookup && state.ordinaryCounters
            ? state.ordinaryCounters.resolvePreferred(overflowOnlyLookup)
            : null
    const overflowOnlyEpoch =
        (overflowOnlyLookup && outgoingCounter
            ? buildOrdinaryCounterEpoch(overflowOnlyLookup, outgoingCounter)
            : null) ?? state.ordinaryCounterEpoch
    const overflowOnlyTransaction = buildOverflowProjectionTransaction({
        identity: state.overflowBoundEffects.counter,
        // The SYNTHETIC epoch stays here, and legitimately: with no ordinary accounting on this
        // branch it is the only way this session obtains a P at all.
        epoch: overflowOnlyEpoch,
        // R8 — but E FOR THE GATE is the retained ordinary epoch, never the synthetic one. Supplying
        // `overflowOnlyEpoch` for both compared P against itself, so this binder reported
        // `requiresPValuation: false` on the identical case the ordinary binder reported `true` —
        // admitting an E-valued queue against a projection in another arithmetic, on the one path
        // with no ordinary accounting to catch it afterwards.
        ordinaryEpoch: state.ordinaryCounterEpoch,
        // No ordinary HOLD path exists on this branch, so §5.2 row 4's held-legacy case cannot
        // arise here — asserted by construction rather than inferred from an absent baseline.
        heldLegacy: false,
        base: state.contextAwareness.lastTokenCount,
        outgoing: outgoingRequestIdentity(state),
    })
    state.overflowBoundEffects.transaction = overflowOnlyTransaction
    warnOnSynchronousFallbacks(state, logger, "overflow-only-binding")

    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (msg.info.role !== "assistant") continue

        const assistantInfo = msg.info as any
        // Widened predicate (§2.6/§2.7): output > 0 OR reasoning > 0 — the reasoning-only step is a
        // valid omitted-reasoning source in overflow-only mode too.
        if (!hasTokenizedAssistantUsage(assistantInfo.tokens)) continue

        const inputTokens = assistantInfo.tokens?.input ?? 0
        const cacheRead = assistantInfo.tokens?.cache?.read ?? 0
        const cacheWrite = assistantInfo.tokens?.cache?.write ?? 0
        const outputTokens = assistantInfo.tokens?.output ?? 0
        const reasoning = assistantInfo.tokens?.reasoning ?? 0
        // Reasoning-EXCLUSIVE base D (§2.1). This overflow-only preflight has no sticky baseline
        // (§2.7), so the carry is simply this reading's own reasoning (clean path); a one-site fix
        // would silently leave overflow-only mode under-projecting reasoning.
        const count = inputTokens + cacheRead + cacheWrite + outputTokens
        const displayCeiling = getDisplayCeiling(state)

        setContextCount(state, {
            count,
            usagePct: displayCeiling > 0 ? Math.round((count / displayCeiling) * 100) : null,
            provenance: "measured",
            // R1 — a raw provider measurement for the outgoing model. It establishes, which is also
            // the boundary that ENDS a carried overflow lineage: this is the "genuine reading" half
            // of §5.3 step 6's terminator, and it must not wear a previous projection's label.
            basis: { kind: "establish" },
        })
        // CP-ctx-058 §5.3 step 1 — the raw-reading rewrite UPDATES the transaction's base; it does
        // not discard the bound basis. The distinction matters because this write is the only
        // place an overflow-only step learns its number: binding before the scan and then leaving
        // `base` at the pre-scan value would make the retained scalar describe the previous step,
        // and §5.4's request-boundary rule retains it as *valid lineage* for a failed successor.
        // P, origin and scope are untouched — the currency was settled before the scan.
        overflowOnlyTransaction.base = state.contextAwareness.lastTokenCount
        state.contextAwareness.overflowReasoningCarry = reasoning
        if (state.contextAwareness.usableCapacity == null) {
            state.contextAwareness.usableCapacity =
                state.modelInputLimit && state.modelInputLimit > 0
                    ? Math.min(state.modelContextLimit, state.modelInputLimit)
                    : state.modelContextLimit
        }
        logger.debug("Overflow preflight accounting updated with context awareness disabled", {
            count,
            usagePct: state.contextAwareness.lastUsagePct,
            usableCapacity: state.contextAwareness.usableCapacity,
            overflowReasoningCarry: reasoning,
            reasoningInclusiveTokens: count + reasoning,
        })
        return
    }

    // CP-ctx-058 R2 — the overflow-only arm of §5.2 row 5, reached by FALLING OUT of the scan.
    //
    // The loop above returns as soon as it finds a tokenized assistant; arriving here means it
    // found none, which on this path is exactly "no usable reading" — there is no ordinary
    // transition to consult, and row 5 names this branch specifically ("especially overflow-only").
    // Without it an overflow-only successor rebinds P from the epoch and re-prices growth already
    // inside the O value, with no ordinary accounting anywhere to correct it.
    const overflowOnlyContinuation = applyRetainedOverflowContinuation(
        overflowOnlyTransaction,
        state.contextCountBasis,
    )
    if (overflowOnlyContinuation === "continued") {
        resolveTransactionCounter(state, overflowOnlyTransaction)
    } else if (overflowOnlyContinuation === "refused") {
        // R10 — same refusal on this branch, and it matters more here: with no ordinary accounting
        // there is nothing downstream to notice that the projection continued on a guessed currency.
        state.overflowBoundEffects.transaction = undefined
        // R10 — and the FLAG, which is the load-bearing half. Clearing the transaction alone leaves
        // the state indistinguishable from a caller that never bound one, and that path reads the
        // shared scalar (R4's deliberately preserved unbound behaviour) — handing the unproved
        // number straight back. Refusal is a DECISION, and this is what records it as one.
        state.overflowBoundEffects.projectionRefused = true
    }
}

const INTERNAL_AGENT_SIGNATURES = [
    "You are a title generator",
    "You are a helpful AI assistant tasked with summarizing conversations",
    "Summarize what was done in this conversation",
]

// Match OpenCode core's SessionPrompt.OUTPUT_TOKEN_MAX (session/prompt.ts, session/llm.ts)
// This is the cap on output token reservation used by isOverflow() to compute usable input capacity.
const OUTPUT_TOKEN_MAX = 32_000

// Match OpenCode core's SessionCompaction.COMPACTION_BUFFER (session/compaction.ts:30) — the
// default token reserve isOverflow() subtracts below the input ceiling before auto-compaction.
const COMPACTION_BUFFER = 20_000

/**
 * Compute usableCapacity matching OpenCode core's isOverflow() logic.
 *
 * From opencode/src/session/compaction.ts (isOverflow):
 *   const output   = Math.min(model.limit.output, OUTPUT_TOKEN_MAX) || OUTPUT_TOKEN_MAX
 *   const reserved = config.compaction?.reserved ?? Math.min(COMPACTION_BUFFER, maxOutputTokens)
 *   const usable   = model.limit.input ? model.limit.input - reserved : context - output
 * (maxOutputTokens === this function's `output`.)
 *
 * This ensures ICM's threshold percentages are computed against the same denominator
 * OpenCode uses to auto-compact, so ICM curates BEFORE compaction (compaction ON) and
 * leaves adequate margin before the hard context_length error (compaction OFF).
 *
 * Reserve (CP-ICM-displaypct-input-ceiling DD-2 + refinement): the input branch subtracts
 * OpenCode's ACTUAL configured reserve when captured. `configuredReserve` is the value the
 * `config` plugin hook captured from OpenCode's resolved `config.compaction.reserved`
 * (index.ts → PluginConfig.compactionReserved). It is passed here via `??` exactly like isOverflow:
 * a captured 0 means zero reserve (kept); undefined (unset, or hook not yet run) falls back to
 * `min(COMPACTION_BUFFER, output)` — today's exact-for-default value, which also neutralizes any
 * hook-ordering risk (never worse than the default). The non-input branch (Anthropic/Google) is
 * unchanged — already an exact match for isOverflow, so `configuredReserve` is ignored there.
 */
export function computeUsableCapacity(
    model: {
        limit: { context: number; output: number; input?: number }
    },
    configuredReserve?: number,
): number {
    const context = model.limit.context
    const output = Math.min(model.limit.output, OUTPUT_TOKEN_MAX) || OUTPUT_TOKEN_MAX
    if (model.limit.input) {
        // Input-limited (codex/GPT-5.x): mirror isOverflow's input branch (input - reserved).
        // ?? (not ||): a configured 0 is a real value (zero reserve), matching isOverflow.
        const reserved = configuredReserve ?? Math.min(COMPACTION_BUFFER, output)
        return model.limit.input - reserved
    }
    // Non-input branch unchanged: context - maxOutputTokens.
    return context - output
}

export const MODEL_LIMIT_CATALOG_TIMEOUT_MS = 2_000

type CatalogBody = ConfigProvidersResponses[200]
type CatalogModelLimit = Model["limit"]
type CatalogLimitIdentity = {
    providerId: Provider["id"]
    modelId: Model["id"]
}
type CatalogClient = Partial<Pick<PluginInput["client"], "config">>

interface CatalogLimitObservation {
    identity: CatalogLimitIdentity
    apiModelId: string | null
    limit: CatalogModelLimit
}

type SystemObservedModel = Pick<Model, "id" | "providerID" | "limit"> & {
    /** Legacy host compatibility: some OpenCode hook payloads expose modelID beside id. */
    modelID?: string
    api?: { id?: string }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(record, key)
}

function isCatalogDefault(value: unknown): value is CatalogBody["default"] {
    return isRecord(value) && Object.values(value).every((entry) => typeof entry === "string")
}

/**
 * Narrow the legacy client's runtime body against the installed SDK v2 catalog contract, then
 * copy only the exact selected model identity and three numeric limits. The broader provider
 * record can contain credentials/options and never escapes this boundary.
 */
function narrowCatalogLimit(
    value: unknown,
    identity: ModelLimitIdentity,
): CatalogLimitObservation | null {
    if (!isRecord(value) || !Array.isArray(value.providers) || !isCatalogDefault(value.default)) {
        return null
    }

    const provider = value.providers.find(
        (candidate): candidate is Record<string, unknown> =>
            isRecord(candidate) && candidate.id === identity.providerId,
    )
    if (!provider || !isRecord(provider.models) || !hasOwn(provider.models, identity.modelId)) {
        return null
    }

    const selected = provider.models[identity.modelId]
    if (
        !isRecord(selected) ||
        selected.id !== identity.modelId ||
        selected.providerID !== identity.providerId ||
        !isRecord(selected.limit)
    ) {
        return null
    }

    const context = selected.limit.context
    const output = selected.limit.output
    const input = selected.limit.input
    if (
        typeof context !== "number" ||
        !Number.isFinite(context) ||
        context <= 0 ||
        typeof output !== "number" ||
        !Number.isFinite(output) ||
        output < 0 ||
        (input !== undefined && (typeof input !== "number" || !Number.isFinite(input) || input < 0))
    ) {
        return null
    }

    const limit: CatalogModelLimit = {
        context,
        output,
        ...(input === undefined ? {} : { input }),
    }
    return {
        identity: { ...identity },
        apiModelId:
            isRecord(selected.api) &&
            typeof selected.api.id === "string" &&
            selected.api.id.length > 0
                ? selected.api.id
                : null,
        limit,
    }
}

function hasCurrentModelLimits(state: SessionState, identity: ModelLimitIdentity): boolean {
    return (
        state.modelLimitsFor?.providerId === identity.providerId &&
        state.modelLimitsFor.modelId === identity.modelId &&
        typeof state.modelContextLimit === "number" &&
        Number.isFinite(state.modelContextLimit) &&
        state.modelContextLimit > 0 &&
        typeof state.contextAwareness.usableCapacity === "number" &&
        Number.isFinite(state.contextAwareness.usableCapacity) &&
        state.contextAwareness.usableCapacity > 0
    )
}

type CatalogFetchResult =
    { kind: "response"; response: unknown } | { kind: "error" } | { kind: "timeout" }

/**
 * Supply the missing current-request model limits before the existing accounting gate. This is a
 * prerequisite resolver only: it neither scans messages for usage nor duplicates accounting.
 */
export async function hydrateCurrentModelLimits(
    client: CatalogClient,
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
    timeoutMs = MODEL_LIMIT_CATALOG_TIMEOUT_MS,
): Promise<"current" | "hydrated" | "fallback"> {
    const params = getCurrentParams(state, messages, logger)
    if (!params.providerId || !params.modelId) return "fallback"
    const identity: ModelLimitIdentity = {
        providerId: params.providerId,
        modelId: params.modelId,
    }
    if (hasCurrentModelLimits(state, identity)) {
        // A null API identity keeps valid limits live without recurring pre-request catalog cost.
        // Exact settlement arrives from a later system-hook observation, tuple change, or cold
        // hydration; model-tuple changes bypass this branch and fetch immediately.
        return "current"
    }

    const fallback = (reason: string): "fallback" => {
        if (state.requestContext.servingModel) {
            logger.warn(
                "Serving-model limits unavailable; message transform retains the prior limit cache",
                {
                    reason,
                    servingModel: state.requestContext.servingModel,
                    limitsFor: state.modelLimitsFor ?? null,
                    contextLimit: state.modelContextLimit,
                    inputLimit: state.modelInputLimit,
                    usableCapacity: state.contextAwareness.usableCapacity,
                },
            )
        }
        return "fallback"
    }

    if (!client.config || typeof client.config.providers !== "function") {
        logger.debug("Model-limit catalog hydration unavailable", {
            providerId: identity.providerId,
            modelId: identity.modelId,
            reason: "method-absent",
        })
        return fallback("method-absent")
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    const request = Promise.resolve()
        .then(() => client.config!.providers())
        .then(
            (response): CatalogFetchResult => ({ kind: "response", response }),
            (): CatalogFetchResult => ({ kind: "error" }),
        )
    const timeout = new Promise<CatalogFetchResult>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "timeout" }), Math.max(0, timeoutMs))
    })
    const result = await Promise.race([request, timeout])
    if (timer !== undefined) clearTimeout(timer)

    if (result.kind === "timeout") {
        logger.warn("Model-limit catalog hydration timed out", {
            providerId: identity.providerId,
            modelId: identity.modelId,
            timeoutMs,
        })
        return fallback("timeout")
    }
    if (result.kind === "error") {
        logger.warn("Model-limit catalog hydration failed", {
            providerId: identity.providerId,
            modelId: identity.modelId,
            reason: "request-error",
        })
        return fallback("request-error")
    }
    if (!isRecord(result.response) || !("data" in result.response)) {
        logger.debug("Model-limit catalog hydration returned no data", {
            providerId: identity.providerId,
            modelId: identity.modelId,
        })
        return fallback("no-data")
    }

    const observation = narrowCatalogLimit(result.response.data, identity)
    if (!observation) {
        logger.debug("Model-limit catalog hydration rejected response", {
            providerId: identity.providerId,
            modelId: identity.modelId,
            reason: "tuple-or-limit-invalid",
        })
        return fallback("tuple-or-limit-invalid")
    }
    const usableCapacity = computeUsableCapacity(
        { limit: observation.limit },
        config.compactionReserved,
    )
    if (!Number.isFinite(usableCapacity) || usableCapacity <= 0) {
        logger.debug("Model-limit catalog hydration rejected capacity", {
            providerId: identity.providerId,
            modelId: identity.modelId,
            reason: "capacity-non-positive",
        })
        return fallback("capacity-non-positive")
    }

    const enrolledPolicy = ensureEnrolledContextAwarenessPolicy(
        state,
        config.contextAwareness,
        (message, details) => logger.warn(message, details),
    )
    if (!enrolledPolicy) return fallback("not-enrolled")
    // No await occurs between validation and this synchronous commit. Explicit undefined clears a
    // stale input ceiling when switching to a model without a dedicated input limit.
    state.modelContextLimit = observation.limit.context
    state.modelInputLimit = observation.limit.input
    state.contextAwareness.usableCapacity = usableCapacity
    state.modelLimitsFor = {
        ...observation.identity,
        apiModelId: observation.apiModelId,
    }
    const resolvedMode = resolveRequestMode(
        state,
        config,
        { providerID: identity.providerId, modelID: identity.modelId },
        (message, details) => logger.warn(message, details),
    )
    logger.debug("Hydrated current-request model limits", {
        providerId: identity.providerId,
        modelId: identity.modelId,
        apiModelId: observation.apiModelId,
        source: "provider-catalog",
        contextLimit: observation.limit.context,
        inputLimit: observation.limit.input,
        outputLimit: observation.limit.output,
        usableCapacity,
        resolvedMode,
    })
    return "hydrated"
}

function observeOrdinaryCurrency(
    state: SessionState,
    messages: WithParts[],
): {
    selected: ReturnType<typeof selectProviderReading>
    currency: ReturnType<typeof observeReadingCurrency>
} {
    const selected = selectProviderReading(messages)
    if (!selected) return { selected, currency: null }
    return { selected, currency: observeReadingCurrency(state, messages, selected) }
}

function applyCurrencyMetadataOnly(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
    observation: ReturnType<typeof observeOrdinaryCurrency>,
): void {
    const currency = observation.currency
    if (!currency) return
    const previousEpoch = state.ordinaryCounterEpoch
    if (currency.relation === "refinement" && previousEpoch !== null) {
        rekeyOrdinaryEpochState(state, previousEpoch, currency.epoch)
    } else {
        state.ordinaryCounterEpoch = currency.epoch
    }
    state.ordinaryReadingIdentity = currency.identity
    const bindingChanged = !sameAcceptedReadingBinding(
        state.acceptedReadingBinding,
        currency.binding,
    )
    state.acceptedReadingBinding = currency.binding
    // Currency observation remains live when ordinary awareness is disabled because the
    // overflow-preflight queue still needs a truthful epoch. A non-equivalent accepted reading
    // cannot, however, leave durable A-denominated local state underneath a B epoch. Retire that
    // state without running thresholds, accumulation deltas, checkpoints, or phase transitions;
    // the next enabled clean reading will establish a fresh accumulation anchor normally.
    if (
        currency.relation === "transition" ||
        (currency.relation === "unestablished" && !currency.preserveLegacyBaseline)
    ) {
        state.contextAwareness.postManagementBaseline = null
        state.contextAwareness.overflowReasoningCarry =
            observation.selected?.info.tokens?.reasoning ?? 0
        state.postManagementBaselineNeedsValidation = false
    }
    if (currency.relation === "transition" || currency.relation === "unestablished") {
        // A preserved legacy sticky baseline proves no accumulation anchor, even with awareness off.
        state.accumulationCounter = 0
        state.accumulationAnchor = undefined
        state.accumulationNeedsDerive = false
        state.accumulationAnchorNeedsReset = true
        recordAccumulationZeroing(state, "currency-transition")
    }
    if (currency.relation !== "same" || bindingChanged) {
        markPersistPending(state, `ordinary-counter-epoch-${currency.relation}`)
    }
    if (currency.relation !== "same") {
        recomposeStagedPlan(
            state,
            messages,
            resolveQueueCurrencyIdentity(state, config, messages),
        )
    }
    logOrdinaryEpochObservation(logger, {
        source: "overflow-only",
        relation: currency.relation,
        requestMismatch: currency.requestMismatch,
        identity: currency.identity,
        counterEpoch: currency.epoch,
    })
}

/** Pure rendering shared by the v1 system hook and v2's context hook. The latter
 * must not run v1's sidecar restore or model-limit hydration just to render text. */
export function renderIcmSystemPrompt(
    state: SessionState,
    config: PluginConfig,
): string | undefined {
    const promptCapabilities = resolveManagementCapabilities(state, config)
    const resolvedMode = state.resolvedMode
    const flags = {
        prune: promptCapabilities.prune,
        distill: promptCapabilities.distill,
        compress: promptCapabilities.compress,
        appliedCallPlaceholders:
            config.tools?.settings?.appliedCallPlaceholders !== false &&
            (promptCapabilities.compress || promptCapabilities.distill),
        contextAwareness: config.contextAwareness.enabled,
        modeOptimize: resolvedMode === "optimize",
        modeCyclic: resolvedMode === "cyclic" || resolvedMode === "auto",
        modeCompact: resolvedMode === "compact",
        noticeHistory: effectiveDelivery(state.requestContext) === "refuse",
        storedNotices:
            effectiveDelivery(state.requestContext) === "refuse" || state.historyHoldsNotice,
        // CP-037 C-6.1: configuration enters at this ONE flag supply site;
        // module-level tool descriptions cannot supply that conditional.
        protectedUserMessages: config.protectedUserMessages,
        promotionEnabled: config.contextAwareness.promotion.enabled,
        taskCompressAnchored: semanticToolInList(config.tools.compress.protectedTools, "task"),
        // CP-ctx-067 Part A: ask each relation's home, not just the raw keys.
        taskProtected:
            semanticToolInList(config.tools.settings.protectedTools, "task") ||
            semanticToolInList(config.tools.compress.protectedTools, "task") ||
            distilledOutputsProtected(config),
        managedProtected: compressedBlocksProtected(config) || distilledOutputsProtected(config),
        blocksProtected: compressedBlocksProtected(config),
        // Same predicate as the column: the legend must neither invent nor
        // omit an authority column relative to the management surface.
        bodyProtection: bodyProtectedColumnApplies({
            enabled: { prune: promptCapabilities.prune, distill: promptCapabilities.distill },
            protectedTools: config.tools.settings.protectedTools,
            protectedDistilledOutputs: config.protectedDistilledOutputs,
            protectedCompressedBlocks: config.protectedCompressedBlocks,
        }),
    }
    // anyStageTool is intentional, not execute: denying execute alone must not
    // suppress the entire management prompt (CP-036's unchanged distinction).
    if (!promptCapabilities.anyStageTool) return undefined
    return renderSystemPrompt({ ...flags, executeManagement: true })
}

export function createSystemPromptHandler(
    sessions: Map<string, SessionState>,
    logger: Logger,
    config: PluginConfig,
    client: Pick<OpencodeClient, "session">,
    ordinaryCounters?: import("./accounting/ordinary-body-counter").OrdinaryCounterRegistry,
) {
    return async (
        input: {
            sessionID?: string
            model: SystemObservedModel
        },
        output: { system: string[] },
    ) => {
        // H2 fix: check internal-agent signatures BEFORE caching model limits.
        // Title generator and summarizer use small models — caching their limits
        // would overwrite the real session's modelContextLimit/usableCapacity.
        const systemText = output.system.join("\n")
        if (INTERNAL_AGENT_SIGNATURES.some((sig) => systemText.includes(sig))) {
            logger.info("Skipping ICM system prompt injection for internal agent")
            return
        }

        // Guard against missing sessionID (internal agents like title gen may not provide it)
        if (!input.sessionID) {
            return
        }

        // Session-scoped logger (DD-1/R1): everything past this point logs to this
        // session's per-session daily file.
        const slog = logger.forSession(input.sessionID)

        // Map-based gating: look up session state
        let state = sessions.get(input.sessionID)

        // Compaction-restart recovery: if no managed Map state reaches this accepted system hook,
        // restore from persistence. Current OpenCode compaction does invoke messages.transform first,
        // but that handler returns when the Map entry is absent; this system hook remains the
        // second-chance recovery path rather than the only hook that fires.
        if (!state) {
            const recovered = createSessionState(ordinaryCounters)
            recovered.sessionId = input.sessionID
            const raw = await readHostMessages(client, input.sessionID)
            const persisted = await restoreFromPersistence(recovered, input.sessionID, slog, raw)
            if (persisted) {
                if (!recovered.agentName) {
                    slog.warn(
                        "Cold recovery agent identity unavailable; session remains outside managed recovery",
                        {
                            sessionID: input.sessionID,
                            observedModelId: input.model?.modelID ?? input.model?.id,
                        },
                    )
                    return
                }
                // The policy is process-local, so cold recovery seeds the first observed model
                // only when absent and derives once from the persisted enrollment identity.
                recovered.modelId ??= input.model?.modelID ?? input.model?.id
                // Preserve the subagent hard-off gate; primary and non-disabled sessions recover.
                const disabledAgents = normalizeDisabledAgentNames(
                    config.contextAwareness.disabledAgents,
                )
                const isExempt =
                    recovered.isSubAgent &&
                    recovered.agentName != null &&
                    disabledAgents.includes(recovered.agentName)
                if (!isExempt) {
                    // CP-ctx-068 R3 — the messages transform has already returned for want of a
                    // map entry, so this restored state would otherwise stay unprocessed until the
                    // next request while an IPC command (`init-management`) can write to it.
                    // Process a pending compaction here, before installation (closure C3-M2).
                    if (recovered.persistedStateUnreadable === null) {
                        await checkSession(recovered, slog, raw)
                    }
                    recovered.enrolledContextAwareness = resolveEnrolledContextAwarenessPolicy(
                        config.contextAwareness,
                        recovered.agentName,
                        recovered.modelId,
                    )
                    logEnrolledContextAwarenessPolicy(slog, config.contextAwareness, recovered)
                    sessions.set(input.sessionID, recovered)
                    state = recovered
                    slog.info("Compaction-restart recovery: restored session from persistence", {
                        sessionID: input.sessionID,
                        agentName: recovered.agentName,
                        isSubAgent: recovered.isSubAgent,
                        enrollmentModelId: recovered.modelId,
                        configuredMode: recovered.enrolledContextAwareness.configuredMode,
                        modeSource: recovered.enrolledContextAwareness.modeSource,
                    })
                }
            }
            if (!state) {
                return
            }
        }

        // Cache model limits on the session-specific state
        const suppliedModel = state.requestContext.servingModel
        const observedId = input.model?.modelID ?? input.model?.id
        const matchingObservation =
            !suppliedModel ||
            (suppliedModel.providerID === input.model?.providerID &&
                suppliedModel.modelID === observedId)
        if (matchingObservation && input.model?.limit?.context) {
            state.modelContextLimit = input.model.limit.context
            // Display ceiling for input-limited models (codex/GPT-5.x): undefined for
            // Anthropic/Google. Consumed by getDisplayCeiling (CP-ICM-displaypct-input-ceiling).
            state.modelInputLimit = input.model.limit.input

            // Compute usableCapacity from model limits — matches OpenCode core isOverflow().
            // config.compactionReserved is OpenCode's actual configured reserve captured by the
            // `config` plugin hook (undefined → default fallback inside computeUsableCapacity).
            const usable = computeUsableCapacity(input.model, config.compactionReserved)
            state.contextAwareness.usableCapacity = usable
            const observedModelId = input.model.modelID ?? input.model.id
            const apiModelId =
                typeof input.model.api?.id === "string" && input.model.api.id.length > 0
                    ? input.model.api.id
                    : null
            state.modelLimitsFor =
                input.model.providerID && observedModelId
                    ? { providerId: input.model.providerID, modelId: observedModelId, apiModelId }
                    : null
            slog.debug("Cached model limits", {
                contextLimit: state.modelContextLimit,
                usableCapacity: usable,
                modelOutputLimit: input.model.limit.output,
                modelInputLimit: input.model.limit.input,
            })
            slog.debug("System prompt handler model object keys", {
                keys: Object.keys(input.model),
            })
        }

        const enrolledPolicy = ensureEnrolledContextAwarenessPolicy(
            state,
            config.contextAwareness,
            (message, details) => slog.warn(message, details),
        )
        if (!enrolledPolicy) return

        // === REQUEST-MODE RESOLUTION (CP-ctx-065 §4.8) ===
        // A supplied serving-model rule wins mode preferences; older hosts keep enrollment's
        // mode fallback. Numeric enrollment policy remains pinned in either path.
        resolveRequestMode(
            state,
            config,
            { providerID: input.model?.providerID, modelID: observedId },
            (message, details) => slog.warn(message, details),
        )

        // CP-036 change 20 — the third of three sites that independently computed the
        // stage-tool view (with `inject.ts` and the reset predicate). Host permissions
        // ("most restrictive wins" between ICM config and opencode.json) now live in the
        // shared resolver; this site consumes it, so the conditional prompt cannot render a
        // tool the notice and handler consider unusable.
        // System prompt is ALWAYS present from turn 1 when ICM is enabled.
        // No activation gate. Modes of Management section orients the model.
        // This is part of the static cached prefix — identical every turn.
        const text = renderIcmSystemPrompt(state, config)
        if (text !== undefined) output.system.push(text)
        // CP-ctx-065 §6: reset adds nothing here, in any mode. Its method arrives in the result
        // of the `icm-cmd reset` call that starts it (`messages/reset-carrier.ts`).
    }
}

/**
 * Decide whether this step belongs to the configured snapshot stream.
 *
 * The management-mode fields are sampled immediately before
 * insertManagementContext(). That preserves an exiting phase/checkpoint step even
 * when insertion consumes its pending notice and clears the underlying state.
 */
export function shouldSaveContextSnapshot(
    snapshots: PluginConfig["snapshots"],
    state: SessionState,
): boolean {
    if (snapshots === "off") return false
    if (snapshots === "all") return true

    return (
        state.contextAwareness.managementPhaseActive ||
        state.managementPhaseEntryThisStep ||
        state.assessmentCheckpointActive ||
        state.assessmentCompletePending ||
        state.overflowEventThisStep
    )
}

const CLI_COMMAND_SET = new Set<string>(ICM_CLI_COMMANDS)

const getCliCommandSentinel = (subcommand: string): string =>
    `__ICM_${subcommand.toUpperCase().replace(/-/g, "_")}_HANDLED__`

export function createCommandExecuteHandler(
    client: any,
    sessions: Map<string, SessionState>,
    logger: Logger,
    config: PluginConfig,
    workingDirectory: string,
    ordinaryCounters?: import("./accounting/ordinary-body-counter").OrdinaryCounterRegistry,
) {
    return async (
        input: { command: string; sessionID: string; arguments: string },
        _output: { parts: any[] },
    ) => {
        if (!config.commands.enabled) {
            return
        }

        if (input.command === "icm") {
            // Session-scoped logger (DD-1/R1): command handling logs to this
            // session's per-session daily file.
            const slog = logger.forSession(input.sessionID)

            const messagesResponse = await client.session.messages({
                path: { id: input.sessionID },
            })
            const messages = (messagesResponse.data || messagesResponse) as WithParts[]

            // Use existing session state from Map. If not present (command ran
            // before chat.message, or session is not ICM-managed), create a
            // temporary state for diagnostic output WITHOUT adding to the Map.
            // This prevents /icm commands from bypassing the enablement gate.
            const realState = sessions.get(input.sessionID)
            let state = realState
            if (!state) {
                state = createSessionState(ordinaryCounters)
                state.sessionId = input.sessionID
                // Don't add to sessions Map — this is a temporary state for commands only
                const restored = await restoreFromPersistence(state, input.sessionID, slog, messages)
                // CP-ctx-068 R3 — process a pending compaction before any command reads or
                // writes this state. A restore that found no sidecar writes nothing.
                if (restored !== null && state.persistedStateUnreadable === null) {
                    await checkSession(state, slog, messages)
                }
            }

            const args = (input.arguments || "").trim().split(/\s+/).filter(Boolean)
            const subcommand = args[0]?.toLowerCase() || ""
            const _subArgs = args.slice(1)
            const isCliOnlyCommand = CLI_COMMAND_SET.has(subcommand)

            if (isCliOnlyCommand) {
                // CP-ctx-071: `log-sweep` is maintenance, so the management wording would mislead.
                const message =
                    subcommand === "log-sweep"
                        ? "log-sweep is a CLI command for agents. Ask the agent to run `icm-cmd log-sweep`."
                        : `${subcommand} is a CLI command for agents. Instruct the agent if you want management initiated.`
                await sendIgnoredMessage(
                    client,
                    input.sessionID,
                    message,
                    getCurrentParams(state, messages, slog),
                    slog,
                )
                slog.info("CLI-only command rejected from slash-command path", { subcommand })
                throw new Error(getCliCommandSentinel(subcommand))
            }

            if (subcommand === "context") {
                await handleContextCommand({
                    client,
                    state,
                    config,
                    logger: slog,
                    sessionId: input.sessionID,
                    messages,
                    noticeDelivery: effectiveDelivery(state.requestContext),
                })
                throw new Error("__ICM_CONTEXT_HANDLED__")
            }

            if (subcommand === "stats") {
                await handleStatsCommand({
                    client,
                    state,
                    logger: slog,
                    sessionId: input.sessionID,
                    messages,
                })
                throw new Error("__ICM_STATS_HANDLED__")
            }

            if (subcommand === "sweep") {
                await hydrateCurrentModelLimits(
                    client,
                    state,
                    config,
                    slog,
                    messages,
                    MODEL_LIMIT_CATALOG_TIMEOUT_MS,
                )
                await handleSweepCommand({
                    client,
                    state,
                    config,
                    logger: slog,
                    sessionId: input.sessionID,
                    messages,
                    args: _subArgs,
                    workingDirectory,
                })
                throw new Error("__ICM_SWEEP_HANDLED__")
            }

            // D3 (defect 12): init-management / promote / reset are CLI-only commands handled
            // by the IPC server (ipc-server.ts), which imports and invokes the handlers directly.
            // The slash-command path rejects them above (CLI_COMMAND_SET → throws before reaching
            // here), so per-command dispatch branches would be unreachable dead code. The TUI
            // rejection (defense-in-depth) and the user-facing branches (context/stats/sweep/help)
            // remain.

            await handleHelpCommand({
                client,
                state,
                logger: slog,
                sessionId: input.sessionID,
                messages,
            })
            throw new Error("__ICM_HELP_HANDLED__")
        }
    }
}
