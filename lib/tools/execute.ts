import { tool } from "../host/tool"
import { CorePreInstallRefusal } from "../host/v2/records/errors"
import { guardQueueApplication, prepareApplicationBaseline } from "./guarded-queue-accounting"
import { REMOVAL_GUARD_QUALIFIER, type RemovalAdjustment } from "../accounting/removal-guard"
import type { ManageToolContext } from "./types"
import { PHASE_GATE_REFUSAL } from "./manage-rejects"
import type { AppliedEffectsRecord, ApplyStagedQueueResult, SessionState, WithParts } from "../state"
import type { CommitReadyQueueApplication, RealSummaryValuation } from "../state/staged-queue"
import { createCertifiedSiblingValuer } from "../messages/certified-closure-valuation"
import {
    clearStagedOps,
    installStagedQueue,
    invocationCallId,
    logQueueExecuted,
    prepareDegradedCommitCandidate,
    prepareStagedQueue,
    resolveAuthoredKey,
    runWithExplicitQueueApplicationFence,
    settleFailedManagementAttempt,
    valueQueueApplication,
} from "../state/staged-queue"
import type { BoundCommit } from "../state/bind"
import { bindPreparedQueue, noteCommitDegraded, toolCallBoundaryFromKey } from "../state/bind"
import { resolveQueueCurrencyIdentity } from "../messages/overflow-protection"
import { measureMessageTokensFor } from "./compress"
import { activeOrdinaryCounter, countBody } from "../state/ordinary-accounting"
import { LaneInstallError, runDurableMutation } from "../state/mutation-lane"
import { ensureEnrolledContextAwarenessPolicy } from "../config"
import {
    capturePreApplyEvidence,
    postApplyThresholdPct,
    qualifiesForCapacityEvidence,
    qualifiesForResetCompletion,
    type PreApplyEvidenceCapture,
} from "../state/reset-eligibility"
import {
    completeAppliedReset,
    settleAppliedReset,
    closeEmptyCompactPhase,
} from "../state/phase-lifecycle"
import { capacityThresholdHolds, resolveCapacityThreshold } from "../compact-threshold"
import { markPersistPending } from "../state/persistence"
import { armPostManagementBaseline } from "../state/post-management-baseline"
import { getCurrentParams } from "../token-utils"
import { getDisplayCeiling, getEffectiveInputBoundary } from "../shared-utils"
import { sendExecuteNotification } from "../ui/notification"
import { formatTokenCount as formatTokenCountUi } from "../ui/utils"
import { loadPrompt } from "../prompts"
import { policyReadSnapshot } from "../state/current-compression"
import { hasStaleOrdinaryEpochOperation } from "../state/ordinary-counter-epoch"
import { INSTRUCTION_REFRESH_DESCRIPTION, INSTRUCTION_REFRESH_LINES } from "../host/v2/instruction-refresh"
import {
    hasKnownOwningRequestMismatch,
    owningRequestMatchesReading,
} from "../state/reading-provenance"

/** v1's stale-epoch refusal (V `lib/tools/execute.ts:132,182`) plus its way out (ruling 5, epochq): only re-staging
 * stamps the current epoch, so name the agent's command for clearing the stale queue. v1 takes the hint later. */
export const STALE_EPOCH_REFUSAL = "Queued management was staged under a different ordinary counter epoch; queue retained. " +
    "Run `icm-cmd queue-clear`, then stage again the operations you still want."

const EXECUTE_MANAGEMENT_DESCRIPTION = loadPrompt("execute-management-tool-spec")
const MIXED_RESPONSE_REFUSAL = "execute-management did not apply or change your queue: this response also requested staging. " +
    "Check the staging results and restage only missing operations you still want. Review the queue before calling execute-management in a later response."
const RESPONSE_UNVERIFIED = "execute-management could not verify the response and did not apply or change your queue. " +
    "Check the phase and staging results before retrying execute-management in a later response."
const STATE_CHANGED_DURING_READ = "The management state changed while execute-management checked this response. " +
    "This call did not apply or change your queue. Review the current queue before retrying in a later response."

interface ExplicitQueueCandidate {
    accepted?: Exclude<Awaited<ReturnType<NonNullable<ManageToolContext["commitPolicyGraph"]>>>, void>
    authorCallID?: string
    now: number
    prepared: CommitReadyQueueApplication
    bound: BoundCommit | null
    projected: SessionState
    /**
     * CP-ctx-058 §5.3 step 4 — the applied effects, VALUED ONCE in `prepare` and carried so that
     * the persisted projection and the live install read one result rather than each evaluating
     * one callback.
     *
     * This field used to be the `RealSummaryValuation` itself, and carrying the callback was not
     * sufficient: `prepare` hands it to `projectPostInstallState`'s install and `install` hands it
     * to the live install, so the counter ran twice and the two denominations agreed only while it
     * was deterministic. Measured with a counter failing on exactly one invocation, the persisted
     * legacy base was 19,485 against a live 19,486; reversing which invocation failed reversed
     * which side was wrong. Carrying the RESULT makes the agreement structural.
     */
    effects: AppliedEffectsRecord
}

export function createExecuteTool(
    ctx: ManageToolContext,
    // Native v2 supplies the current response; kernel-only callers have no response observation.
    readStagingSibling?: (sessionID: string, messageID: string, callID: string | undefined) => Promise<boolean | undefined>,
): ReturnType<typeof tool> {
    // CP-ctx-080 I-1: the argument exists only on a host with the refresh seam.
    const refresh = ctx.refreshInstructions
    return tool({
        description: EXECUTE_MANAGEMENT_DESCRIPTION,
        args: {
            continuity: tool.schema
                .string()
                .optional()
                .describe(
                    "Optional addendum to your staged operations: corrections, clarifications or additions that reviewing your queue shows they need, and understanding from this management pass that the work ahead needs but your retained content and summaries do not state. Hold it to **Summary quality**; it stays in your context as part of this call.",
                ),
            ...(refresh
                ? { refreshInstructions: tool.schema.boolean().optional().describe(INSTRUCTION_REFRESH_DESCRIPTION) }
                : {}),
        },
        async execute(args, toolCtx) {
            const { client, config } = ctx
            const sessionId = toolCtx.sessionID
            const logger = ctx.logger.forSession(sessionId)
            const state = ctx.getState(sessionId)
            // I-3: one awaited call, only when the agent asks, after the queue applies or with an empty queue.
            // Never automatic: overflow's tier 0, projection and phase exit do not come through here.
            const requested = refresh !== undefined && args?.refreshInstructions === true
            const withRefresh = async (result: string) =>
                requested ? `${result}\n\n${INSTRUCTION_REFRESH_LINES[await refresh!(sessionId)]}` : result

            if (!state.contextAwareness.managementPhaseActive) {
                throw new Error(PHASE_GATE_REFUSAL)
            }

            if (readStagingSibling) {
                toolCtx.abort.throwIfAborted()
                const generation = state.planGeneration
                let mixed: boolean | undefined
                try {
                    mixed = await readStagingSibling(sessionId, toolCtx.messageID, invocationCallId(toolCtx))
                } catch {
                    // Unknown is not permission to execute. Do not expose row data or the host error.
                }
                toolCtx.abort.throwIfAborted()
                const current = ctx.getState(sessionId)
                if (!current.contextAwareness.managementPhaseActive) throw new Error(PHASE_GATE_REFUSAL)
                if (mixed === undefined) {
                    logger.warn("ICM could not verify the execute-management response", { assistantMessageID: toolCtx.messageID })
                    throw new Error(RESPONSE_UNVERIFIED)
                }
                if (mixed) throw new Error(MIXED_RESPONSE_REFUSAL)
                // Closing a phase rests the plan (even if empty). Do not spend new authority after an await.
                if (current !== state || current.planGeneration !== generation) throw new Error(STATE_CHANGED_DURING_READ)
            }

            if (state.stagedOps.length === 0) {
                const policy = ensureEnrolledContextAwarenessPolicy(
                    state,
                    config.contextAwareness,
                    (message, details) => logger.warn(message, details),
                )
                if (
                    state.resolvedMode === "compact" &&
                    policy &&
                    capacityThresholdHolds(
                        resolveCapacityThreshold(state, policy),
                        state.contextAwareness.lastTokenCount,
                        state.contextAwareness.usableCapacity,
                    ) === false
                ) {
                    closeEmptyCompactPhase(state)
                    markPersistPending(state, "compact-empty-execute-close")
                    return withRefresh("Queue is empty — management phase closed.")
                }
                return withRefresh("Queue is empty — nothing to execute.")
            }

            if (state.ordinaryCounterEpoch === null) {
                throw new Error("Ordinary counter epoch is not established; queue retained.")
            }
            if (state.ordinaryReadingIdentity === null) {
                throw new Error(
                    "Accepted ordinary reading identity is not validated in this process; queue retained.",
                )
            }
            if (hasKnownOwningRequestMismatch(state, toolCtx.messageID)) {
                throw new Error(
                    "Current request and accepted ordinary reading use different model identities; queue retained.",
                )
            }
            if (hasStaleOrdinaryEpochOperation(state)) throw new Error(STALE_EPOCH_REFUSAL)

            state.lastManagementSucceeded = false
            // F-6 — a degrade is DECIDED inside `prepare` but only becomes a real capability
            // loss once the batch installs. If the attempt fails afterwards (persist, or any
            // bind-stage throw) nothing was applied, so the operator warning noted on the way
            // in must be withdrawn: a degrade that never landed is not a degrade. The debug
            // WARN is deliberately NOT withdrawn — it records an attempt that genuinely
            // happened, which is what a field diagnosis wants to see.
            //
            // D-11 (fu1) — this attempt's own notes are HELD OUT of the shared counter until Core
            // accepts its commit, instead of a mark taken here and restored absolutely on failure.
            // The restore was a lost-update resting on the premise that no other site increments
            // or drains while this window is open; that premise does not hold. Core's hook wrapper
            // (`acf/context/invoke.ts`, `Effect.timeoutOption`) stops waiting on an over-budget
            // hook without cancelling ICM's promise, so a late preRender's floor observation can
            // still add an accepted batch's degrades (`host/v2/floor.ts`), and a late `prepared`
            // can still drain (`request-driver.ts`), while this session's next tool call runs. The
            // two incrementers (`noteCommitDegraded` at CB-3, and inside `bindPreparedQueue`) run in
            // `prepare`'s synchronous section, so the difference across that section is exactly
            // this attempt's notes: they move out at its end, return on an accepted commit or any
            // failure that is not a typed refusal, and are dropped only on a refusal (which proves Core
            // wrote nothing). Under the old premise the counter is the same at every
            // point a drain could read it; without it, other writers' increments survive and an
            // unlanded degrade is never reported.
            let unlandedDegrades = 0
            const withdrawUnlandedDegrade = (): void => {
                unlandedDegrades = 0
            }
            try {
                // The raw view is read INSIDE the lane (`prepare` below), through the records
                // bridge's fresh policy view, so bind's raw index and its CB-3 resolution come
                // from a reading taken under exclusion.
                let policyView: Awaited<ReturnType<ManageToolContext["readPolicyView"]>> | undefined
                let messages: WithParts[] = []
                let owner: WithParts | null = null
                const requireOwningCurrency = (): void => {
                    if (!owningRequestMatchesReading(state, toolCtx.messageID, owner)) {
                        throw new Error(
                            "Current request and accepted ordinary reading use different model identities; queue retained.",
                        )
                    }
                    if (hasStaleOrdinaryEpochOperation(state)) throw new Error(STALE_EPOCH_REFUSAL)
                }

                // CP-038 §2.14 / DD-61 `required` half — ML-3 COMPLETE: prepare → persist →
                // install, all inside the session's exclusive critical section. CP-052 BIR-1
                // adds a queue-specific fence around this explicit interval: host-dispatched
                // staging does not use the lane, so its synchronous commit must reject while
                // this execute is waiting for the lane or persisting its detached candidate.
                //
                // All three ML-3 properties now hold:
                //   · exclusion — one lane turn spans the persist `await`, so a concurrent
                //     `icm-cmd promote` on the same assistant message cannot land between the
                //     write and the install and be erased after the agent was told it succeeded;
                //   · atomic application — `prepareStagedQueue` computes the whole candidate
                //     before any mutation, so a failure applies NOTHING (§4.7 obligation 3);
                //   · ORDERING — the Core commit (`commitPolicyGraph`) happens BEFORE the live
                //     mutation, so "did not persist ⇒ did not apply" is TRUE.
                //
                // Committing "the state as it will be" needs a candidate. That candidate is a
                // PROJECTION used for the commit (§6.1 `candidateState`) — deliberately NOT an
                // object swapped into the session map. §14's required-half spec names the
                // whole-object reference swap as the HAZARD MODEL it is guarding against, not as
                // the install mechanism; in-place mutation inside the exclusive section after a
                // successful persist satisfies ML-3 exactly. A real swap would also be unsound
                // here: `getState` returns the owner's live policy reference, which callers —
                // including this function, below — hold across the await.
                // CP-036 §4.2 — capacity-evidence inputs, captured BEFORE any mutation and
                // hoisted here deliberately: `prepare` and `install` are sibling callbacks that
                // must reach the SAME verdict, and the persisted candidate is built from the
                // former while live state is written by the latter. Computing it in each place
                // would let the two disagree — the same failure mode the threaded `now` avoids.
                //
                // A null policy means thresholds are unavailable; `managementPhaseThreshold: 0`
                // then disqualifies the threshold branch by §4.2's own `> 0` guard, leaving
                // capacity/overflow-origin qualification intact. Fail-quiet, not fail-open.
                const evidencePolicy = ensureEnrolledContextAwarenessPolicy(
                    state,
                    config.contextAwareness,
                    (message, details) => logger.warn(message, details),
                )
                const evidenceCapture: PreApplyEvidenceCapture = capturePreApplyEvidence(
                    state,
                    evidencePolicy?.thresholds.managementPhase ?? 0,
                    "explicit",
                    evidencePolicy ? resolveCapacityThreshold(state, evidencePolicy) : undefined,
                )

                const durableMutation = {
                    prepare: async (): Promise<ExplicitQueueCandidate> => {
                        try { policyView = await ctx.readPolicyView(sessionId) }
                        catch (error) {
                            if (error instanceof CorePreInstallRefusal) throw error
                            throw new CorePreInstallRefusal(`ICM policy read failed before execution: ${String(error)}`)
                        }
                        messages = policyView.rawMessages
                        owner = messages.find((message) => message.info.id === toolCtx.messageID) ?? null
                        // The lane/fetch awaits may admit auxiliary hooks or a new reading. Recheck
                        // the SAME invocation's evidence before allocating/preparing any candidate.
                        requireOwningCurrency()
                        // D-11: no await from here to this section's return or catch.
                        const degradeBase = state.pendingDegradeWarnings
                        const now = Date.now()
                        const currentSnapshot = policyReadSnapshot(state, messages, policyView.snapshot)
                        const compressionOmittedMessageIds = currentSnapshot.view.omittedMessageIds
                        // CP-037 B-1F — the apply-time valuation of any message withheld by
                        // current-turn exclusion, so this path's accounting is restated from
                        // what actually applies rather than inherited from what was staged.
                        const prepared = prepareStagedQueue(
                            state,
                            messages,
                            logger,
                            measureMessageTokensFor(state, compressionOmittedMessageIds),
                            currentSnapshot,
                        )
                        // RULING 2 — every bind-stage throw settles §4.7 obligation 3 before
                        // it propagates. The sources are `resolveAuthoredKey`,
                        // `bindPreparedQueue` (including `UnboundDraftError` and, since
                        // G-02, a much wider set of `CompressionGraphError`s),
                        // `prepareDegradedCommitCandidate`, and `projectPostInstallState`.
                        // All four sit AFTER `prepareStagedQueue`'s own try block, so they
                        // previously reached only the outer catch — which settled two of
                        // the obligation's five acts and left the phase able to close over
                        // a still-staged queue.
                        //
                        // Scoped to `prepare` rather than raised to the outer catch on
                        // purpose: the outer catch also spans `sendExecuteNotification`,
                        // which runs AFTER a successful install, and settling a failed
                        // attempt there would contradict the install that just succeeded.
                        try {
                            // CB-3 — the explicit execute-management commit boundary. The
                            // authored key IS the resolved unique part: `resolveAuthoredKey`
                            // scans within `toolCtx.messageID`, narrows by the invocation's
                            // runtime `callID` when supplied, otherwise uses the name-only
                            // fallback, and fails closed when that scan has 0/≥2 candidates.
                            // Deriving the boundary from it keeps ONE resolver, so the commit and
                            // authored position cannot disagree about which part authored this batch.
                            const invokingCallId = invocationCallId(toolCtx)
                            const authoredKey = resolveAuthoredKey(
                                messages,
                                toolCtx.messageID,
                                "execute-management",
                                invokingCallId,
                            )
                            if (!authoredKey) {
                                // CB-3's fail-closed scopes to the BOUNDARY, not to the execute
                                // (§2.4, §4.2, §14). When boundary identity remains unresolved,
                                // the queue applies and commits NO journal records; it does not
                                // refuse the agent's execute. Fabricating a boundary would be the
                                // real defect — CB-2 makes it what every revision in a commit
                                // shares, so an invented one yields revisions no survival check
                                // (RJ-2) could ever evaluate. Committing none instead degrades this
                                // batch to what CJ-8's legacy bridge already represents, PROVIDED
                                // its consumed edges are still recorded: `buildDegradedRecords`
                                // writes a `legacy-compress` record per created block, or replay
                                // would resurrect a consumed predecessor (F-1).
                                //
                                // This was authored as a DEVIATION from a §14 that read an
                                // unresolved boundary as failing the whole execute. It is no
                                // longer one: §14 and §2.4 now state this contract, so the
                                // comment no longer claims to depart from them. F-4 closes it
                                // end to end, for both unresolved entrances, in
                                // `tests/tool-staging.test.ts` (the execute-tool harness).
                                noteCommitDegraded(state, logger, {
                                    path: "execute-management",
                                    reason: "no unique execute-management part in the authoring message (CB-3)",
                                    messageId: toolCtx.messageID,
                                })
                            } else {
                                // F-5's first two preconditions, observed. `resolveAuthoredKey`
                                // needs the authoring part to carry an `id`; same-tool multiplicity
                                // also needs the invocation's runtime `callID` so the exact scan can
                                // identify this part. If the host omits `id`, this line never appears
                                // and EVERY commit degrades. If it omits `callID`, `keyedBy` exposes
                                // the name-only fallback, which degrades only when that scan is not
                                // unique. The field reading distinguishes all three worlds.
                                logger.debug("Commit boundary resolved", {
                                    path: "execute-management",
                                    messageId: authoredKey.messageId,
                                    partId: authoredKey.partId,
                                    callId: authoredKey.callId,
                                    keyedBy:
                                        invokingCallId === undefined
                                            ? "tool-scan"
                                            : "invocation-callID",
                                })
                            }
                            // CP-ctx-058 §5.3 step 4 — built once and carried on the candidate so
                            // the binder, the live install and the persisted projection share
                            // one denomination rather than three literals that happen to agree.
                            const valuation: RealSummaryValuation = {
                                countSummaryTokens: (summary: string) =>
                                    countBody(activeOrdinaryCounter(state), summary),
                                // ONE valuer for this application, shared by the binder and the
                                // degraded arm. It resolves its snapshot and counter pair once,
                                // so the two routes cannot price the same occurrence against
                                // different views.
                                valueCertifiedSiblings: createCertifiedSiblingValuer(
                                    state,
                                    messages,
                                ),
                            }
                            const bound = authoredKey
                                ? bindPreparedQueue({
                                      state,
                                      messages,
                                      prepared,
                                      currency: resolveQueueCurrencyIdentity(
                                          state,
                                          config,
                                          messages,
                                      ),
                                      commitBoundary: toolCallBoundaryFromKey(authoredKey),
                                      countSummaryTokens: valuation.countSummaryTokens,
                                      valueCertifiedSiblings: valuation.valueCertifiedSiblings,
                                      path: "execute-management",
                                      logger,
                                  })
                                : null
                            const commitPrepared = prepareDegradedCommitCandidate(
                                state,
                                prepared,
                                bound,
                            )
                            // CP-ctx-058 §5.3 step 4 — VALUED ONCE, HERE, and read by both
                            // installs below. This is the whole of b2's persistence parity: the
                            // projection's install and the live install used to each re-invoke
                            // `valuation`, so the bytes `persist` wrote and the bytes live state
                            // held were two independent evaluations of the same counter. Computing
                            // the record before either means a counter that fails on one
                            // invocation can no longer make them disagree — it fails once, for
                            // both, and §5.4's all-or-nothing arm reports the plan on both.
                            const guardedEffects = guardQueueApplication(
                                state,
                                commitPrepared,
                                valueQueueApplication(commitPrepared, bound, valuation, logger),
                                messages,
                                bound,
                            )
                            const projected = projectPostInstallState(
                                state,
                                commitPrepared,
                                bound,
                                now,
                                evidenceCapture,
                                config,
                                messages,
                                guardedEffects,
                            )
                            const effects = prepareApplicationBaseline(
                                guardedEffects,
                                projected,
                                messages,
                            )
                            unlandedDegrades = state.pendingDegradeWarnings - degradeBase
                            state.pendingDegradeWarnings = degradeBase
                            return {
                                authorCallID: authoredKey?.callId ?? invokingCallId,
                                now,
                                prepared: commitPrepared,
                                bound,
                                effects,
                                projected,
                            }
                        } catch (error) {
                            // Synchronous with the notes, so this restores exactly this attempt's.
                            state.pendingDegradeWarnings = degradeBase
                            // CP-ctx-058 L10d — THE INTERNALS' NEW HOME, at the boundary where
                            // the agent actually receives this error. `message` is now a plain
                            // instruction the agent can act on; the exact diagnosis — which
                            // sibling, which form, which guard refused — is recorded here for
                            // the operator, who is the reader who can act on THAT.
                            //
                            // Read structurally rather than by importing the error class: any
                            // commit-stage error that carries a `detail` is captured the same
                            // way, so a later guard adopting the same split needs no edit here.
                            const detail = (error as { detail?: unknown } | null)?.detail
                            if (typeof detail === "string") {
                                logger.warn("Management commit refused", {
                                    detail,
                                    toldTheAgent: (error as Error)?.message,
                                })
                            }
                            settleFailedManagementAttempt(state, logger, {
                                stage: "commit",
                                error,
                            })
                            throw error
                        }
                    },
                    persist: async (candidate: ExplicitQueueCandidate) => {
                        const { projected, effects, authorCallID } = candidate
                        // Core commits the projected graph before anything installs; a refusal
                        // throws `CorePreInstallRefusal`, so nothing below it runs.
                        const committed = await ctx.commitPolicyGraph({ sessionID: sessionId, projected, effects,
                            authorMessageID: toolCtx.messageID, callID: authorCallID ?? "", basis: policyView?.basis })
                        // The v2 accounting kernel valued the application Core ACCEPTED. `install` reads
                        // `candidate.effects` after this returns, so the live state and the report carry
                        // that valuation, not the prepared one. A void result leaves the prepared effects.
                        if (committed) { candidate.effects = committed.effects; candidate.accepted = committed }
                        // Core accepted the commit: the degrade has landed (D-11).
                        state.pendingDegradeWarnings += unlandedDegrades
                        unlandedDegrades = 0
                    },
                    install: ({ prepared, bound, now, effects, accepted }: ExplicitQueueCandidate) => {
                        accepted?.beforeInstall?.()
                        // CP-037 B-1F — `effectiveOps`, and Gate C re-audit 4 moved WHERE it
                        // matters. This used to be load-bearing because the degrade branch
                        // subtracted subsumed intents at this seam, so the disposition had to
                        // describe what APPLIED. That subtraction is gone: every candidate
                        // quantity is now derived by `countedContributions` over the effective
                        // set inside `computeQueueApplication`, so the effective-set discipline
                        // lives at the producer rather than here. Passing `effectiveOps` stays
                        // correct — an intent swallowed by a compress that was itself dropped is
                        // not subsumed — and it is the same array that producer read.
                        const applied = withBoundEffects(
                            installStagedQueue(state, prepared, bound, effects, logger),
                            effects,
                        )
                        // CP-ctx-058 §5.3 step 4 — the label now travels on the result. The
                        // `bound ? "V3-bound-real" : "V2-staged-placeholder"` argument removed
                        // here was a proxy that can no longer answer the question: an unbound
                        // application reports committed bytes when its valuation succeeds.
                        logQueueExecuted(logger, applied)
                        // Preserve Tier-3's pre-CP caller semantics: explicit execute is the only
                        // queue application path that records a successful management-tool result
                        // here. Overflow application supplies A and resolves R, but is not agent
                        // tool success.
                        state.lastManagementSucceeded = true
                        // `now` is threaded from prepare so the persisted snapshot and live state
                        // carry the SAME timestamp — a second Date.now() here would make the
                        // projection unfaithful in a way no type could catch.
                        state.contextAwareness.lastManagementTimestamp = now
                        // CP-036 §4.2 — capacity evidence, at the apply boundary. The candidate
                        // in `projectPostInstallState` sets the same field from the same capture
                        // and the same `applied.opCount`, so persist-before-install covers the
                        // evidence too: a failed persist installs nothing and records nothing.
                        if (qualifiesForCapacityEvidence(evidenceCapture, applied.opCount)) {
                            state.capacityManagementOccurred = true
                        }
                        // CP-036 §6.1/§6.3 — completion SITE (a) on the explicit path.
                        //
                        // The verdict is computed HERE, before `armCumulativeBaseline` writes
                        // the post-apply estimate into `lastTokenCount`: the test needs the
                        // estimate, and reading it back after arming would work today but
                        // would silently depend on arming's writeback continuing to be the
                        // same value. `projectPostInstallState` runs the identical call over
                        // the same capture, the same `applied.opCount` and the same pre-apply
                        // `lastTokenCount`, so the candidate and the live install cannot
                        // disagree about whether this apply completed the reset.
                        const completesReset = qualifiesForResetCompletion(
                            evidenceCapture,
                            applied.opCount,
                            postApplyThresholdPct(
                                state,
                                postApplyTokenEstimate(
                                    state,
                                    applied.totalDelta,
                                    applied.removalGuard,
                                ),
                            ),
                            postApplyTokenEstimate(
                                state,
                                applied.totalDelta,
                                applied.removalGuard,
                            ),
                        )
                        if (evidenceCapture.wasResetActive && applied.opCount > 0) {
                            // §5.1 item 4 / §6.3 — the FIRST reset apply releases the held
                            // pre-reset baseline and its validation flag. The baseline itself
                            // is superseded by the arming below (never nulled, so the paired
                            // `overflowReasoningCarry` is carried through untouched and
                            // recaptured at `post-management-baseline.ts:145`); the flag has
                            // no other owner on this path. Process-local, so it is
                            // deliberately absent from the persisted candidate.
                            state.postManagementBaselineNeedsValidation = false
                        }
                        // CP-037 B-1F — never arm for nothing. `qualifiesForCapacityEvidence`
                        // and `qualifiesForResetCompletion` already refuse at `opCount <= 0`;
                        // the baseline had no such gate, so an application whose every
                        // operation was dropped by current-turn exclusion would arm a sticky
                        // hold over a zero delta — anchoring the reported count to an apply
                        // that removed nothing and suppressing genuine readings until release.
                        // Gated identically in `projectPostInstallState`, because the persisted
                        // candidate and the live install must not disagree about the baseline.
                        // CP-ctx-094 C-5: what the arming below credits the count with, for the operator's receipt. v2's
                        // valuation states it with the adjustment it installs (`creditedRelief`), whose own pre/post pair
                        // partitions the RAW total; the v1-shaped install's guard pair is its credit; with no guard, the raw
                        // total comes off a count that exists (`postApplyTokenEstimate`); with no count nothing is credited.
                        const credited = applied.opCount <= 0 ? undefined
                            : applied.creditedRelief !== undefined ? applied.creditedRelief
                            : applied.removalGuard ? applied.removalGuard.preDelta + applied.removalGuard.postDelta
                            : state.contextAwareness.lastTokenCount !== null ? applied.totalDelta : undefined
                        const { creditedRelief: _installed, ...rest } = applied
                        const receipt: ApplyStagedQueueResult = credited === undefined ? rest : { ...rest, creditedRelief: credited }
                        const approx =
                            applied.opCount > 0
                                ? armCumulativeBaseline(
                                      state,
                                      config,
                                      messages,
                                      applied.totalDelta,
                                      applied.removalGuard,
                                  )
                                : null
                        // §6.3 — never set for a completed reset. `exitManagementPhase` would
                        // clear it a moment later anyway; the gate states the contract at the
                        // assignment rather than resting on a downstream clear.
                        if (!completesReset) {
                            state.executeCompletedPendingExit = true
                        }
                        // Last, so §6.6's tuple is pinned after every generic assignment above.
                        if (completesReset) {
                            completeAppliedReset(state, now)
                        }
                        // CP-ctx-099 r3 M03: an accepted commit whose queue all dropped is not the predicted application.
                        accepted?.installed?.({ opCount: applied.opCount })
                        return { applied: receipt, approx, completedReset: completesReset }
                    },
                    abandon: ({ accepted }: ExplicitQueueCandidate) => accepted?.abandon?.(),
                }
                // CP-ctx-094 C-2 (Sean's DD-1): bound here, synchronously before the application below begins, to the policy
                // it applies to and this response's row, so it takes only what was settled before; never fails the tool.
                let withdrawStale: (() => Promise<void>) | undefined
                try { withdrawStale = ctx.bindStaleStatus?.(sessionId, state, toolCtx.messageID) } catch (error) {
                    logger.warn("ICM stale status withdrawal failed; the applied queue is unaffected", { error: String(error) })
                }
                const { applied, approx, completedReset } =
                    await runWithExplicitQueueApplicationFence(state, () =>
                        runDurableMutation(sessionId, durableMutation),
                    )
                // The status ICM stored while preparing this response describes the context before this application.
                // Withdraw it while it still waits, before this tool returns and so before Core's next step boundary can
                // show it. Only after an application that applied something; never fails the tool.
                if (applied.opCount > 0 && withdrawStale)
                    await withdrawStale().catch((error) =>
                        logger.warn("ICM stale status withdrawal failed; the applied queue is unaffected", { error: String(error) }))
                // I-3: after the accepted commit and install, before the operator's notification. An application
                // whose every operation was dropped applied nothing, so it makes no call (CP-ctx-080 I2).
                const refreshed =
                    requested && applied.opCount > 0 ? INSTRUCTION_REFRESH_LINES[await refresh!(sessionId)] : undefined

                await sendExecuteNotification(
                    client,
                    logger,
                    config,
                    state,
                    sessionId,
                    applied,
                    getCurrentParams(state, messages, logger),
                    completedReset,
                    continuityTokenCount(state, args?.continuity, logger),
                )

                // `approx` is deliberately still COMPUTED above and still carried in the
                // durable-mutation result shape — only its rendering stops. The call to
                // `armCumulativeBaseline` arms the post-management sticky baseline, and
                // `execute-management` is its SOLE arming path (overflow preflight deliberately
                // does not arm). Removing the call to tidy an unused binding would change
                // behaviour well outside this CP's scope; §7 T-10 pins the call.
                const result = buildExecuteResult(applied, completedReset)
                return refreshed === undefined ? result : `${result}\n\n${refreshed}`
            } catch (error) {
                // RULING 4 — a persist failure settles §4.7 obligation 3 in FULL, through the
                // same single-homed transition every other failure site uses. It is a failed
                // attempt like any other: ML-3 puts the Core commit strictly BEFORE the
                // install, so `CorePreInstallRefusal` proves nothing was applied and the
                // queue is retained whole. Left on the two-field subset it previously had,
                // `cooldownPending`, `lastExitTier`, `stepsSinceManagement` and the turn
                // boundary stayed unreset — and the phase could then close on Tier 2 or Tier 3
                // over a still-staged queue, which is discarded whole at phase close.
                //
                // Discriminated by the TYPED error rather than settled for everything this
                // catch sees, and that narrowness is the point: this block also spans
                // `sendExecuteNotification`, which runs AFTER a successful install. Settling a
                // failed attempt there would contradict the install that just succeeded —
                // marking retry and forcing the phase open over work that actually landed. So
                // only the error whose type proves pre-install failure takes the full path;
                // everything else keeps the prior behaviour until its own disposition is
                // established.
                if (error instanceof CorePreInstallRefusal) {
                    logger.warn("Management commit refused", { detail: error.detail, toldTheAgent: error.message })
                    withdrawUnlandedDegrade()
                    settleFailedManagementAttempt(state, logger, { stage: "persist", error })
                } else {
                    // D-11: only a typed refusal proves Core wrote nothing. Any other failure may follow an
                    // accepted commit (the bridge throws after Core accepts when normalization is unsettled),
                    // so the attempt's held degrades land, as the shared counter kept them before D-11.
                    state.pendingDegradeWarnings += unlandedDegrades
                    unlandedDegrades = 0
                    state.lastManagementSucceeded = false
                    state.turnHasUnresolvedManagementRetry = true
                    // F-79: Core accepted this queue's commit and the install threw, so its operations
                    // ARE durably applied; kept, they would re-apply after the settle step reloads
                    // from Core. v1 clears the queue with its sidecar reload (V hooks.ts:2684-2688).
                    if (error instanceof LaneInstallError) clearStagedOps(state)
                }
                throw error
            }
        },
    })
}

/**
 * §6.1 "Real-ID effects are authoritative … never the placeholder estimate."
 *
 * Execute result text, stats, the sticky baseline and overflow re-projection must consume
 * the BOUND effects. The staged estimate values every compress summary through
 * `PLACEHOLDER_BLOCK_ID_FOR_STAGED_TOKEN_ESTIMATE` (999999, `compress.ts:35`) while the
 * committed bytes carry the real block ID, so reporting the prepared candidate's numbers
 * would report a total the commit did not produce.
 *
 * ⚠ THE LINE-ITEM REWRITE HAS MOVED UPSTREAM (CP-ctx-058 §5.3 step 4). `installStagedQueue` now
 * corrects compress `afterTokens`/`plannedDelta` from the applied record on BOTH routes, so this
 * function no longer touches `perOpSummaries`. It previously did so for the bound route only,
 * which is exactly why a DEGRADED execute reported a compress at the placeholder summary it
 * carried rather than the bytes it stored.
 *
 * ⚠ CORRECTED CLAIM — the sixth of this family, and the last. This docblock used to end: "Falls
 * through unchanged when nothing was bound: the degrade path … and the prepared candidate's
 * numbers remain the truthful account of what was applied." The fall-through is real; the reason
 * given for it was false, in the same way the five homes L5b-i(b1) corrected were false. A
 * degraded apply commits real summary bytes, so the candidate's placeholder figures were never
 * the truthful account of it. What makes the fall-through correct NOW is different and stronger:
 * the record the installer already applied IS the truthful account, on either route.
 *
 * WHAT REMAINS HERE IS ONE SUBSTITUTION, and it is retained rather than earned: the bound
 * route's `finalSignedDelta` and the record's anchor-partitioned `totalDelta` are equal by
 * construction (pinned by `cp058-l5b-bound-real-preflight`'s cross-arm case), so this normalizes
 * two equal numbers. It is kept because the degraded-identity contract below is still a live
 * guard against F-25's reintroduction; retiring the seam belongs with L6's twin removal, where
 * its tests' duties can be re-homed deliberately rather than as a side effect of this landing.
 */
export function withBoundEffects(
    applied: ApplyStagedQueueResult,
    effects: AppliedEffectsRecord,
): ApplyStagedQueueResult {
    if (effects.representation !== "bound-real") {
        // Gate C re-audit 4 — THIS SUBTRACTION IS GONE, and its removal is the point rather than
        // a simplification. F-25 originally corrected the degraded total here because the
        // candidate summed every operation unconditionally. That was a LATE compensating
        // subtraction in a separate arithmetic home, and re-audit 4 measured exactly what such
        // homes leave behind: it corrected `totalDelta` only, so the candidate's
        // pre/post-anchor partitions and its credit still carried the covered operation —
        // v1's `applyQueueOnOverflowPreflight` (since removed from the 3.x line) consumed those
        // unreduced V2 deltas (99,371 against a
        // correct 99,483) and the degraded install persisted 629 credit where 517 was owed.
        //
        // `computeQueueApplication` now derives every candidate quantity from
        // `countedContributions`, the one authoritative per-target derivation the bound compiler
        // also reads. Correcting again here would double-subtract the very operations that
        // producer already excluded.
        return applied
    }
    return {
        ...applied,
        totalDelta: effects.totalDelta,
    }
}

/**
 * §6.1's `candidateState`: what live state WILL be once this queue installs.
 *
 * Faithfulness is STRUCTURAL, not remembered. Rather than enumerate the fields install
 * writes — exactly the coupling that produced the CP-046 provenance-pair regression in
 * 1e-ii — this runs the SAME `installStagedQueue` the live path runs, over shallow-cloned
 * containers. A field added to install lands in the projection automatically.
 *
 * Only the COMMITTED subset must be faithful. v1's sidecar save read the canonical
 * `outputAuthority`, region `manage` stores, `stats`, and `contextAwareness` (timestamp +
 * baseline); v2's records bridge commits the graph, the region stores and `stats`
 * (`host/v2/records/tool-bridge.ts`). `managementActivityGeneration`, `stagedOps`,
 * `phaseHadManagementTool` and the retry flag are process-local (QF-3); they are cloned
 * only so this throwaway run cannot touch live state, not because they are persisted.
 *
 * `manage.revisions`/`compressJournal` are RETIRED — migration-carrier shapes now, not live
 * SessionState fields. Under v7 the persisted subset named above is `outputAuthority` itself,
 * and `installBoundCommit` sets it by WHOLE-OBJECT ASSIGNMENT (`state.outputAuthority =
 * bound.outputAuthority`), never by appending into the object this clone copied — so the clone
 * remains faithful for the same reason a v4 append-only journal would have been: nothing here
 * can write through to it. (This block formerly called the v4 pair "process-local too while
 * `PERSISTED_VERSION` is 3", which inverted the contract it exists to state; that history no
 * longer applies to a field that does not exist.) The still-live `manage.regionRevisions`/
 * `manage.regionEvidence` region stores are written by the same function under the same
 * immutability contract, but NOT by the same rule: `regionRevisions` is APPENDED to (a fresh
 * array per key), while `regionEvidence` is an UPSERT — a region has one identity, re-derived
 * from fresh raw at every commit that touches it, so the latest witness replaces the stored one
 * rather than accumulating beside it (`staged-queue.ts#installBoundCommit`).
 *
 * `now` is threaded in rather than read here so the persisted bytes and the live state
 * carry the same timestamp.
 */
export function projectPostInstallState(
    state: SessionState,
    prepared: CommitReadyQueueApplication,
    bound: BoundCommit | null,
    // `now` and `evidenceCapture` are both captured BEFORE mutation and threaded in, so the
    // persisted candidate and the live install carry identical values. Kept adjacent because
    // they share that property and the same failure mode if recomputed here.
    now: number,
    evidenceCapture: PreApplyEvidenceCapture,
    config: ManageToolContext["config"],
    messages: WithParts[],
    /**
     * CP-ctx-058 §5.3 step 4 — THE SAME RECORD THE LIVE INSTALL READS, not a second valuation.
     *
     * The projection exists to produce faithful persistable bytes, so a projection denominated
     * differently from the live install would persist exactly the disagreement
     * persist-before-install exists to prevent. Passing a `RealSummaryValuation` here was not
     * enough to guarantee that: this install and the live one each evaluated it, so they agreed
     * only while the counter was deterministic. Measured under a counter failing on exactly one
     * invocation, the persisted legacy base was 19,485 against a live 19,486 — and reversing
     * which invocation failed reversed which side was wrong. Passing the RESULT removes the
     * second evaluation rather than hoping both succeed.
     *
     * ⚠ NOW REQUIRED (CP-ctx-058 §5.3 step 4, b2-ii). It was optional, and the superseded note
     * here justified that by letting "pre-existing direct callers that exercise projection shape
     * keep their current (staged-placeholder) disposition". That reasoning protected the wrong
     * thing. The hazard the optionality left open is not a second VALUATION — the fallback built
     * a valuation-free record, so no counter could run twice — it is DIVERGENCE: a caller that
     * omitted this argument persisted bytes denominated as the staged plan while the live install
     * applied the bound-real arm, which is precisely the disagreement persist-before-install
     * exists to prevent. A required parameter makes that unrepresentable, exactly as
     * `installStagedQueue`'s type narrowing did for the counter. Direct callers that want the
     * old disposition still get it, by passing `valueQueueApplication(prepared, bound)` — the
     * same record, now stated rather than defaulted.
     */
    effects: AppliedEffectsRecord,
    /** Observe the actual kernel result; no second install or inferred queue length. */
    appliedOpCount?: (count: number) => void,
): SessionState {
    const projected: SessionState = {
        ...state,
        ordinaryCounters: state.ordinaryCounters,
        manage: {
            ...state.manage,
            // CP-040 §3.5.2 — cloned for ISOLATION and for persisted-candidate fidelity, and the
            // difference is worth stating because the docblock above turns on it: the region
            // stores ARE persisted — `persistence.ts` publishes both beside the tool-output
            // stores, and the v6 decoder hard-requires them — so what this clone holds does
            // reach the sidecar. `installBoundCommit` appends revisions and upserts evidence
            // immutably exactly as it does to the two above, so a shallow clone is sufficient
            // here too.
            regionRevisions: { ...state.manage.regionRevisions },
            regionEvidence: { ...state.manage.regionEvidence },
        },
        outputAuthority: structuredClone(state.outputAuthority),
        stats: { ...state.stats },
        contextAwareness: { ...state.contextAwareness },
        stagedOps: [...state.stagedOps],
        stagedPrimaryTargets: new Set(state.stagedPrimaryTargets),
    }

    // Routed through the SAME bound effects the live install uses. The projection exists to
    // produce faithful persistable bytes, so a baseline armed here from the placeholder
    // estimate while live state armed from the bound total would persist a sticky baseline
    // that disagrees with the session it models — the exact class of divergence
    // persist-before-install exists to prevent.
    // One record for this projection's install and its result normalization, SUPPLIED BY THE
    // CALLER. The `?? valueQueueApplication(prepared, bound, undefined)` fallback that used to
    // stand here is gone with the optional parameter: it let a caller persist staged-placeholder
    // bytes beside a bound-real live install, and a defaulted disagreement is worse than a
    // compile error. Callers wanting that disposition now pass the record explicitly.
    const record = effects
    const applied = withBoundEffects(
        installStagedQueue(projected, prepared, bound, record),
        record,
    )
    projected.lastManagementSucceeded = true
    projected.contextAwareness.lastManagementTimestamp = now
    // CP-036 §4.2 — the evidence must be in the PERSISTED bytes, not written to live state
    // after the install. That is what makes "did not persist ⇒ did not apply" cover evidence
    // as well as the queue: on a persist failure nothing installs, so no evidence survives to
    // authorize a later reset. Same capture and same `applied.opCount` as the live install.
    if (qualifiesForCapacityEvidence(evidenceCapture, applied.opCount)) {
        projected.capacityManagementOccurred = true
    }
    // CP-036 §6.1 — and so must the COMPLETION, for the same reason and one more. Under ML-3
    // the sidecar is written BEFORE the live mutation, so a completion applied only to live
    // state would persist bytes claiming an applied queue with the reset still active, and the
    // completion would survive only to the next flush. §14.1 blocks exactly that ("its
    // snapshot precedes the live completion/tuple"). Folded here, "did not persist ⇒ did not
    // apply" covers the completion as well: a persist failure installs no completion, and the
    // reset stays active and truthfully repairable.
    //
    // Same capture, same `applied.opCount`, and the same pre-apply `lastTokenCount` the live
    // install will read — this runs in `prepare` and nothing between here and `install` moves
    // it — so the two sites cannot reach different verdicts.
    const completesReset = qualifiesForResetCompletion(
        evidenceCapture,
        applied.opCount,
        postApplyThresholdPct(
            projected,
            postApplyTokenEstimate(projected, applied.totalDelta, applied.removalGuard),
        ),
        postApplyTokenEstimate(projected, applied.totalDelta, applied.removalGuard),
    )
    // CP-037 B-1F — the same `opCount > 0` gate the live install applies. These two sites must
    // reach the same verdict or the persisted candidate would carry a baseline the session
    // never armed (or omit one it did), which is precisely the divergence persist-before-install
    // exists to prevent.
    if (applied.opCount > 0) {
        armCumulativeBaseline(projected, config, messages, applied.totalDelta, applied.removalGuard)
    }
    if (!completesReset) {
        projected.executeCompletedPendingExit = true
    }
    if (completesReset) {
        // `settleAppliedReset`, NOT `completeAppliedReset`. The full completion ends in
        // `exitManagementPhase`, which clears `promotedCallIds` and `manageableIdMap`, neither
        // of which this projection clones, so it would clear them on the LIVE session before
        // the persist that is supposed to gate the whole mutation. The settlement half writes
        // exactly the persisted subset; the only field
        // the candidate therefore misses is the `managementPhaseActive` DIAGNOSTIC, which
        // `snapshotPersistedSessionState` documents as written-but-never-read-back and which
        // readers are told to take from live state. Stated rather than left implicit, because
        // §14.1 treats an undisclosed extension of the apply candidate as a blocker.
        settleAppliedReset(projected, now)
    }
    appliedOpCount?.(applied.opCount)
    return projected
}

/**
 * The one prepared application's occupancy, including priced growth. Historical direct
 * callers without an adjustment keep their own nominal base-minus-delta arithmetic.
 *
 * One definition, two consumers: the sticky baseline arms from it, and CP-036 §6.1's
 * completion test measures it against the management threshold. They must be the same number
 * or the phase could close on a figure the baseline never reported.
 *
 * `null` when no count has been established; callers decide what that means for them.
 */
function postApplyTokenEstimate(
    state: SessionState,
    totalDelta: number,
    adjustment?: RemovalAdjustment,
): number | null {
    const lastTokens = state.contextAwareness.lastTokenCount
    return adjustment ? adjustment.count : lastTokens === null ? null : lastTokens - totalDelta
}

function armCumulativeBaseline(
    state: SessionState,
    config: ManageToolContext["config"],
    messages: WithParts[],
    totalDelta: number,
    adjustment?: RemovalAdjustment,
): { approxNewPct: number; remaining: number } | null {
    const approxNewTokens = postApplyTokenEstimate(state, totalDelta, adjustment)
    const displayCeiling = getDisplayCeiling(state)
    if (approxNewTokens === null || displayCeiling <= 0) {
        return null
    }

    const approxNewPct = Math.round((approxNewTokens / displayCeiling) * 100)
    // CP-ctx-058 L6b — THE SECOND BASE IS GONE. This computed `currentLegacyPathCount(state)`,
    // threw "Management baseline has no legacy-path base" when the twin could not supply one, and
    // handed `max(0, legacyBase - legacyTotalDelta)` to the baseline as an independent legacy
    // count. The baseline is now armed in the one selected currency; `postApplyTokenEstimate`
    // above is that base, applied to the same `totalDelta` the install committed.
    armPostManagementBaseline(state, messages, approxNewTokens, approxNewPct, adjustment)

    const boundary = getEffectiveInputBoundary(state, config) ?? state.modelContextLimit ?? displayCeiling
    return { approxNewPct, remaining: Math.max(0, boundary - approxNewTokens) }
}

/**
 * The approximate size of the call's `continuity` addendum, for the OPERATOR's execute report only.
 *
 * The user asked for it (2026-10-09): the addendum stays in context as part of this call, so the
 * report states what it adds beside the queue's net change. The agent-facing result does not
 * carry it — the agent wrote the text and holds it (CP-ctx-060 BLOCK 27's rule for that result).
 *
 * Counted with the session's selected body counter, the one the per-operation figures in the same
 * report use. `null` means "no line": an absent, empty or whitespace-only addendum, or a count that
 * failed. A failure must not throw — this runs after a successful install, inside the catch that
 * settles PRE-install failures, so a throw here would mark landed work as a failed attempt.
 */
export function continuityTokenCount(
    state: SessionState,
    continuity: unknown,
    logger: { warn(message: string, details?: Record<string, unknown>): void },
): number | null {
    if (typeof continuity !== "string" || continuity.trim() === "") return null
    try {
        return countBody(activeOrdinaryCounter(state), continuity)
    } catch (error) {
        logger.warn("Continuity token count unavailable; the execute report omits it", {
            error: error instanceof Error ? error.message : String(error),
        })
        return null
    }
}

function buildExecuteResult(applied: ApplyStagedQueueResult, completedReset: boolean): string {
    // CP-ctx-060 BLOCKS 27 + 18 — the result reduces to the ONE fact the agent cannot see: the
    // MEASURED outcome. Applied deltas can differ from planned, and the agent cannot observe the
    // transform. Everything else deleted here was something it already held — the per-tool split
    // restated the calls it authored and the tools it chose; the `Context:` line mirrored the
    // status readout in the status line's own format; `was ~N%` was a figure it held; and
    // `Session total managed` was a monotonic session counter attached to no decision the agent
    // makes (grounding §8.1 — utilization is an effect, never a goal). That figure is not lost:
    // `sendExecuteNotification` composes the operator's own copy at `ui/notification.ts:340`.
    //
    // Re-attesting atomicity was likewise dropped: `system.md:72` and the `execute-management`
    // description PROMISE it in advance, so restating it afterwards adds no proposition.
    //
    // The `?? 0` coalesce is INHERITED, not introduced. `formatGroupedExecutionLines` already
    // reduces these same two fields per tool group with the same coalesce, so a null
    // `beforeTokens` under-counts the before-total exactly as it does today; the aggregate adopts
    // that behaviour rather than defining a second rule.
    const before = applied.perOpSummaries.reduce((sum, s) => sum + (s.beforeTokens ?? 0), 0)
    const after = applied.perOpSummaries.reduce((sum, s) => sum + s.afterTokens, 0)
    const lines = [
        `Executed: ${applied.opCount} op${applied.opCount === 1 ? "" : "s"}, ~${formatTokenCountUi(before, false)} → ~${formatTokenCountUi(after, false)}.`,
    ]
    if (applied.removalGuard?.withheldCredit) lines.push("", REMOVAL_GUARD_QUALIFIER)
    if (completedReset) {
        // CP-036 §7.4. This is the ONLY in-model disclosure of a site-(a) completion: the
        // phase closed synchronously inside this call, so `cooldownPending` is already false
        // and `insertManagementContext`'s close notice never fires. Byte-exact per §13.1.
        lines.push(
            "",
            "In-session reset completed: the staged queue applied and reset elevation closed. Ordinary management authority resumes from the transformed context.",
        )
    }
    return lines.join("\n")
}
