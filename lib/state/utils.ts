import type { SessionState, WithParts } from "./types"
import type { Logger } from "../logger"
import type { PluginConfig } from "../config"
import { isMessageOutsideModelView, isNativelyCompacted, isReplayExcluded } from "../shared-utils"
import { clearInitControlRecord } from "./init-control"
export { findLastCompactionTimestamp } from "./compaction-timestamp"

/**
 * CP-040 §4.4 — ONE non-compacted `step-start` chronology, and everything that ages reads it.
 *
 * The CP's constraint is stated as a prohibition: "Derive `deliveryStep` and `currentStep` from
 * one shared non-compacted `step-start` chronology; do not compare a raw absolute count with a
 * filtered/materialized count." Two independent walks that merely LOOK alike satisfy that today
 * and diverge the moment one gains a filter — and the divergence would be silent, surfacing only
 * as content protected for the wrong number of steps. So there is one walk; `countSteps` is a
 * projection of it rather than a second implementation.
 *
 * `stepAtMessage` records, per message, the number of step-start parts strictly BEFORE that
 * message's own parts. A user-role async callback carries no step-start of its own, so its
 * delivery step is simply the count standing when it arrived — which yields **age 0 on first
 * delivery** (`currentStep - deliveryStep === 0`) and is re-derived on every transform rather
 * than stored as a pseudo-tool step (§4.4). Nothing persists a step index for a callback.
 *
 * `toolStepAtPart` and `toolOccurrences` single-home tool-cache's deliberately different
 * mid-message rule: a tool after `[step-start, tool]` receives the incremented step. Compress
 * reads the object-keyed map from the same absolute walk; tool-cache consumes the ordered
 * occurrences. Neither can silently fall back to message-granular or range-local chronology.
 * Callers that need neither opt out of those per-tool allocations while retaining the same walk.
 *
 * CP-ctx-066 P6(a) — each occurrence also carries its MESSAGE ID, set in this same walk, so a
 * consumer holding a COPY of the array can key a part by message and part ID rather than by
 * object (`toolStepsByPartKey`). The spine is that consumer: it reads the array after
 * `applyManagement` has replaced every tool part with a new object.
 */
export function stepChronology(
    state: SessionState,
    messages: WithParts[],
    compressionOmittedMessageIds: ReadonlySet<string>,
    options: { includeToolParts?: boolean } = {},
): {
    total: number
    stepAtMessage: Map<string, number>
    toolStepAtPart: Map<object, number>
    toolOccurrences: Array<{
        part: Extract<WithParts["parts"][number], { type: "tool" }>
        step: number
        messageId: string
    }>
    ambiguousMessageIds: Set<string>
} {
    let turnCount = 0
    const stepAtMessage = new Map<string, number>()
    const toolStepAtPart = new Map<object, number>()
    const toolOccurrences: Array<{
        part: Extract<WithParts["parts"][number], { type: "tool" }>
        step: number
        messageId: string
    }> = []
    const ambiguousMessageIds = new Set<string>()
    for (const msg of messages) {
        // CP-ctx-101 B2: a refused step still ran, with every earlier output in view, so it ages them as before
        // the merge. Its own outputs are never sent and stay out of the tool occurrences, so nothing here makes
        // them eligible. Native compaction and ICM's own omissions still leave the clock as they did.
        const refusedStep =
            isReplayExcluded(msg) &&
            !isNativelyCompacted(state, msg) &&
            !compressionOmittedMessageIds.has(msg.info.id)
        if (!refusedStep && isMessageOutsideModelView(state, msg, compressionOmittedMessageIds)) {
            continue
        }
        if (stepAtMessage.has(msg.info.id)) ambiguousMessageIds.add(msg.info.id)
        stepAtMessage.set(msg.info.id, turnCount)
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        for (const part of parts) {
            if (part.type === "step-start") {
                turnCount++
            } else if (part.type === "tool" && options.includeToolParts && !refusedStep) {
                toolStepAtPart.set(part, turnCount)
                toolOccurrences.push({ part, step: turnCount, messageId: msg.info.id })
            }
        }
    }
    return {
        total: turnCount,
        stepAtMessage,
        toolStepAtPart,
        toolOccurrences,
        ambiguousMessageIds,
    }
}

/** CP-ctx-066 P6(a): a tool part's identity that survives the copies `applyManagement` makes. */
export const toolPartKey = (messageId: string, partId: string): string =>
    JSON.stringify([messageId, partId])

/**
 * CP-ctx-066 P6(a) — the chronology's tool steps keyed by `toolPartKey`, for a reader holding a
 * COPY of the array the chronology walked.
 *
 * `applyManagement` replaces every tool part with a new object before the spine is captured, so
 * the object keys of `toolStepAtPart` miss every part there; message and part IDs survive the
 * copies. A part without a string `id`, or in a message whose ID repeats, gets no entry. A key
 * seen more than once is COLLIDED and stays out for the rest of the construction, so no part
 * carrying it gets a step: deleting it at the second sighting alone would let a third restore it.
 *
 * The transform builds this only where a topology renders, not on every walk.
 */
export function toolStepsByPartKey(
    chronology: Pick<ReturnType<typeof stepChronology>, "toolOccurrences" | "ambiguousMessageIds">,
): Map<string, number> {
    const steps = new Map<string, number>()
    const collided = new Set<string>()
    for (const occurrence of chronology.toolOccurrences) {
        const partId: unknown = (occurrence.part as { id?: unknown }).id
        if (typeof partId !== "string") continue
        if (chronology.ambiguousMessageIds.has(occurrence.messageId)) continue
        const key = toolPartKey(occurrence.messageId, partId)
        if (collided.has(key)) continue
        if (steps.has(key)) {
            steps.delete(key)
            collided.add(key)
            continue
        }
        steps.set(key, occurrence.step)
    }
    return steps
}

/**
 * Count steps (LLM API calls) in the message history.
 * Each step-start part represents one LLM API call. Multiple steps can occur
 * within a single user-message turn (agentic loop). Populates state.currentStep.
 */
export function countSteps(
    state: SessionState,
    messages: WithParts[],
    compressionOmittedMessageIds: ReadonlySet<string>,
): number {
    return stepChronology(state, messages, compressionOmittedMessageIds).total
}

/**
 * CP-040 §4.4 — the ONE step-protection predicate.
 *
 * Lifted verbatim out of `syncToolCache`, which is where it has always lived, so that a tool
 * output and an async callback age by the same rule rather than by two rules that happen to
 * agree. Reset bypasses it (§13.5.3): during a reset sweep recent content must be manageable.
 *
 * `step` is the entity's own index in the chronology above; the caller supplies it, because a
 * tool part reads it from the cache while a callback derives it from its message position.
 */
export function isStepProtected(
    state: SessionState,
    config: PluginConfig,
    step: number,
): boolean {
    // v2 (contextAwareness enabled): contextAwareness.stepProtection controls step count (0 = disabled)
    // DCP compat (contextAwareness disabled): top-level stepProtection { enabled, steps }
    const steps = config.contextAwareness.enabled
        ? config.contextAwareness.stepProtection
        : config.stepProtection.steps
    const enabled = config.contextAwareness.enabled
        ? config.contextAwareness.stepProtection > 0
        : config.stepProtection.enabled
    return !state.resetActive && enabled && steps > 0 && state.currentStep - step < steps
}

/** Which side of the anchor message's own reading one of its parts sits on. */
export type AnchorPartSide = "pre" | "post"

/**
 * CP-ctx-058 L9-R1 — THE ONE ANCHOR DECISION, AT PART GRANULARITY.
 *
 * ONE RULE, FOUR READERS: the E partition (`isPreAnchorOperation`), the P partition
 * (`priceDetailedProjectionView`), the growth walk's `i === anchorIdx` branch, and that walk's
 * covered-part recount. Before this function they answered the same question two ways, in opposite
 * directions — both partitions called the WHOLE anchor message pre-anchor, while the walk charged
 * EVERY tool part on it "regardless of the anchor rule" — so one prune of a tool output there moved
 * the base AND the growth term and the projection fell by 2S for a saving of S (measured 429/429 in
 * P, 112/112 at P = E, against 389/0 for a genuinely pre-anchor target; plan §7.67 R1).
 *
 * THE STEP NOTION IS `stepChronology`'s, NOT A SECOND ONE. A step is delimited by a `step-start`
 * part, exactly as `deliveryStep` and `currentStep` are counted above; this asks WHERE a part sits
 * relative to the last such delimiter in its own message, and mints no new definition of "step".
 * The question is local to one message because the quantity it decides is: the host appends every
 * `step-start` and `step-finish` to the SAME assistant message and OVERWRITES
 * `assistantMessage.tokens` at each step-finish (`session/processor.ts:709-746`), so a message's
 * reading is its FINAL step's usage. A tool part carried in an earlier step of that message was
 * inside the input that final usage measured — the base holds it, and the walk's charge for it is a
 * standing conservative over-charge. A part at the message's final step was produced after the
 * reading — the base never held it, so subtracting its saving from the base removes a saving that
 * was never there: an UNDER-projection, the one error direction the transport floor cannot absorb.
 *
 * `null` MEANS THE MESSAGE CARRIES NO STEP BOUNDARY AT ALL, so no part of it can be classified —
 * and every consumer answers such a message exactly as it did before this rule existed. That is
 * deliberate, and it is what scopes the repair to the evidence that supports it. A message holding
 * a provider reading but no `step-start` is not a production shape: the host emits one per step to
 * the same assistant message, and the reading is written by that step's own step-finish. It IS the
 * ordinary shape of this project's TEST fixtures, where neither "pre" nor "post" would be a
 * measurement — each would merely pick which of the two disagreeing surfaces to silently rewrite.
 * So the function declines, the partitions keep calling such a message pre-anchor, the growth walk
 * keeps charging its tool parts, and the 2S double-count survives only where it cannot be
 * adjudicated. A part absent from `message.parts` answers `null` for the same reason.
 *
 * SCOPE: this decides a PART's side, and only for the anchor message. An operation positioned by a
 * whole message rather than by one of its tool parts — a compress range, a block's anchor, a
 * region's callback parent — is not split by it; those keep the message-granular index rule, since
 * a whole message leaving the view removes both halves at once and an operation-granular boolean
 * cannot express that split.
 *
 * O(n) in the message's own parts, and called only for the ANCHOR message.
 */
export function anchorPartSide(message: WithParts, part: unknown): AnchorPartSide | null {
    const parts = Array.isArray(message?.parts) ? message.parts : []
    if (!parts.some((candidate: any) => candidate?.type === "step-start")) return null
    let seen = false
    for (const candidate of parts) {
        if (candidate === part) {
            seen = true
            continue
        }
        if (seen && (candidate as any)?.type === "step-start") return "pre"
    }
    return seen ? "post" : null
}

export function resetOnCompaction(state: SessionState, logger?: Logger): void {
    // B1/B3: a replacement transcript invalidates current-step projections, not the saved count.
    state.replayedRequestModel = null
    state.nextRequestEstimate = null
    // Request attempts do not survive compaction; the accepted binding stays with the retained count.
    state.ordinaryRequestObservations.clear()
    // CP-ctx-058 L10e — CLEARED WITH THE STORE IT STANDS IN FOR, completing the lifecycle L10d
    // declared. L10d left this site alone on the argument that "the fact is immutable there and
    // the message-id key makes a stale slot inert". The inertness half rests on the session's
    // FIRST provider reading necessarily getting a new message id at compaction — a claim about
    // the HOST's behaviour that ICM does not control and that the audit could not establish. A
    // correctness property should not rest on an unverified host behaviour when one line removes
    // the inference entirely: measured without it, the store is emptied to nothing while the slot
    // keeps answering, which is precisely a deliberate clear leaving evidence behind.
    //
    // The memo is re-established by its producer on the next `chat.params`, which is the first
    // record this now-empty store holds — so the post-compaction opening gets its own memo rather
    // than inheriting the pre-compaction one.
    state.firstReadingIdentityMemo = null
    const discardedCount = state.stagedOps.length
    const discardedPlanned = state.stagedOps.reduce((sum, op) => sum + op.plannedDelta, 0)
    if (discardedCount > 0) {
        logger?.debug("Queue discarded on compaction", {
            count: discardedCount,
            plannedTokens: discardedPlanned,
        })
    }

    // Reset management state (messages renumbered after compaction)
    state.toolParameters.clear()
    state.compressSummaries = []
    // F-19 — §4.13/CJ-10: compaction retires the JOURNALS too, not only derived caches.
    //
    // Leaving them behind was not inert. A surviving exact record whose commit still survives
    // is replayed against the REBUILT conversation, re-introducing its block and its omissions
    // into a history that no longer contains their source — the block renders with nothing
    // behind it, or `assertRenderable` fails the request closed on a missing anchor. Derived
    // caches were already cleared here, so the journals were the half that outlived the
    // history they describe.
    //
    // `compaction.auto = false` is permanent standing config for this project, so the trigger
    // is a deliberate `/compact` or `/summarize` rather than the automatic path — agent- and
    // user-reachable either way.
    state.outputAuthority = {
        records: [],
        outputs: { outputRepresentationAuthority: "journal", revisions: {}, unresolvedLegacyOutputBaselines: [] },
        legacyCompressedMessageIds: [],
        nextCompressBlockId: state.outputAuthority.nextCompressBlockId,
    }
    // CP-040 §5.6 — THE REGION SIBLINGS RETIRE ON THE SAME EVENT, AND FOR F-19'S OWN REASON.
    //
    // F-19 above retired the CallID journal because "the derived caches were already cleared here,
    // so the journals were the half that outlived the history they describe." The async-region
    // domain is a SIBLING of that journal (§3.3), and every derived region cache around it is
    // already cleared on this path — `asyncRegionListMap` below, and both overflow region stores
    // — so `regionRevisions`/`regionEvidence` were the same surviving half, one class over. The
    // requirement is stated outright at §5.6: *"Clear or retire async target/revision state whose
    // raw evidence is no longer available"*, and §11's traceability row for this function
    // already carried it as AT-RISK with the remedy named — "explicit target cleanup +
    // persistence writeback". This is that cleanup; `checkSession` supplies the writeback by
    // saving immediately after this returns.
    //
    // BOUNDED HONESTLY — this closes a gap that was INERT, not a live rendering defect. Every
    // region consumer independently re-corroborates against fresh raw before it renders
    // anything: `commitSurvives` gates `selectSurvivingRegionRevision`, the canonical writer
    // needs a live classification in the CURRENT snapshot, and `reconcileRestoredRegionEvidence`
    // drops or quarantines a restored record whose witness no longer matches. No stale-body
    // rendering was established, and none is claimed. What WAS live is smaller and real: the
    // retired graph was persisted into the sidecar by the save on compaction's own path, so it
    // accumulated across every compaction, re-armed reconciliation on each restart to test
    // records that can never match, and inflated `/icm context`'s `managedRegionCount` while the
    // tool count and certified current omission count beside it correctly fell to zero. The reason
    // to close it anyway is that inertness here is a property of OTHER components' gates, not of
    // this state — which is exactly how an inert gap becomes a live one when a gate moves.
    state.manage.regionRevisions = {}
    state.manage.regionEvidence = {}
    // Paired with the store it is DERIVED from: `restoreSessionState` sets this flag from
    // `Object.keys(state.manage.regionEvidence).length > 0`. Leaving it armed over a graph that
    // has just been emptied would schedule a reconciliation pass with nothing to reconcile, and
    // — worse for diagnosis — would keep a compaction-retired session indistinguishable from a
    // genuinely restored one at the `hooks.ts` reconciliation branch.
    state.regionReconciliationPending = false
    state.toolIdList = []
    state.manageableIdMap = new Map<string, string>()
    state.manageableIdMapFrozen = false
    // CP-ctx-047 §3.6 — native compaction rewrites the transcript, so an order captured against
    // the pre-compaction presented array describes messages that are no longer there. This is one
    // of the three homes where the coordinate's MEANING is destroyed rather than merely re-scoped;
    // the generation gate would also catch it on the next transform, and clearing here means the
    // window between retirement and that transform discloses instead of relying on it.
    state.presentationCoordinate = null
    // §4.4's observer cache is destroyed by the same event and for the same reason: a composition
    // keyed to messages compaction has removed cannot be joined against the live transcript, and
    // §4.3's restart rule reads a member that no longer resolves as a NAMED restart — which it can
    // only do if the spine is absent rather than silently stale.
    state.observationSpine = null
    state.asyncRegionListMap = new Map()
    state.stagedOps = []
    state.stagedPrimaryTargets = new Set<string>()
    state.executeCompletedPendingExit = false
    state.overflowWithheldCallIds = new Set<string>()
    state.overflowWithheldOutputs = new Map()
    state.overflowWithheldRegionKeys = new Set<string>()
    state.overflowWithheldRegions = new Map()
    state.overflowEventThisStep = false
    state.overflowQueueAppliedThisStep = undefined
    state.lastOverflowProjection = undefined
    state.messageRefs = { byRawId: new Map(), byRef: new Map(), nextRef: 0 }
    state.lastManagementSucceeded = false
    state.lastStepHadManagementTool = false
    // CP-ICM-sticky-baseline-accounting: compaction renumbers messages → the anchor id/createdAt
    // are invalid. Clear the baseline + its (now-moot) deferred-validation flag.
    state.contextAwareness.postManagementBaseline = null
    state.postManagementBaselineNeedsValidation = false
    // CP-ICM-reasoning-token-overflow-accounting (M3): every baseline-null path clears the paired
    // carry, else a live carry orphans against the nulled baseline and leaks into the next
    // projection as phantom reasoning. The next clean scan re-establishes it from the reading.
    state.contextAwareness.overflowReasoningCarry = 0
    state.stepsSinceManagement = 0
    state.cooldownPending = false
    state.lastUserMessageId = null
    state.managementActivityGeneration = 0
    state.turnBoundaryGeneration = null
    state.turnBoundaryVoluntary = false
    state.turnHasUnresolvedManagementRetry = false
    state.lastObservedTerminalAssistantId = null
    state.turnBoundaryExit = false

    // DO NOT RESET:
    // - state.contextAwareness.activated            (survives compaction — key invariant)
    // - state.contextAwareness.managementCycleCount (compaction doesn't reset refinement level)
    // - lastTokenCount + lastTokenCountProvenance   (retained as one source-paired reading)
    // - state.modelContextLimit                     (still valid)
    // - state.sessionId                             (still valid)
    // - state.nextCompressBlockId                   (F-19/CJ-2: the high-water is a MONOTONIC
    //   counter, and §4.13 preserves it across the same compaction that retires the journals
    //   above. Resetting it would hand a retired block's ID back for reuse, which is exactly
    //   the inversion §2.15 records as a defect — the journals are history, the counter is an
    //   allocation guarantee, and only the history is invalidated by a rebuilt conversation.)

    // Re-arm warnings (compaction drops usage, warnings should re-fire if usage rises)
    state.contextAwareness.advisoryShown = false
    state.contextAwareness.criticalShown = false
    state.contextAwareness.criticalActive = false // Usage dropped — not in critical
    state.contextAwareness.managementPhaseActive = false // Sticky entry requires explicit reset
    state.contextAwareness.managementPhaseShown = false

    // === ICM v2.0 fields — reset on compaction ===
    state.assessmentCheckpointActive = false
    state.initManagementUsedThisEpoch = false
    // DD-40 (d): successful compaction retires the record. The latch it would restore has
    // just been cleared on compaction's own terms, so there is nothing left for QF-4 to
    // repair — and a retained record would test an invoker boundary against a conversation
    // the compaction replaced.
    clearInitControlRecord(state, "compaction-retire-init-control")
    state.assessmentStepCounter = 0
    state.assessmentCompletePending = false
    state.accumulationCounter = 0
    state.promotedCallIds = new Set<string>()
    state.phaseReason = null
    state.allPromoted = false
    state.resetActive = false
    state.capacityManagementOccurred = false
    state.resetNoticeShown = false
    state.lastExitTier = null
    state.phaseHadManagementTool = false
    state.cliManagementOccurredLastStep = false
    state.overflowEventThisStep = false
    state.overflowQueueAppliedThisStep = undefined
    state.lastOverflowProjection = undefined
    // CP-ICM-capacity-list-refresh: phase-local surfacing state (must-fix 9)
    // Persistence transients (CP-ICM-state-persistence): compaction zeroed
    // accumulationCounter above (before `count` is in scope this step) — flag a
    // one-step-deferred re-anchor (DD-1/B5). Clear the other transients.
    state.persistPending = false
    state.accumulationNeedsDerive = false
    state.accumulationAnchorNeedsReset = true
    // DO NOT RESET: checkpointEpoch, resetCount.
    // CP-ctx-056 §4.5 (R-7): these are preserved for DIFFERENT reasons. checkpointEpoch is the
    // scope key of initControlRecord (`init-control.ts:78-86`). The reason is FORWARD-looking,
    // not protective of anything live: `clearInitControlRecord` already ran above (:255) and set
    // the record to null, so there is no live scope left here to orphan. What preservation buys
    // is monotonicity across the compaction boundary - a record minted afterwards must not
    // receive a scope key this session has already issued, which is exactly what resetting the
    // epoch to zero would permit. resetCount is a session-lifetime diagnostic counter.
    // Preserving resetCount across compaction is deliberate and carries no claim: it is a
    // MIXED, non-authorizing diagnostic (see types.ts), and compaction of an unapplied reset
    // is a cancellation that must not increment it.
}
