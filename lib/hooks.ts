import { readHostMessages } from "./shared-utils"
import type { OpencodeClient } from "@opencode-ai/sdk"
import { refreshToolCacheValuation } from "./state/tool-cache"
import type {
    ContextUsageTransition,
    EnrolledContextAwarenessPolicy,
    ModelLimitIdentity,
    OrdinaryReadingIdentity,
    OverflowWarning,
    OverflowProjectionProfile,
    SessionState,
    WithParts,
} from "./state"
import type { PluginInput } from "@opencode-ai/plugin"
import type { ConfigProvidersResponses, Model, Provider } from "@opencode-ai/sdk/v2"
import type { Logger } from "./logger"
import type { PluginConfig } from "./config"
import { deriveEffectiveProtection } from "./effective-protection"
import {
    ensureEnrolledContextAwarenessPolicy,
    resolveEnrolledContextAwarenessPolicy,
} from "./config"
import { logEnrolledContextAwarenessPolicy, normalizeDisabledAgentNames } from "./enrollment"
import { syncToolCache } from "./state/tool-cache"
import {
    applyManagement,
    applyOverflowProtection,
    deriveCurrentCompressionSnapshot,
    insertManagementContext,
} from "./messages"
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
} from "./messages/overflow-currency"
// CP-ctx-058 L5a fixes B1 — needed to tell "this route qualifies nothing" from "this route
// qualifies the legacy profile", which `resolvePreferred` deliberately does not distinguish.
import { LEGACY_BODY_PROFILE_ID } from "./accounting/legacy-body-counter"
import { computeJournalReconciliation } from "./messages/journal-reconciliation"
import { createCertifiedSiblingValuer } from "./messages/certified-closure-valuation"
import {
    buildToolIdList,
    capturePresentationCoordinate,
    stripHallucinations,
} from "./messages/utils"
import {
    computeReconciliation,
    selectProviderReading,
    type ReconciliationDiagnostics,
} from "./messages/sync"
import { checkSession, setContextCount } from "./state"
import {
    buildOrdinaryCounterEpoch,
    hasStaleOrdinaryEpochOperation,
    logOrdinaryEpochObservation,
    parseOrdinaryCounterEpoch,
    rekeyOrdinaryEpochState,
} from "./state/ordinary-counter-epoch"
import { observeReadingCurrency, sameAcceptedReadingBinding } from "./state/reading-provenance"
import { recomposeStagedPlan } from "./state/bind"
import { reconcileInitControlRecord } from "./state/init-control"
import { renderSystemPrompt, renderResetPrompt } from "./prompts"
import { handleStatsCommand } from "./commands/stats"
import { handleContextCommand } from "./commands/context"
import { handleHelpCommand } from "./commands/help"
import { handleSweepCommand } from "./commands/sweep"
import { ICM_CLI_COMMANDS } from "./commands/types"
import { createSessionState, restoreFromPersistence } from "./state/state"
import { stepChronology } from "./state/utils"
import {
    capturePreApplyEvidence,
    postApplyThresholdPct,
    qualifiesForCapacityEvidence,
    qualifiesForResetCompletion,
    resolveManagementCapabilities,
} from "./state/reset-eligibility"
import { flushPendingPersistence, markPersistPending } from "./state/persistence"
import {
    clearStagedOps,
    installStagedQueue,
    logQueueExecuted,
    prepareDegradedCommitCandidate,
    prepareStagedQueue,
    settleFailedManagementAttempt,
    valueQueueApplication,
    type ApplyStagedQueueResult,
    type RealSummaryValuation,
} from "./state/staged-queue"
import { clearLanePoison, isLanePoisoned } from "./state/mutation-lane"
import {
    classifyAsyncCallbacks,
    isClassifiedAsyncCallback,
    reconcileRestoredRegionEvidence,
    type ActiveAsyncRegion,
} from "./messages/async-task-return"
import { buildAsyncRegionContext, materializeRegionAt } from "./messages/target-classification"
import type { AsyncRegionListInput } from "./messages/inject"
import { buildTopologyView, callbackVerdictsFrom } from "./messages/topology-adapter"
import {
    bindPreparedQueue,
    COMMIT_BOUNDARY_UNRESOLVED,
    COMMIT_DEGRADED_USER_WARNING,
    resolveRequestTailBoundary,
} from "./state/bind"
import { buildUnrenderableBlocksWarning } from "./state/compress-journal"
import { measureMessageTokensFor } from "./tools/compress"
import {
    projectionBindInputsFor,
    requiresProjectionValuation,
    valueStagedQueueInProjectionCurrency,
    type ProjectionQueueEffect,
} from "./tools/projection-queue-valuation"
import {
    activeOrdinaryCounter,
    countBody,
    prepareOrdinaryDependencies,
} from "./state/ordinary-accounting"
import { evaluateExitCondition } from "./state/phase-transitions"
import { clearTurnBoundary, completeAppliedReset } from "./state/phase-lifecycle"
import {
    armPostManagementBaseline,
    estimatePostAnchorGrowth,
    // CP-ctx-058 L5a fixes 2 B5(b) — the HOLD-release predicate, imported rather than
    // reimplemented so the binder's lineage decision cannot drift from the producer that
    // actually performs the release.
    isAtOrBeforeAnchor,
    maxRealMessageCreatedAt,
    resolvePostManagementUsage,
    validateRestoredBaseline,
} from "./state/post-management-baseline"
import { assignMessageRefs, insertMessageIdContext } from "./message-ids"
import { MESSAGE_REF_PATTERN_SOURCE } from "./ref-grammar"
import { getLastUserMessage, getDisplayCeiling } from "./shared-utils"
import { sendIgnoredMessage } from "./ui/notification"
import {
    formatBasisNotice,
    hasCounterBeenUsed,
    noticeStatusFor,
    parentIdFromSessionGet,
    recordBasisUse,
    resolveOwnerSessionId,
    takeUnattemptedBasisNotices,
} from "./accounting/basis-notice"
import {
    getCurrentParams,
    getAssistantReasoningTokens,
    hasTokenizedAssistantUsage,
    resolveOverflowTokenCounter,
} from "./token-utils"

const COMPACTION_AUTO_ON_WARNING =
    "[ICM] OpenCode auto-compaction detected; it needs to be disabled for ICM to function optimally. If left enabled, it will reduce agent context windows and degrade ICM performance."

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

    const projection = projectOverflow(state, config, messages, compressionOmittedMessageIds)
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
        const effects = valueQueueApplication(
            commitPrepared,
            bound,
            realSummaryValuation,
            logger,
        )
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
    // §6.4's "post-apply projection". `preAnchorDelta`, not `totalDelta`: this path already
    // corrects its own count by the pre-anchor half, and the completion test must measure the
    // figure this path actually reports rather than the explicit path's arithmetic.
    let postApplyTokens: number | null = null
    if (baseTokens !== null) {
        const adjusted = Math.max(0, baseTokens - applied.preAnchorDelta)
        postApplyTokens = adjusted
        const displayCeiling = getDisplayCeiling(state)
        const adjustedPct =
            displayCeiling > 0 ? Math.round((adjusted / displayCeiling) * 100) : null
        if (isResetApply && adjustedPct !== null) {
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
            armPostManagementBaseline(state, messages, adjusted, adjustedPct)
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
                      : applied.preAnchorDelta
            appliedTo.base = Math.max(0, appliedTo.base - baseCurrencyPreAnchorDelta)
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

async function emitUserFacingWarnings(
    client: any,
    sessionID: string,
    state: SessionState,
    messages: WithParts[],
    logger: Logger,
    warnings: Pick<OverflowWarning, "message">[],
): Promise<void> {
    if (warnings.length === 0) return
    if (typeof client?.session?.prompt !== "function") {
        logger.debug("ICM warning emission skipped — client.session.prompt unavailable", {
            count: warnings.length,
        })
        return
    }
    const params = getCurrentParams(state, messages, logger)
    for (const warning of warnings) {
        await sendIgnoredMessage(client, sessionID, warning.message, params, logger)
    }
}

/**
 * CP-ctx-058 A4 / EP-12 — CREATION, at an ingress, from the registry's returned status.
 *
 * The registry reports and mints nothing (it is process-shared and holds no session), so this is
 * where a status becomes a disclosable event. The session arrives as an explicit argument rather
 * than being read from any ambient "current session".
 *
 * Keyed on the CURRENT REQUEST's identity, not the accepted epoch's: the user needs to know about
 * the model they are running now. A session with no hydrated request yet has nothing to disclose.
 */
export async function noteBasisUseAtIngress(
    client: any,
    state: SessionState,
    sessionID: string,
    logger: Logger,
    job: string,
): Promise<void> {
    const registry = state.ordinaryCounters
    const identity = state.modelLimitsFor
    if (!registry || !identity) return
    const selection = registry.selectPreferred({
        providerId: identity.providerId,
        modelId: identity.modelId,
        apiModelId: identity.apiModelId ?? null,
    })
    const status = noticeStatusFor(selection)
    if (status === null) return

    // CP-ctx-058 L4 fix — ACTUAL USE, not selection.
    //
    // A4 discloses first *actual use*. Creating on selection announced "ICM is counting…" for a
    // transform that counted nothing at all — accounting and overflow disabled, no tool outputs,
    // zero calls through the selected counter. Selecting a counter is not using one, and the
    // notice's claim is about the session's arithmetic, so it must wait until arithmetic happened.
    //
    // `countBody` marks the profile on every ordinary count, and `countInformational` delegates to
    // it, so the two funnels this notice describes are both covered by one observation point. The
    // callers below are placed AFTER the counting work for the same reason.
    // R3: asked of THIS session's evidence, not a process-global set. The `state` here is the
    // session the disclosure is about, so the scope and the claim finally describe the same thing.
    // CP-ctx-058 L5a fixes 2 — TEST THE BASIS THAT ACTUALLY COUNTED, not only the ordinary one.
    //
    // This asked the ledger about `selection.counter.profileId` — the ORDINARY selection, which
    // for an unqualified route is `legacy-claude2`. An overflow-only session marks the basis its
    // PROJECTION counted through (`bytelen`, `claude2x1.35`, or a qualified profile id), so the
    // question and the evidence named different things and the notice was silenced for exactly
    // the session that most needed it: no ordinary accounting runs there, so nothing else would
    // ever disclose on its behalf.
    //
    // Both are accepted, and the JOB follows whichever supplied the evidence, so the notice names
    // the work that actually happened. `recordBasisUse` accumulates jobs across calls, so a
    // session doing both ends up naming both.
    const projectionBasisId = state.overflowBoundEffects?.transaction?.projectionBasisId ?? null
    const ordinaryUsed = hasCounterBeenUsed(state.countedProfileIds, selection.counter.profileId)
    const projectionUsed =
        projectionBasisId !== null &&
        hasCounterBeenUsed(state.countedProjectionBasisIds, projectionBasisId)
    if (!ordinaryUsed && !projectionUsed) {
        logger.debug("Counter-basis notice deferred - basis selected but not yet used", {
            profileId: selection.counter.profileId,
            projectionBasisId,
            status,
            job,
        })
        return
    }
    // CP-ctx-058 L5b — NAME EVERY JOB THE EVIDENCE CAME FROM.
    //
    // This collapsed to a single job: `ordinaryUsed ? job : "overflow"`. A transform that counted
    // through BOTH ledgers therefore named only the ordinary one, and the transport-safety work
    // that also ran went undisclosed — the notice under-reported what the basis affected. The
    // ledger already supported the fix (`PendingBasisNotice.jobs` is an array, `recordBasisUse`
    // dedupes on append, and `formatBasisNotice` renders "a and b"); only this site was choosing.
    //
    // The two ledgers stay DISTINCT rather than being merged behind one flag: `countedProfileIds`
    // and `countedProjectionBasisIds` answer different questions, which is exactly why L5a fixes 3
    // separated them, and the diagnostic below records each basis on its own.
    const primaryJob = ordinaryUsed ? job : "overflow"
    const alsoOverflow = ordinaryUsed && projectionUsed && primaryJob !== "overflow"

    const owner = await resolveOwnerSessionId(sessionID, async (id) =>
        // An SDK error tuple is a FAILED lookup, not a root session — see
        // `parentIdFromSessionGet`, which is where that rule lives and is tested.
        parentIdFromSessionGet(await client?.session?.get?.({ path: { id } }), id),
    )

    const modelLabel = `${identity.providerId}/${identity.modelId}`
    const created = recordBasisUse({
        ownerSessionId: owner.ownerSessionId,
        ownerResolved: owner.resolved,
        sessionId: sessionID,
        modelLabel,
        status,
        // CP-ctx-058 L4 fix — a class proxy names its POLICY, not the executable, exactly as the
        // topology basis line does. `o200kBaseLiteral` is the engine an EXACT `gpt-6-astra`
        // registration also selects, so printing it here would tell the user the one thing this
        // notice exists to distinguish: whether the count rests on exact-model evidence or on a
        // generation-class guess. `classProxyId` is non-null by type on a class-proxy admission.
        // CP-ctx-058 L5a fixes 3 — NAME THE BASIS THAT ACTUALLY COUNTED FOR THIS JOB.
        //
        // The estimator branch printed the ORDINARY selection's profile id, so an overflow-only
        // session was told its context was counted by "a general-purpose estimator
        // (legacy-claude2)" while the projection had in fact used o200k, bytes, or a scaled Claude
        // count. The notice exists to tell the user WHAT counted; naming a basis that never ran is
        // the one thing it must not do. When the evidence is projection-only, the projection's own
        // basis is the honest answer. The class-proxy phrasing is unchanged — a proxy names its
        // POLICY, and that is true for either job.
        basisLabel:
            selection.admission === "class-proxy"
                ? `a tokenizer matched to its model generation (${selection.classProxyId})`
                : `a general-purpose estimator (${
                      !ordinaryUsed && projectionBasisId !== null
                          ? projectionBasisId
                          : selection.counter.profileId
                  })`,
        // The job the EVIDENCE came from — `overflow` when only the projection basis was used, so
        // the notice names the work that actually counted rather than the ingress that noticed.
        job: primaryJob,
    })
    // CP-ctx-058 L5b — the SECOND job, when one transform's evidence came from both ledgers.
    //
    // This always MERGES (the call above just created or merged the record under the same key),
    // so only `job` is load-bearing here; `basisLabel` is inert on a merge and is passed as the
    // projection's own basis because that is the honest value for this contribution rather than a
    // copy of the ordinary one.
    //
    // BOUNDED RESIDUAL, recorded rather than silently accepted: the ledger keys on
    // `(ownerSessionId, modelLabel, status)`, not on basis, so when a session's two jobs counted
    // through DIFFERENT bases the emitted sentence names both jobs but only the ordinary basis.
    // Widening the key is an L4 coalescing-contract change and is deliberately not taken here; the
    // diagnostic below carries both bases so the distinction survives in the evidence.
    if (alsoOverflow) {
        recordBasisUse({
            ownerSessionId: owner.ownerSessionId,
            ownerResolved: owner.resolved,
            sessionId: sessionID,
            modelLabel,
            status,
            basisLabel: `a general-purpose estimator (${projectionBasisId})`,
            job: "overflow",
        })
    }
    // CP-ctx-058 L4 fix — EVERY contribution is recorded, not only the one that creates.
    //
    // A merge previously returned `null` and wrote nothing, so a burst of delegated sessions — or
    // any contribution arriving after the notice was already emitted — left no trace at all. The
    // user-facing notice is deliberately ONE message, which is exactly why the diagnostic record
    // must carry the rest: otherwise the only evidence that five sessions hit an unqualified basis
    // is a single line that names one of them.
    // CP-ctx-058 L5b — the two ledgers' evidence, kept SEPARABLE in the record. The emitted
    // sentence can name only one basis (see the residual noted above), so this is where a session
    // whose management and transport-safety work counted through different bases stays
    // diagnosable. `null` means that ledger supplied no evidence this transform, which is a
    // different fact from "the same basis served both".
    const key = { ownerSessionId: owner.ownerSessionId, modelLabel, status }
    const evidence = {
        jobs: alsoOverflow ? [primaryJob, "overflow"] : [primaryJob],
        ordinaryBasisId: ordinaryUsed ? selection.counter.profileId : null,
        projectionBasisId: projectionUsed ? projectionBasisId : null,
    }
    if (created) {
        logger.debug("Counter-basis notice created", {
            ...key,
            ownerResolved: created.ownerResolved,
            sessionId: sessionID,
            job,
            ...evidence,
        })
    } else {
        logger.debug("Counter-basis notice contribution merged", {
            ...key,
            sessionId: sessionID,
            job,
            ...evidence,
            note: "already disclosed or pending under this key",
        })
    }
}

/**
 * CP-ctx-058 A4 / EP-12 — EMISSION, through the channel that actually reaches the user.
 *
 * `sendIgnoredMessage` is addressed with an explicit session id, so a notice raised in a delegated
 * child is delivered to the OWNER's thread rather than to the child's, where nobody would see it.
 *
 * ONE ATTEMPT, AND IT IS RECORDED AS AN ATTEMPT. The sink catches its own transport error and
 * resolves regardless, so awaiting it proves only that a send was made — never that it arrived.
 * The key is logged with the attempt so an operator can tell a silent success from a silent
 * failure; retrying on an unobservable outcome would duplicate a delivered notice or loop on a
 * broken channel.
 */
/**
 * CP-ctx-058 L4 fix — the DESTINATION session's own agent/model, or `null`.
 *
 * Returned in `getCurrentParams`' shape so `sendIgnoredMessage` consumes it unchanged. `null`
 * means "do not send": every caller must treat an unestablished destination pair as a reason to
 * stay silent, because the alternative is letting the host reconfigure that session.
 *
 * THE VARIANT IS NORMALIZED ON PURPOSE. The host compares
 * `(current.model?.variant === "default" ? undefined : current.model?.variant) !== info.model.variant`
 * (`session/prompt.ts:1268`), so echoing a stored `"default"` back verbatim would read as a
 * DIFFERENCE and fire the very `setAgentModel` this function exists to avoid.
 */
export interface DestinationSendParams {
    readonly agent: string
    readonly providerId: string
    readonly modelId: string
    readonly variant?: string
}

/**
 * How — or whether — a notice can reach this destination.
 *
 * Three outcomes, because they warrant different channels. `sendable` goes to the destination's
 * own thread. `undecidable-variant` is the declined cell (see the derivation below): we know the
 * destination but cannot prove the payload is inert, so the ROOT-THREAD channel is unavailable and
 * the notice falls back to an untargeted toast. `unresolvable` means we could not identify the
 * destination at all, which no channel repairs.
 */
export type DestinationDelivery =
    | { readonly kind: "sendable"; readonly params: DestinationSendParams }
    | { readonly kind: "undecidable-variant"; readonly agent: string; readonly storedVariant: string | null }
    | { readonly kind: "unresolvable"; readonly reason: string }

/**
 * The params a notice may carry, or `null` when it may carry none.
 *
 * A thin accessor over `resolveDestinationDelivery`, which owns the decision. Kept because callers
 * that only need "can I send, and with what" should not have to discriminate three cases — and
 * because the decision must live in exactly one place.
 */
export async function destinationParams(
    client: any,
    ownerSessionId: string,
    logger: Logger,
): Promise<DestinationSendParams | null> {
    const delivery = await resolveDestinationDelivery(client, ownerSessionId, logger)
    return delivery.kind === "sendable" ? delivery.params : null
}

export async function resolveDestinationDelivery(
    client: any,
    ownerSessionId: string,
    logger: Logger,
): Promise<DestinationDelivery> {
    try {
        const result = await client?.session?.get?.({ path: { id: ownerSessionId } })
        // An SDK error arrives as a tuple with `error` set, not as a throw. Reading `.data` off it
        // yields `undefined`, which would look like a session with no agent rather than a failed
        // lookup — the same conflation that made a 404 claim root ownership.
        if (result?.error) {
            logger.debug("Destination parameters unavailable - session lookup returned an error", {
                ownerSessionId,
            })
            return { kind: "unresolvable", reason: "session lookup returned an error" }
        }
        const session = result?.data ?? result
        const agent = session?.agent
        const providerId = session?.model?.providerID
        const modelId = session?.model?.id
        if (!agent || !providerId || !modelId) {
            return { kind: "unresolvable", reason: "destination has no agent or model" }
        }
        const stored = session?.model?.variant

        // ===========================================================================
        // THE VARIANT CELL. Sending the destination's own pair is NOT by itself enough.
        // ===========================================================================
        //
        // EXTERNAL PREMISE — host `ad0cbb234a`, `session/prompt.ts:1229-1237` and `:1264-1280`.
        // This safety rests on the host's resolution rule; if that changes, re-derive here.
        //
        //   model   = input.model ?? ag.model ?? currentModel(sessionID)          (:1229)
        //   same    = ag.model && model.providerID === ag.model.providerID
        //                      && model.modelID === ag.model.modelID              (:1230)
        //   full    = (!input.variant && ag.variant && same) ? getModel(model) : undefined  (:1231-1236)
        //   variant = input.variant ?? (ag.variant && full?.variants?.[ag.variant] ? ag.variant : undefined)  (:1237)
        //
        // and the comparison normalizes the STORED side only (`:1268`):
        //   (current.model?.variant === "default" ? undefined : current.model?.variant) !== info.model.variant
        //
        // Two consequences:
        //
        //  1. SUPPLYING a truthy variant short-circuits `??` AND falsifies `!input.variant`, so the
        //     fill cannot run. The resolved variant is exactly what we sent. Equality is then
        //     PROVABLE from the rule alone, whatever the agent is configured with.
        //  2. OMITTING leaves the fill live. It fires only when `ag.variant` is set AND `same` AND
        //     the provider model exposes that variant. `ag.variant` is NOT observable through the
        //     SDK (`Agent` carries `model` but no `variant`), so where `same` holds we cannot
        //     establish that the resolved variant will be `undefined`.
        //
        // `same` IS computable, because `Agent.model` is exposed. So the undecidable cell is
        // narrow: a stored `default`/absent variant on a session whose model equals its agent's.
        // There we DO NOT SEND, rather than send a payload that might reconfigure the session.
        if (stored && stored !== "default") {
            // Case 1: provably equal — the fill cannot run.
            return { kind: "sendable", params: { agent, providerId, modelId, variant: stored } }
        }

        // Stored side normalizes to `undefined`; we must omit, so the fill decides.
        const agents = await client?.app?.agents?.()
        if (agents?.error) return { kind: "unresolvable", reason: "agent list unavailable" }
        const list = agents?.data ?? agents
        if (!Array.isArray(list)) return { kind: "unresolvable", reason: "agent list not an array" }
        const destinationAgent = list.find((a: any) => a?.name === agent)
        if (!destinationAgent) return { kind: "unresolvable", reason: "destination agent not listed" }

        const agentModel = destinationAgent.model
        const same =
            !!agentModel &&
            agentModel.providerID === providerId &&
            agentModel.modelID === modelId
        if (same) {
            // THE UNDECIDABLE CELL. The root-thread channel is unavailable here because we cannot
            // prove the payload is inert — but the notice is NOT dropped: the caller falls back to
            // an untargeted toast, which cannot mutate any session. Recorded in plan §7.17/§7.18.
            logger.debug("Destination thread unavailable - variant fill is unobservable", {
                ownerSessionId,
                agent,
                storedVariant: stored ?? null,
                cell: "stored default/absent + agent model equals session model",
            })
            return { kind: "undecidable-variant", agent, storedVariant: stored ?? null }
        }
        // `same` is false, so `full` is undefined and the resolved variant is `undefined`,
        // matching the normalized stored side. Provably equal.
        return { kind: "sendable", params: { agent, providerId, modelId } }
    } catch {
        return { kind: "unresolvable", reason: "destination lookup threw" }
    }
}

export async function emitBasisNotices(
    client: any,
    state: SessionState,
    messages: WithParts[],
    logger: Logger,
): Promise<void> {
    const due = takeUnattemptedBasisNotices()
    if (due.length === 0) return
    if (typeof client?.session?.prompt !== "function") {
        logger.debug("ICM basis-notice emission skipped — client.session.prompt unavailable", {
            count: due.length,
        })
        return
    }
    for (const record of due) {
        // CP-ctx-058 L4 fix — THE NOTICE CARRIES THE DESTINATION'S OWN PARAMETERS, NEVER THE
        // EMITTER'S.
        //
        // `getCurrentParams(state, ...)` describes the session RAISING the notice. Sending those to
        // a different session is not merely mislabelling: the host treats an agent/model on a
        // prompt as an INSTRUCTION. `session/prompt.ts:1264-1280` compares the supplied pair
        // against the destination's current pair and calls `sessions.setAgentModel` when they
        // differ — and it does so BEFORE the `noReply` short-circuit at `:1722`. So an ignored
        // diagnostic sent from a GPT subagent could switch the user's root session to GPT.
        //
        // OMITTING IS NOT SAFE EITHER, which is worth recording because it is the obvious fix and
        // it is wrong. An omitted agent resolves to `agents.defaultInfo()` (`:1219-1220`), NOT to
        // the destination's agent, and the model then prefers that agent's own model over the
        // session's (`:1229` — `input.model ?? ag.model ?? currentModel(sessionID)`). A root
        // running a non-default agent would therefore still be reconfigured.
        //
        // So the destination's pair is fetched and sent so that the host's comparison is EQUAL IN
        // EVERY CELL WE SEND IN — which is not the same as universally unreachable, and the
        // earlier wording here claiming otherwise was wrong. The host fills an omitted variant
        // from the agent (`prompt.ts:1231-1237`), and `ag.variant` is not observable through the
        // SDK, so one cell is undecidable and is DECLINED rather than sent. See
        // `destinationParams` for the derivation. If it cannot be established, WE DO NOT
        // SEND: a missed diagnostic is a smaller harm than silently retargeting a user's session.
        const delivery = await resolveDestinationDelivery(client, record.ownerSessionId, logger)

        // THE DECLINED CELL IS NOT SILENCE.
        //
        // The undecidable variant cell is the COMMON configuration — most sessions run their
        // agent's default model — so declining the root-thread channel there would have made the
        // EP-12 disclosure silent for most root sessions, which A4 forbids: the notice must reach
        // the user through an existing channel, and a debug line is not one.
        //
        // A toast is UNTARGETED, which is exactly why it is safe here: it carries no agent/model
        // and so cannot reach `sessions.setAgentModel` at all. It is also placement-WEAKER — it
        // cannot promise the notice lands in the owner's thread — so the message names the
        // affected session explicitly. This is a fallback pending the host boundary fix (an
        // `ignored: true` prompt should not mutate session state), not a preferred channel.
        if (delivery.kind === "undecidable-variant") {
            logger.info("Counter-basis notice attempted", {
                ownerSessionId: record.ownerSessionId,
                modelLabel: record.modelLabel,
                status: record.status,
                jobs: record.jobs,
                contributingSessionIds: record.contributingSessionIds,
                channel: "toast-fallback",
                cell: "stored default/absent + agent model equals session model",
                agent: delivery.agent,
                storedVariant: delivery.storedVariant,
                delivery: "attempted",
            })
            // CONTAINED, because a diagnostic must never take down the request.
            //
            // `sendIgnoredMessage` catches its own transport error and resolves — which is exactly
            // why delivery here is recorded as ATTEMPTED and never CONFIRMED. This channel was
            // added without that property: optional chaining guards a MISSING method, not a
            // REJECTING promise, so a failed fetch propagated out of `emitBasisNotices` and
            // rejected the transform hook *after* accounting had already produced its figure. The
            // notice is the least important thing in the step; it must not be able to fail it.
            //
            // The attempt is logged ABOVE, before the send, so the record stands either way; a
            // failure adds its own line carrying the same ledger key.
            try {
                await client?.tui?.showToast?.({
                    body: {
                        title: "ICM: token counts are approximate",
                        message: `${formatBasisNotice(record)}\n\nAffects session: ${record.ownerSessionId}`,
                        variant: "info",
                        duration: 8000,
                    },
                })
            } catch (error: any) {
                logger.warn("Counter-basis notice toast failed", {
                    ownerSessionId: record.ownerSessionId,
                    modelLabel: record.modelLabel,
                    status: record.status,
                    channel: "toast-fallback",
                    delivery: "attempted",
                    error: error?.message ?? String(error),
                })
            }
            continue
        }

        if (delivery.kind === "unresolvable") {
            logger.warn("Counter-basis notice NOT sent - destination unresolvable", {
                ownerSessionId: record.ownerSessionId,
                modelLabel: record.modelLabel,
                status: record.status,
                reason: delivery.reason,
                delivery: "skipped",
            })
            continue
        }

        const params = delivery.params
        logger.info("Counter-basis notice attempted", {
            channel: "root-thread",
            ownerSessionId: record.ownerSessionId,
            ownerResolved: record.ownerResolved,
            modelLabel: record.modelLabel,
            status: record.status,
            jobs: record.jobs,
            contributingSessionIds: record.contributingSessionIds,
            delivery: "attempted",
        })
        await sendIgnoredMessage(
            client,
            record.ownerSessionId,
            formatBasisNotice(record),
            params,
            logger,
        )
    }
}

/**
 * CP-ctx-058 A4/EP-12 — the command ingress, where creation and emission are ONE step.
 *
 * A command has no later drain to ride: every branch throws its sentinel immediately, so anything
 * merely recorded here would sit in the ledger until some unrelated transform happened to flush
 * it. Kept as one helper rather than two inlined calls at each site, because a two-step protocol
 * copied to several call sites is how one copy later loses a step.
 */
async function discloseBasisAtCommandIngress(
    client: any,
    state: SessionState,
    sessionID: string,
    messages: WithParts[],
    logger: Logger,
    job: string,
): Promise<void> {
    await noteBasisUseAtIngress(client, state, sessionID, logger, job)
    await emitBasisNotices(client, state, messages, logger)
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
): void {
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
    const ordinary = observeOrdinaryCurrency(state, messages)

    // --- guards / preconditions (CP-038 §2.8 PA-1: these STAY here) --------
    // `ensureEnrolledContextAwarenessPolicy` has an ensure side-effect, so it cannot move
    // into the pure producer.
    if (!config.contextAwareness.enabled) {
        applyCurrencyMetadataOnly(state, config, logger, messages, ordinary)
        return
    }

    if (state.modelContextLimit === undefined || state.modelContextLimit === 0) {
        return // No model limits captured yet
    }

    const enrolledPolicy = ensureEnrolledContextAwarenessPolicy(
        state,
        config.contextAwareness,
        (message, details) => logger.warn(message, details),
    )
    if (!enrolledPolicy) return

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
    const overflowCounterIdentity = resolveOverflowCounterIdentity(config, messages)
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
        return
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
        return
    }
    const outcome = computeReconciliation({
        state,
        config,
        policy: enrolledPolicy,
        messages,
        compressionOmittedMessageIds,
        isNewTurn,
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
        journalReconciliation: (cutoff) =>
            computeJournalReconciliation({ state, messages, counter: overflowCounter, cutoff }),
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
        return
    }

    // --- applier (the ONLY writer of accounting-mutated fields) ------------
    applyContextUsageTransition(state, outcome.transition)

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
    state.managementEntryTokenCount = phase.managementEntryTokenCount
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
                : diag.exitTier === 1
                  ? "over-management floor"
                  : diag.exitTier === 2
                    ? "turn-end closure"
                    : "within-turn sunset"
        logger.info(`Management cycle ended — ${tierName}`, {
            thresholdPct: diag.thresholdPct,
            exitTier: diag.exitTier,
            ...(diag.exitTier === 1 ? { overManagementFloor: diag.overManagementFloor } : {}),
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
    state.overflowBoundEffects.counter = resolveOverflowCounterIdentity(config, messages)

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

function resolveModeForLimit(
    enrolledPolicy: EnrolledContextAwarenessPolicy,
    contextLimit: number,
    autoThreshold: number,
) {
    if (enrolledPolicy.configuredMode !== "auto") return enrolledPolicy.configuredMode
    return contextLimit >= autoThreshold ? "optimize" : "cyclic"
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

    if (!client.config || typeof client.config.providers !== "function") {
        logger.debug("Model-limit catalog hydration unavailable", {
            providerId: identity.providerId,
            modelId: identity.modelId,
            reason: "method-absent",
        })
        return "fallback"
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
        return "fallback"
    }
    if (result.kind === "error") {
        logger.warn("Model-limit catalog hydration failed", {
            providerId: identity.providerId,
            modelId: identity.modelId,
            reason: "request-error",
        })
        return "fallback"
    }
    if (!isRecord(result.response) || !("data" in result.response)) {
        logger.debug("Model-limit catalog hydration returned no data", {
            providerId: identity.providerId,
            modelId: identity.modelId,
        })
        return "fallback"
    }

    const observation = narrowCatalogLimit(result.response.data, identity)
    if (!observation) {
        logger.debug("Model-limit catalog hydration rejected response", {
            providerId: identity.providerId,
            modelId: identity.modelId,
            reason: "tuple-or-limit-invalid",
        })
        return "fallback"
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
        return "fallback"
    }

    const enrolledPolicy = ensureEnrolledContextAwarenessPolicy(
        state,
        config.contextAwareness,
        (message, details) => logger.warn(message, details),
    )
    if (!enrolledPolicy) return "fallback"
    const resolvedMode = resolveModeForLimit(
        enrolledPolicy,
        observation.limit.context,
        config.contextAwareness.modeAutoThreshold,
    )

    // No await occurs between validation and this synchronous commit. Explicit undefined clears a
    // stale input ceiling when switching to a model without a dedicated input limit.
    state.modelContextLimit = observation.limit.context
    state.modelInputLimit = observation.limit.input
    state.contextAwareness.usableCapacity = usableCapacity
    state.modelLimitsFor = {
        ...observation.identity,
        apiModelId: observation.apiModelId,
    }
    state.resolvedMode = resolvedMode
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
        if (input.model?.limit?.context) {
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

        // === AUTO-MODE RESOLUTION (§2.1) ===
        // Resolve the enrolled "auto" policy against the current model context limit on every
        // system hook. Explicit enrolled modes remain pinned for the session.
        const resolvedMode = state.modelContextLimit
            ? resolveModeForLimit(
                  enrolledPolicy,
                  state.modelContextLimit,
                  config.contextAwareness.modeAutoThreshold,
              )
            : enrolledPolicy.configuredMode
        state.resolvedMode = resolvedMode

        // CP-036 change 20 — the third of three sites that independently computed the
        // stage-tool view (with `inject.ts` and the reset predicate). Host permissions
        // ("most restrictive wins" between ICM config and opencode.json) now live in the
        // shared resolver; this site consumes it, so the conditional prompt cannot render a
        // tool the notice and handler consider unusable.
        const promptCapabilities = resolveManagementCapabilities(state, config)

        const flags = {
            prune: promptCapabilities.prune,
            distill: promptCapabilities.distill,
            compress: promptCapabilities.compress,
            contextAwareness: config.contextAwareness.enabled,
            modeOptimize: resolvedMode === "optimize",
            modeCyclic: resolvedMode === "cyclic" || resolvedMode === "auto",
            // CP-037 C-6.1 — the one supply site for the `protected-user-messages` conditional.
            // This is the only render path that already sees config, which is why `system.md`
            // can be gated while `compress.md` must condition-scope its sentence in prose: tool
            // descriptions are module-level constants evaluated before config exists.
            protectedUserMessages: config.protectedUserMessages,
            promotionEnabled: config.contextAwareness.promotion.enabled,
            taskCompressAnchored: config.tools.compress.protectedTools.includes("task"),
        }

        // DELIBERATELY `anyStageTool`, not the resolver's `execute` term. This gates whether
        // ICM's system prompt renders AT ALL, and its established meaning is "some management
        // tool exists to talk about". The `execute` term additionally accounts for a host deny
        // of `execute-management` itself; substituting it here would suppress the entire ICM
        // prompt for such an agent — a behaviour change CP-036 does not propose. The two terms
        // are kept distinct on purpose; see §2.4's no-silent-expansion rule.
        const executeManagement = promptCapabilities.anyStageTool

        if (!executeManagement) {
            return
        }

        // System prompt is ALWAYS present from turn 1 when ICM is enabled.
        // No activation gate. Modes of Management section orients the model.
        // This is part of the static cached prefix — identical every turn.
        output.system.push(renderSystemPrompt({ ...flags, executeManagement }))

        // §13.5.1: Inject reset protocol prompt during active reset.
        // reset.md provides batch processing guidance — only present while resetActive.
        if (state.resetActive) {
            output.system.push(renderResetPrompt())
        }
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

export function createChatMessageTransformHandler(
    client: any,
    sessions: Map<string, SessionState>,
    logger: Logger,
    config: PluginConfig,
    modelLimitCatalogTimeoutMs = MODEL_LIMIT_CATALOG_TIMEOUT_MS,
) {
    return async (input: {}, output: { messages: WithParts[] }) => {
        // Extract sessionID from messages — messages.transform input is {}
        const lastUser = getLastUserMessage(output.messages)
        const sessionID = lastUser?.info.sessionID
        if (!sessionID) {
            return
        }

        // Map-based gating: if session is not in the Map, skip all processing
        const state = sessions.get(sessionID)
        if (!state) {
            return
        }

        // CP-ctx-047 §3.6 — advance transform identity BEFORE anything that can abort. Sited here
        // because this is the first point at which a session exists: the two returns above have no
        // state to stamp, while everything below — the refused-sidecar throw included — can leave
        // the transform without reaching `capturePresentationCoordinate`. That gap IS the staleness
        // rule: a coordinate whose generation is behind this one was captured by a transform that
        // is no longer the most recent, so `icm-cmd promote` discloses unavailable instead of
        // reporting an ordinal measured against a transcript that has moved on.
        state.transformGeneration++

        // Session-scoped logger (DD-1/R1): the whole transform pipeline (context
        // usage, tool-cache sync, manageable-map build, injection) logs to this
        // session's per-session daily file.
        const slog = logger.forSession(sessionID)

        if (!state.protectionConfigLogged) {
            const protection = deriveEffectiveProtection(config)
            slog.info("Protection (effective)", {
                settingsProtectedTools: protection.settingsProtectedTools.join(","),
                compressProtectedTools: protection.compressProtectedTools.join(","),
                commandsProtectedTools: protection.commandsProtectedTools.join(","),
                protectedUserMessages: protection.protectedUserMessages,
                filePatterns: protection.protectedFilePatterns.length,
                stepHold: protection.stepHoldLog,
                promotionEnabled: protection.promotionEnabled,
            })
            state.protectionConfigLogged = true
        }

        // CP-038 §4.12 row 4 — the persisted sidecar was REFUSED (malformed, or written by a
        // newer ICM), so this session has no state ICM can trust.
        //
        // Sited at the very top of the transform because that is what "abort before model
        // conversion" means here: nothing downstream may run, and in particular
        // `applyManagement` must not render. The alternative — carrying on from the empty
        // restore — is the "silently initialize empty/raw" the row forbids, and it is not a
        // quiet degradation: every compressed-away message and every managed tool output
        // would reappear in one step, on exactly the sessions whose state is already
        // suspect.
        //
        // The refusal is deliberately sticky. Recovery is a human act (restore the verified
        // pre-v4 sidecar backup, or move the file aside — §17), so retrying the same file
        // each step would only repeat the same failure less legibly.
        if (state.persistedStateUnreadable) {
            slog.error("Aborting transform — persisted session state was refused", { sessionID })
            if (!state.persistedStateUnreadableShown) {
                state.persistedStateUnreadableShown = true
                // User-visible, and best-effort: a failure to deliver the notice must not
                // replace the actionable error below with a notification error.
                try {
                    await sendIgnoredMessage(
                        client,
                        sessionID,
                        state.persistedStateUnreadable,
                        getCurrentParams(state, output.messages, slog),
                        slog,
                    )
                } catch (error: any) {
                    slog.error("Failed to surface the persisted-state recovery notice", {
                        sessionID,
                        error: error?.message,
                    })
                }
            }
            throw new Error(state.persistedStateUnreadable)
        }

        // Backfill agentName from message data if not yet cached (H1 defense-in-depth)
        if (!state.agentName && lastUser?.info) {
            const msgAgent = (lastUser.info as any).agent
            if (typeof msgAgent === "string" && msgAgent) {
                state.agentName = msgAgent
                slog.debug("Backfilled agentName from lastUser.info.agent", {
                    agentName: msgAgent,
                    sessionID,
                })
            }
        }

        // F-79 / ML-3 — poisoned-lane recovery, the RELOAD half.
        //
        // `runDurableMutation` tombstones the lane when an install throws AFTER a successful
        // persist. That is the one failure where live state may diverge from the sidecar, and
        // the sidecar is authoritative precisely because it holds the candidate that was
        // written. ML-3 requires model work to stop until live state reloads from it. The
        // tombstone half has existed since the lane landed; this is the half that was a named
        // obligation rather than a dangling export.
        //
        // Sited here because the transform is the last point before a request is built, so no
        // model request is ever constructed from state known to diverge.
        //
        // The staged queue is cleared with the reload, and that is not incidental: a persist
        // that succeeded means those operations ARE durably applied, so a live queue still
        // holding them would re-apply the same intents on the next execute. The sidecar
        // cannot correct it, because the queue is process-local under QF-3 and therefore not
        // in the file being reloaded.
        //
        // The tombstone clears ONLY on a successful reload. A failed reload leaves the lane
        // poisoned, so every later mutation keeps failing closed — the safe direction, and the
        // one that preserves the invariant rather than trading it for availability.
        if (isLanePoisoned(sessionID)) {
            try {
                await restoreFromPersistence(state, sessionID, slog, output.messages)
                clearStagedOps(state)
                clearLanePoison(sessionID)
                slog.warn("Mutation lane recovered — live state reloaded from sidecar", {
                    sessionID,
                })
            } catch (error) {
                slog.error("Mutation lane recovery FAILED — lane remains tombstoned", {
                    sessionID,
                    error,
                })
            }
        }

        await checkSession(state, slog, output.messages)
        state.overflowQueueAppliedThisStep = undefined

        // MED-2 (CP-ICM-sticky-baseline-accounting): a restore rehydrated a baseline without a
        // message array, so the anchor-presence check is deferred to here — the first transform
        // with output.messages. If the anchor is gone AND only OLDER survivors remain, the
        // discriminator's normal auto-release cannot fire (it only releases on a post-anchor
        // scan), so clear the stale baseline explicitly. One-shot: the flag clears after this
        // check regardless. (If resetOnCompaction already ran via checkSession, it cleared both
        // the baseline and this flag, so this is a no-op then.)
        if (state.postManagementBaselineNeedsValidation) {
            const anchorId = state.contextAwareness.postManagementBaseline?.anchorMessageId
            if (validateRestoredBaseline(state, output.messages)) {
                slog.debug(
                    "Post-management baseline cleared on resume — anchor absent from array",
                    {
                        anchorMessageId: anchorId,
                    },
                )
            }
        }

        // CP-040 §5.4 (lane B4) — re-derive every restored region witness against fresh raw.
        //
        // Historical conversion now finishes before installation. Region reconciliation
        // remains per-resume: checkSession has retired compacted state before downstream
        // consumers read these stores. A persisted
        // witness is never trusted as a claim (§5.4), and this is the one place with the raw
        // bytes needed to test it.
        //
        // NOT fail-closed, and the asymmetry with the v4 conversion is deliberate. That
        // migration half-applied leaves a session §4.12 refuses to load, so it must throw. This
        // pass only REMOVES state that no longer corroborates; its worst outcome is a region
        // rendering raw, which is the conservative direction. Throwing here would take a whole
        // session offline over one uncorroborated callback.
        if (state.regionReconciliationPending) {
            state.regionReconciliationPending = false
            const reconciled = reconcileRestoredRegionEvidence(
                state.manage.regionEvidence,
                state.manage.regionRevisions,
                classifyAsyncCallbacks(output.messages),
            )
            state.manage.regionEvidence = reconciled.evidence
            state.manage.regionRevisions = reconciled.revisions
            if (reconciled.dropped.length > 0 || reconciled.quarantined.length > 0) {
                // Two counts, never one total: a drop is the ordinary consequence of compaction
                // or deletion, while a quarantine means durable evidence disagreed with the raw
                // bytes it names. Summing them would hide the second inside the first.
                slog.warn("Reconciled restored async regions against fresh raw", {
                    sessionID,
                    droppedSourceAbsent: reconciled.dropped.length,
                    quarantinedEvidenceMismatch: reconciled.quarantined.length,
                })
                markPersistPending(state, "region-resume-reconciliation")
            }
        }

        // Strip hallucinated ICM tags from prior assistant output before any processing.
        // Models sometimes echo <icm-id> tags; stripping early prevents reinforcement.
        stripHallucinations(output.messages)

        // CP-ctx-051 §4.4 boundary 1 — fail-closed certification after compaction reset,
        // raw-dependent migrations/reconciliation and raw normalization. This stack-scoped
        // snapshot is the one whole-view input for accounting, chronology, cache/list work and
        // overflow preflight. No catch: a failed derivation aborts the provider request.
        const preAccountingSnapshot = deriveCurrentCompressionSnapshot(state, output.messages)
        const preAccountingOmissions = preAccountingSnapshot.view.omittedMessageIds
        // One absolute chronology supplies both the current step and the callback delivery map
        // consumed later. Reusing it avoids a second full-transcript walk/allocation on steps that
        // contain an async-region candidate while keeping both values on the same raw snapshot.
        // CP-ctx-047 §5.3 — `includeToolParts` opts this ONE walk into the per-tool allocations
        // the spine needs for `enumerate`'s `(step)` parenthetical. It is added HERE, to the
        // existing call, rather than taken as a second walk: `state/utils.ts:39` states the
        // constraint as a prohibition ("there is one walk"), and
        // `context-accounting-bootstrap.test.ts:960` pins it as a source-text invariant.
        //
        // THIS IS ALSO THE CORRECT ARRAY, not merely the permitted one. `syncToolCache` ages the
        // tool cache from `output.messages` + `preAccountingOmissions` at `:2031` — the same two
        // arguments this call already holds — and it does so BEFORE `applyManagement` folds
        // messages out of the array in place. A chronology taken later would measure a different
        // transcript than the one the cache's step assignment was made against, so a row would
        // report a hold other than the one that actually gated admission.
        const preManagementChronology = stepChronology(
            state,
            output.messages,
            preAccountingOmissions,
            { includeToolParts: true },
        )
        state.currentStep = preManagementChronology.total

        // Assign message refs early — establishes msg0000-style IDs for compress boundaries
        assignMessageRefs(state, output.messages)

        // CP-042: terminal evidence comes from the latest completed assistant record, not from
        // admission of the next user message. Observe before exit evaluation below.
        observeTerminalAssistant(state, output.messages, slog)

        // === NEW USER TURN DETECTION ===
        // Retained for sticky-baseline/checkpoint/status/sunset accounting only. CP-042 removes
        // user-message admission as evidence of assistant completion.
        const lastUserMsg = getLastUserMessage(output.messages)
        const currentUserMsgId = lastUserMsg?.info.id ?? null
        const isNewTurn =
            currentUserMsgId !== null &&
            state.lastUserMessageId !== null &&
            currentUserMsgId !== state.lastUserMessageId

        // CP-ICM-cache-injection-gating: expose the turn-start signal to the status-injection
        // event predicate (inject.ts). Set UNCONDITIONALLY each step so it self-resets to false
        // on non-turn-start steps (a conditional set would latch true). Transient, NOT persisted.
        // Audit L1: ALSO treat the first observed user message of an already-activated session as a
        // status turn-start. lastUserMessageId is not restored across compaction/restart, so a
        // resumed activated session would otherwise miss turn-start status until the next event.
        // This broadens ONLY the cosmetic status flag — isNewTurn keeps its
        // lastUserMessageId !== null guard untouched. The `activated` gate
        // prevents spurious pre-activation status on a fresh session's first turn.
        state.isNewTurnThisStep =
            isNewTurn ||
            (currentUserMsgId !== null &&
                state.lastUserMessageId === null &&
                state.contextAwareness.activated)

        if (isNewTurn) {
            // The ordinary transition owns the reset now: during request/reading mismatch the
            // sunset state is frozen with every other ordinary decision field.
            slog.debug("New user turn detected", {
                previousUserMsgId: state.lastUserMessageId,
                newUserMsgId: currentUserMsgId,
            })
        }
        state.lastUserMessageId = currentUserMsgId

        // Per-step management tool detection for Tier-3 sunset, the post-tool status opportunity,
        // and capacity-list cadence. This flag does not classify lastTokenCount provenance: staging
        // tools set it without changing the model view.
        const lastAssistant = output.messages.findLast((m) => m.info.role === "assistant")
        state.lastStepHadManagementTool =
            lastAssistant?.parts?.some(
                (p: any) =>
                    p.type === "tool" &&
                    (p.tool === "prune" ||
                        p.tool === "extract-distill" ||
                        p.tool === "compress" ||
                        p.tool === "execute-management"),
            ) ?? false

        // CP-038 QF-4 / DD-40 — the `init-management` row of the cleanup reconciliation.
        //
        // Sited BEFORE accounting, and the ordering is the substantive part: if cleanup
        // removed the invoker, this closes the orphan optimization phase and restores the
        // pre-command latch, so `updateContextUsage` computes its transition from the
        // repaired phase rather than from the orphan and then has to be corrected after.
        reconcileInitControlRecord(state, output.messages, slog)

        await hydrateCurrentModelLimits(
            client,
            state,
            config,
            slog,
            output.messages,
            modelLimitCatalogTimeoutMs,
        )
        // CP-ctx-058 L1b-ii — TRANSFORM-HOOK INGRESS, the hot path. This is the last `await`
        // before the synchronous accounting region immediately below, and that region may not
        // yield.
        //
        // TWO dependencies, not one, and the second is the easy one to miss: `activeOrdinaryCounter`
        // resolves the ACCEPTED EPOCH rather than today's model, so a session carrying a retained
        // historical profile needs that profile prepared even when the outgoing model is different.
        // Preparing only `modelLimitsFor` would leave exactly the mixed-model session unprepared.
        //
        // F-E — and a THIRD source, which no stored identity can stand in for: the raw provider
        // reading this step selected. A cold session has no binding and no settled reading
        // identity, yet a self-qualified route or a class proxy still selects a modern profile
        // from that reading alone. The selection is passed in rather than taken inside the helper
        // because `messages/sync` already imports from `state/ordinary-accounting`.
        await prepareOrdinaryDependencies(state, selectProviderReading(output.messages))
        // CP-ctx-058: the basis is settled here, but the DISCLOSURE is created near the end of the
        // transform (beside `emitBasisNotices`) — see the L4 actual-use fix. Creating it at this
        // point announced counting that had not happened yet, and in a step that counts nothing
        // never happens at all.
        updateContextUsage(state, config, slog, output.messages, preAccountingOmissions, isNewTurn)
        preflightOverflowAccounting(state, config, slog, output.messages)

        // §9.4 F2-FIRST-PROJECTION has NO retirement step here, and its absence is the fix.
        //
        // A retirement call stood at this line through three revisions, keyed successively on
        // a transform count, then on message identity, then on strict ordering. Each key was
        // falsified in turn, and the last one failed not on its key but on its PERMANENCE:
        // deleting the cutoff made the evidence irreversible while host history is reversible,
        // so a post-retirement revert could re-expose the inherited reading with nothing left
        // able to recognize it.
        //
        // The cutoff is now permanent provenance, evaluated fresh at the projection seam
        // (`requiresFullCurrentViewProjection`). There is no lifecycle transition to site, so
        // there is no line here to get wrong.

        // CP-ICM-cache-injection-gating: detect the FIRST step of a management phase (entry) for
        // the status-injection event predicate. Capacity entry flips managementPhaseActive inside
        // updateContextUsage (above); init-management / reset flip it in a prior hook — all three
        // are caught here as active-now AND not-active-last-step. Overflow entry happens later and
        // sets both managementPhaseActive and managementPhaseEntryThisStep at its own transition.
        state.managementPhaseEntryThisStep =
            state.contextAwareness.managementPhaseActive && !state.managementPhaseActiveLastStep

        syncToolCache(state, config, slog, output.messages, preAccountingOmissions, null)
        buildToolIdList(state, output.messages, slog, preAccountingOmissions)


        applyQueueOnOverflowPreflight(state, config, slog, output.messages, preAccountingOmissions)

        // CP-040 §4.7 — the pre-management CORRELATION VERDICT, resolved on the last line at
        // which `output.messages` still holds the conversation the host recorded. Below this,
        // `applyManagement` folds compressed messages out of the array IN PLACE and rewrites part
        // bodies in place; either one can take a callback's correlated Task-start stub out of
        // reach — a compress removes its message, an ordinary prune replaces its tool output —
        // and the callback then stops classifying at the region consumers, losing the transport
        // floor's only lever over a body still in the request.
        //
        // THE VERDICT, NOT A SNAPSHOT. This line was `[...output.messages]`, and a shallow array
        // copy preserves message MEMBERSHIP while sharing part objects — so the prune case wrote
        // straight through it and the fix reached only the compress case. Classifying HERE and
        // passing the finished map closes both, for both consumers, with no question about how
        // deep a copy would have had to be. `applyOverflowProtection`'s docblock carries the full
        // rule.
        //
        // UNCONDITIONAL, and the cost is bounded by the classifier's own shape: with no admitted
        // callback candidate it returns before building the correlation index at all
        // (`async-task-return.ts`, `classifyAsyncCallbacks`), and structural admission rejects an
        // assistant message on its first property read. A session that HAS callbacks pays one
        // pass where the consumers could previously run up to three.
        //
        // IT CANNOT BE GATED: the reapply walk needs the classification whenever a region is
        // withheld, and candidacy whenever a projection crosses the trigger. Reapplication
        // consumes the classification BEFORE the projection runs
        // (`overflow-protection.ts:637-649`) while candidate collection happens AFTER the
        // threshold crossing (`:717-755`), so the second is not predictable from cheap state,
        // and a heuristic that guessed wrong would silently restore the defect on the survival
        // path.
        //
        // (An earlier revision justified the cost against a transform that "already tokenizes
        // the whole conversation for the overflow projection every step". That overstated it:
        // the projection usually takes a reconciled reading as its base and only the GROWTH
        // term tokenizes. But it is not always cheap either - `getProjectionBase:208-225` can
        // derive a legacy-path count rather than use a provider reading, and the growth counter
        // can cover the whole current view when `resolveOverflowAnchorIndex` returns -1.)
        const preManagementClassifications = classifyAsyncCallbacks(output.messages)

        // CP-ctx-054 §4.2/§4.10 — reuse the delivery chronology captured from this same raw
        // transcript before applyManagement mutates the array. Positive MessageID+PartID
        // membership still comes only from host storage, but that read occurs after overflow can
        // open a fresh phase.
        const capabilities = resolveManagementCapabilities(state, config)
        const hasRegionCandidate = [...preManagementClassifications.values()].some(
            isClassifiedAsyncCallback,
        )
        const preManagementDeliverySteps = hasRegionCandidate
            ? preManagementChronology.stepAtMessage
            : undefined

        // applyManagement() re-applies EXISTING management-mark stubs deterministically every step so history
        // stays byte-stable across requests. The DCP-inherited automatic strategies that used to
        // add NEW marks here (deduplication / supersede-writes / purge-errors) were removed
        // (CP-ICM-remove-automatic-strategies); manual prune / extract-distill / compress / sweep are now
        // the only sources of management marks, so there is no work-phase history mutation to gate.
        // CP-ctx-051 §4.4 boundary 4 — always derive from post-queue authority. This is an
        // intentionally fresh certification: overflow auto-apply may have installed compression
        // records, and unconditional freshness makes stale boundary-1 reuse impossible.
        const rawPersistenceEvidence = [...output.messages]
        const renderSnapshot = applyManagement(state, slog, config, output.messages, {
            preManagementClassifications,
        })
        refreshToolCacheValuation(state, renderSnapshot.activeTable)

        const pendingUserWarnings: Pick<OverflowWarning, "message">[] = []
        if (config.compactionAuto !== false && !state.compactionMisconfigWarned) {
            state.compactionMisconfigWarned = true
            pendingUserWarnings.push({ message: COMPACTION_AUTO_ON_WARNING })
            slog.debug("OpenCode auto-compaction detected; ICM using degraded boundary", {
                compactionAuto: config.compactionAuto,
                target: "usableCapacity",
                usableCapacity: state.contextAwareness.usableCapacity,
                warningEmitted: true,
            })
        }

        // F-6 — drain any degraded commit into the operator channel. Both degrade sites run
        // OUTSIDE this function (one in the `execute-management` tool, one in the overflow
        // preflight above), so a counter on state is how the event reaches the only place
        // ICM can address the user from. Drained to ONE warning however many events it
        // holds: the consequence is a session-level property, identical each time, so
        // repeating it per event would add noise and no information.
        if (state.pendingDegradeWarnings > 0) {
            slog.debug("Degraded commit reported to the operator", {
                events: state.pendingDegradeWarnings,
            })
            state.pendingDegradeWarnings = 0
            pendingUserWarnings.push({ message: COMMIT_DEGRADED_USER_WARNING })
        }

        // F-17 — drain per-block render suppressions into the same operator channel.
        // `applyManagement` (above, same step) suppresses a block it cannot render rather than
        // failing the whole request closed, so this is the surface that keeps the degradation
        // visible instead of silent. ONE warning naming every newly-suppressed block: unlike a
        // degraded commit, each block is a distinct loss, so the IDs are the information.
        if (state.pendingUnrenderableBlockIds.length > 0) {
            const blockIds = [...state.pendingUnrenderableBlockIds]
            state.pendingUnrenderableBlockIds = []
            slog.warn("Unrenderable compression blocks reported to the operator", { blockIds })
            pendingUserWarnings.push({ message: buildUnrenderableBlocksWarning(blockIds) })
        }

        // CP-ctx-047 S3 — withholding membership BEFORE overflow runs, so the consumers below can
        // tell whether the render snapshot's active table still describes the transcript they see.
        const withheldBeforeOverflow = new Set(state.overflowWithheldCallIds)
        const overflowResult = applyOverflowProtection(
            state,
            slog,
            config,
            output.messages,
            renderSnapshot.view.omittedMessageIds,
            preManagementClassifications,
            renderSnapshot.resolveUnwithheldActive,
        )
        pendingUserWarnings.push(...overflowResult.warnings)
        // CP-ctx-047 S3 — `renderSnapshot.activeTable` was materialized at :2084, BEFORE the call
        // above. Overflow may withhold (adding members) and may clear (removing them); either way
        // that table can now describe a transcript that no longer exists. Both consumers below
        // observe the POST-overflow array:
        //
        //   - the topology census, whose body-protected overlay otherwise reports a withholding
        //     notice as a live protected body — the notice is measured correctly (the census walks
        //     the presented array) but attributed as a body, contradicting the same block's own
        //     "withheld outputs: N, counted as their notices" line;
        //   - `insertManagementContext`, which reads the same table for form eligibility. This one
        //     is DEFENSIVE ONLY and changes no observable behaviour today: `isManageableEligible`
        //     (`inject.ts:360`) rejects a withheld callID through an explicit guard that never
        //     consults this table, so the population is already correct with a stale one. Reverting
        //     just this argument is an EQUIVALENT MUTATION, measured as such rather than claimed as
        //     a fix. It is passed anyway so the two consumers cannot disagree about the transcript
        //     they are both describing, and so that explicit guard is belt-and-braces rather than
        //     the only thing between a stale form and the advertised list.
        //
        // Rebuilt ONLY when membership actually changed — the ordinary step pays one Set copy of a
        // normally-empty registry instead of re-materializing every tool call. Compared by
        // MEMBERSHIP rather than size: overflow can add and clear within one step, and a size-only
        // test would report that pair as unchanged. That last distinction is reasoned, NOT pinned:
        // no fixture drives an add and a clear in the same step, so a size-only comparison survives
        // the suite. Recorded here rather than defended with a test shaped to kill it.
        const withheldMembershipChanged =
            state.overflowWithheldCallIds.size !== withheldBeforeOverflow.size ||
            [...state.overflowWithheldCallIds].some((callID) => !withheldBeforeOverflow.has(callID))
        const observedActiveTable = withheldMembershipChanged
            ? renderSnapshot.resolveCurrentActive()
            : renderSnapshot.activeTable

        // Acquire storage membership only after overflow has had the opportunity to enter a fresh
        // management phase. The classification and chronology above remain pre-management; this
        // read supplies membership, not a replacement verdict. A failed read is distinguished
        // from ordinary absence so only an already-proven frozen line may survive uncertainty.
        let asyncRegionListInput: AsyncRegionListInput | undefined
        let asyncRegionListEvidenceReadFailed = false
        if (
            state.contextAwareness.managementPhaseActive &&
            (capabilities.prune || capabilities.distill) &&
            hasRegionCandidate &&
            preManagementDeliverySteps
        ) {
            try {
                const persistedResponse = await client.session.messages({
                    path: { id: sessionID },
                })
                const persistedMessages: WithParts[] = persistedResponse.data || persistedResponse
                asyncRegionListInput = {
                    context: buildAsyncRegionContext(
                        state,
                        persistedMessages,
                        preManagementClassifications,
                    ),
                    deliverySteps: preManagementDeliverySteps,
                }
            } catch (error: any) {
                asyncRegionListEvidenceReadFailed = true
                slog.warn("Async region list evidence unavailable", {
                    error: error?.message || String(error),
                })
            }
        }

        // CP-044 C-23 decision table: sample before insertion, which may consume an
        // assessment-close notice or close an exiting management phase.
        const saveSnapshotThisStep = shouldSaveContextSnapshot(config.snapshots, state)

        // CP-ctx-047 §7 item 1 — RUN the census. This is the only production caller of the
        // observation chain, and it sits here because §2.1 fixes the observation at the
        // post-management, post-overflow, pre-ICM-injection presented transcript: `applyManagement`
        // has run (:2070), overflow has had its opportunity to withhold and to open a fresh phase
        // (:2113), and injection has not yet added this request's carriers (:2161 below).
        //
        // Gated per §3.2 to a management step and to a configuration with some content-management
        // tool; with none enabled the capability is not exposed at all. `rawPersistenceEvidence`
        // is the PRE-management copy taken at :2069, and it is passed for the `fixed` tier alone,
        // whose endpoints §2.6 defines against the stored array rather than the presented one.
        // CP-ctx-047 §5.2 — the region arm's operability evidence, in the census's key domain.
        //
        // MATERIALIZED FRESH, NEVER READ FROM `state.asyncRegionListMap`. That map is a phase-local
        // MINT-ONCE cache whose producer deliberately skips entries it has already minted, so a
        // cached region can since have been pruned, withheld or removed without ever leaving it.
        // Treating it as the current set is precisely the substitution audit B3 found in the
        // starvation footer, and it would land here as a region reported protected after its body
        // was gone.
        //
        // ABSENT vs EMPTY IS LOAD-BEARING, on `CensusInput`'s own supplying-means-walked rule: an
        // empty map means "walked, no regions" — a known zero — while `undefined` means the
        // evidence could not be obtained, and the overlay then reports those units `unknown` and
        // renders `partial`. A failed storage read is exactly the case that must not silently
        // become a confident zero, which is what an unthreaded map produced before.
        let regionActive: Map<string, ActiveAsyncRegion> | undefined
        if (asyncRegionListInput) {
            regionActive = new Map<string, ActiveAsyncRegion>()
            for (const [rawMessageId, outcome] of asyncRegionListInput.context.classifications) {
                if (outcome.kind !== "classified") continue
                const { resolution, active } = materializeRegionAt(
                    asyncRegionListInput.context,
                    rawMessageId,
                    outcome.value.regionTag,
                    // Diagnostic echo, deliberately NOT ref-shaped (`target-classification.ts:447`).
                    `${rawMessageId}:${outcome.value.regionTag}`,
                )
                if (resolution.kind === "absent") continue
                regionActive.set(resolution.key, active)
            }
        } else if (!asyncRegionListEvidenceReadFailed && !hasRegionCandidate) {
            // No candidate region in the transcript: a complete walk that found none.
            regionActive = new Map<string, ActiveAsyncRegion>()
        }

        // CP-ctx-047 §3.2 / U-5 - the observation adapter runs on EVERY management render, and
        // additionally on an assessment checkpoint when `topologyAtCheckpoint` is enabled.
        //
        // The checkpoint path is deliberately narrower in TWO independent ways, kept as two
        // separate lines rather than one flag because they answer different questions:
        //
        //   omitBodyProtected   drops the authority column. §3.2 defines the variant by its
        //                       controlling PROPERTY - composition without authority or
        //                       addresses - not by a column position, so `managed` stays
        //                       (it reports representation state, which is composition) and
        //                       `body-protected` goes (it reports a missing body grant, which
        //                       is authority). A positional rule would have silently dropped
        //                       `managed` when it became an overlay.
        //
        //   the spine          is NOT published. `icm-cmd enumerate` browses it and is
        //                       management-gated (U-6), so publishing here would admit the
        //                       enumeration §3.2 says a checkpoint render does not admit.
        //
        // Config is init-only, so enabling this takes effect on the next OpenCode start.
        let topologyBlock: string | undefined
        const managementRender = state.contextAwareness.managementPhaseActive
        const checkpointRender =
            !managementRender &&
            state.assessmentCheckpointActive &&
            config.contextAwareness.topologyAtCheckpoint
        if ((managementRender || checkpointRender) && capabilities.anyStageTool) {
            const topologyView = buildTopologyView({
                state,
                presented: output.messages,
                raw: rawPersistenceEvidence,
                activeTable: observedActiveTable,
                activeBlocks: renderSnapshot.view.activeBlocks,
                callbacks: callbackVerdictsFrom(preManagementClassifications),
                regionActive,
                enabled: { prune: capabilities.prune, distill: capabilities.distill },
                protectedTools: config.tools.settings.protectedTools,
                // CP-ctx-058 A4 — `countText: countTokens` REMOVED, not replaced. The fixed tier
                // is now counted on the same basis as the census columns it is rendered beside,
                // derived inside the adapter from one `decideObservationCounter` call. Passing a
                // counter from here is what produced a Claude-2 `fixed` line under an o200k block.
                // The ONE shared walk's per-tool allocation (`:1928`), not a second chronology.
                toolStepAtPart: preManagementChronology.toolStepAtPart,
                omitBodyProtected: checkpointRender,
            })
            topologyBlock = topologyView.block
            if (managementRender) {
                // CP-ctx-047 §4.4 - publish the observer cache from the SAME walk that rendered
                // the block above. Gated with the block rather than captured unconditionally
                // like §3.6's coordinate, and the asymmetry is deliberate: the coordinate is an
                // ordinal map over an array the transform already holds, while a spine costs a
                // full census walk and valuation. `enumerate` is management-gated (U-6), so a
                // spine outside management would be paid for on every step and read on none. A
                // phase opened between transforms leaves the previous transform's spine
                // standing - still a true observation of an unchanged transcript - and the
                // generation it carries is what tells the browsing surface which transform it
                // describes.
                state.observationSpine = topologyView.spine
            }
        }

        // CP-ctx-047 §3.6 — capture THE one coordinate, from the same array §2.1 fixes the
        // observation on and immediately before injection appends this request's carriers. Both
        // `pos ~N%` surfaces read it: the list render inside the call below, and `icm-cmd promote`
        // out of band, which holds only the raw IPC-fetched array and must not measure against it.
        // Unconditional — a management-phase gate here would leave promote reading a superseded
        // coordinate on the first step after `icm-cmd init-management` opens a phase between
        // transforms.
        capturePresentationCoordinate(state, output.messages)

        insertManagementContext(
            state,
            config,
            slog,
            output.messages,
            asyncRegionListInput,
            asyncRegionListEvidenceReadFailed,
            observedActiveTable,
            topologyBlock,
        )

        // CP-ICM-cache-injection-gating: remember the phase-active level for the NEXT step's
        // entry detection. Read AFTER inject — inject flips managementPhaseActive=false on the
        // cooldown/exit step, so the exit step is correctly NOT treated as an entry next step.
        state.managementPhaseActiveLastStep = state.contextAwareness.managementPhaseActive

        // CP-ICM-cache-injection-gating (audit M1/M2): consume the one-shot CLI-management status
        // signal AFTER inject has read it, so promote/reset surface status for exactly one step.
        state.managementStatusDueThisStep = false

        // Insert <icm-id> tags into each message (must come after all other injections)
        insertMessageIdContext(state, config, slog, output.messages)

        await emitUserFacingWarnings(
            client,
            sessionID,
            state,
            output.messages,
            slog,
            pendingUserWarnings,
        )

        // CP-ctx-058 A4/EP-12 — CREATION, placed here rather than at the ingress because A4
        // discloses first ACTUAL USE. By this point the step's counting has run, so
        // `hasCounterBeenUsed` is a fact about this step rather than a prediction about it; a
        // transform that counted nothing leaves the gate closed and stays silent.
        await noteBasisUseAtIngress(client, state, sessionID, slog, "context accounting")

        // CP-ctx-058 A4/EP-12 — EMISSION, beside the existing drain rather than inside it.
        //
        // Not folded into `pendingUserWarnings`: that list is delivered to THIS session, while a
        // basis notice is addressed to the OWNER's thread, which for a delegated child is a
        // different session entirely. Sharing the list would silently retarget every notice to
        // whichever session happened to raise it.
        await emitBasisNotices(client, state, output.messages, slog)

        if (state.sessionId && saveSnapshotThisStep) {
            await slog.saveContext(state.sessionId, output.messages)
        }

        // Coalesced end-of-step persistence flush (CP-ICM-state-persistence A1): at most
        // one disk write per transform step, only when a persisted field changed this step.
        // flushPendingPersistence clears the flag on success, re-arms on failure. Uses slog
        // (not logger) so the save log de-interleaves into the per-session file.
        //
        // CP-038 §2.14 / DD-61 ADJUDICATION — this site is deliberately EXEMPT from the
        // fire-and-forget conversion applied to the six `saveSessionState(...).catch(log)`
        // sites, for three reasons:
        //   1. Shape. ML-3 governs persist-BEFORE-install ordering. Here the state is already
        //      installed — this is a coalesced flush of changes applied earlier in the step —
        //      so there is no candidate to persist first and no ordering to invert.
        //   2. It is not the defect. DD-61 names "a failed write is logged while live state
        //      keeps the change and diverges from disk permanently". `flushPendingPersistence`
        //      re-arms `persistPending` on failure (persistence.ts), so divergence here is
        //      transient and retried by the next step's flush — the compensation A1 designed.
        //   3. Cost. Awaiting would put a disk write in the critical path of every transform
        //      step that dirtied state, buying no correctness the re-arm does not already give.
        // Residual, recorded rather than closed: a flush that fails on the LAST step of a
        // session is never retried, because the retry vehicle is the next step. Awaiting would
        // not fix that either — it would report the failure, not make the write succeed.
        // What DOES change: `void` discarded the promise, so a synchronous throw inside
        // (e.g. from the logger) surfaced as an unhandled rejection. That hole is closed.
        if (state.persistPending && state.sessionId) {
            void flushPendingPersistence(state, slog, rawPersistenceEvidence).catch((error) =>
                slog.error("Coalesced persistence flush threw", {
                    error: error?.message ?? String(error),
                }),
            )
        }
    }
}

/**
 * CP-040 §3.2.1 — sourced from `ref-grammar`'s message-component production so a widened ref
 * (`msg10000`) is stripped from user-facing text rather than surviving as visible `<icm-id>`
 * markup. Built locally, not imported as a shared object: this carries `/g`, whose `lastIndex` is
 * mutable state that must not be shared with `messages/utils.ts`'s sibling scanner.
 */
const ICM_MESSAGE_ID_TAG_REGEX = new RegExp(
    `<icm-id>(?:${MESSAGE_REF_PATTERN_SOURCE}|b\\d+)</icm-id>`,
    "g",
)

/**
 * Strip hallucinated ICM tags from the text displayed to the user.
 *
 * The message transform's stripHallucinations prevents tags from persisting
 * in API context; this handler prevents them from reaching the UI.
 * Hooks into "experimental.text.complete" — fires when the model finishes
 * generating each text part.
 */
export function createTextCompleteHandler() {
    return async (
        _input: { sessionID: string; messageID: string; partID: string },
        output: { text: string },
    ) => {
        output.text = output.text.replace(ICM_MESSAGE_ID_TAG_REGEX, "")
    }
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
                await restoreFromPersistence(state, input.sessionID, slog, messages)
            }

            const args = (input.arguments || "").trim().split(/\s+/).filter(Boolean)
            const subcommand = args[0]?.toLowerCase() || ""
            const _subArgs = args.slice(1)
            const isCliOnlyCommand = CLI_COMMAND_SET.has(subcommand)

            // CP-ctx-058: command disclosures fire AFTER their handler (see the L4 actual-use
            // fix), because the handler is what counts. They are attached to the branches that do
            // ordinary counting — `context` and `sweep` — in a `finally`, so the sentinel each
            // branch throws still propagates. A branch that counts nothing leaves the gate closed
            // and stays silent, which is the correct outcome rather than a missing case.

            if (isCliOnlyCommand) {
                const message = `${subcommand} is a CLI command for agents. Instruct the agent if you want management initiated.`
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
                try {
                    await handleContextCommand({
                        client,
                        state,
                        config,
                        logger: slog,
                        sessionId: input.sessionID,
                        messages,
                    })
                } finally {
                    // AFTER the handler: `analyzeTokens` is what counts, so only now is
                    // "this basis did arithmetic for you" a fact. In a `finally` so a failing
                    // handler still discloses a basis it already used.
                    await discloseBasisAtCommandIngress(
                        client,
                        state,
                        input.sessionID,
                        messages,
                        slog,
                        "/icm context reporting",
                    )
                }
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
                // CP-ctx-058 A4/EP-12 — THE command-first first-use ingress, and the only one.
                //
                // Sweep is the sole command branch that hydrates the current request before its
                // handler, so it is the only one where a session ICM has never transformed still
                // acquires a model identity — a genuine first use with no binder in sight. The
                // hydrate must precede the handler; the DISCLOSURE must follow it, because the
                // handler is what counts (L4 actual-use fix).
                try {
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
                } finally {
                    await discloseBasisAtCommandIngress(
                        client,
                        state,
                        input.sessionID,
                        messages,
                        slog,
                        "sweep valuation",
                    )
                }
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
