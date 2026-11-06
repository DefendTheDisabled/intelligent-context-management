import { semanticToolInList } from "./host/tool-binding"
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
import { ensureEnrolledContextAwarenessPolicy } from "./config"
import { resolveOverflowCounterIdentity, resolveQueueCurrencyIdentity } from "./messages/overflow-protection"
import {
    applyRetainedOverflowContinuation,
    buildOverflowProjectionTransaction,
    resolveTransactionCounter,
} from "./messages/overflow-currency"
// CP-ctx-058 L5a fixes B1 — needed to tell "this route qualifies nothing" from "this route
// qualifies the legacy profile", which `resolvePreferred` deliberately does not distinguish.
import { LEGACY_BODY_PROFILE_ID } from "./accounting/legacy-body-counter"
import { computeJournalReconciliation } from "./messages/journal-reconciliation"
import {
    computeReconciliation,
    selectProviderReading,
    type ReconciliationDiagnostics,
} from "./messages/sync"
import { checkSession, setContextCount, getCapacityFigure, getCapacityThresholdPct } from "./state"
import {
    buildOrdinaryCounterEpoch,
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
import { resolveManagementCapabilities } from "./state/reset-eligibility"
import { markPersistPending } from "./state/persistence"
import { clearTurnBoundary } from "./state/phase-lifecycle"
import {
    recordAccumulationZeroing,
    recordPhaseZeroings,
    type PhaseZeroingEvents,
} from "./state/accumulation-zeroing"
import {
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
    applyContextUsageTransition(state, outcome.transition, {
        resetsAccumulation: outcome.diagnostics.resetsAccumulation,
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
 *     at the v2 overflow floor's tier-zero adoption (`host/v2/floor.ts`; v1's own tier zero,
 *     `applyQueueOnOverflowPreflight`, was removed from the 3.x line). It was exit-lifecycle
 *     state written by `inject.ts` until CP-036 removed that assignment (R-3/R-4/R-15). The
 *     PROHIBITION is unchanged and still load-bearing: writing it here, on every accounting
 *     step, would clobber the evidence that gates `icm-cmd reset` eligibility.
 *   - `postManagementBaselineNeedsValidation` — armed at restore and consumed/cleared by the
 *     first-use validation in `post-management-baseline.ts`, as PA-3 specifies. CP-036 §6.3
 *     added a writer in this file (v1's overflow tier zero released the held pre-reset
 *     baseline's flag on the first reset apply; that orchestrator was removed from the 3.x
 *     line), and `applyCurrencyMetadataOnly` below also clears it on a currency transition.
 *     So "never assigned in `hooks.ts`" — the premise this row originally rested on — is
 *     still untrue. The exclusion stands on the same ground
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

/** Pure rendering of ICM's system-prompt text, used by v2's context hook
 * (`host/v2/request-driver.ts`) and the cold-failure fallback (`host/v2/assembly.ts`).
 * It performs no sidecar restore or model-limit hydration; v1's system-hook wrapper
 * that did both was removed from the 3.x line. */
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
