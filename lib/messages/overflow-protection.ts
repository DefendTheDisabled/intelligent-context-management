import { capacityThresholdHolds, resolveCapacityThreshold } from "../compact-threshold"
import type { ServingModel } from "../request-context"
import { effectiveDelivery } from "../request-context"
import { replayedReasoningComponent, replayedReasoningComponentId, selectReplayedRequestModel } from "./replayed-reasoning"
import { candidateCommitSurvival, candidateOverflowRecoverable } from "../state/output-authority-candidate-render"
import { appliedCallInputRestorations, buildRawMessageIndex, deriveAppliedCallIndex } from "./active-representation"
import { computeOrderedPartIdsFingerprint } from "../state/fingerprints"
import type { ActiveOutput, ActiveRepresentationTable, CanonicalToolPart } from "../state/types"
import { REMOVAL_GUARD_QUALIFIER } from "../accounting/removal-guard"
import {
    resolveReachBackstopPct,
    type PluginConfig,
} from "../config"
import type {
    ContextCountBasis,
    CoveredProjectionPart,
    OverflowCounterIdentity,
    OverflowOutcome,
    OverflowProjectionTransaction,
    OverflowRecoveryTier,
    OverflowWarning,
    OverflowWithheldEntry,
    OverflowWithheldRegionEntry,
    QueueCurrencyIdentity,
    RawMessageIndex,
    SessionState,
    WithParts,
} from "../state"
// `currentLegacyPathCount` is NO LONGER IMPORTED: CP-ctx-058 L5a removed this module's only call,
// in `getProjectionBase`. The predicate itself survives for the consumers L6 owns (`execute.ts`'s
// explicit path, `sweep.ts`'s detached base) — it left the projection, not the codebase.
import { TASK_FOLD_LINE } from "./task-fold-line"
import {
    asyncRegionKey,
    asyncRegionTargetFor,
    isClassifiedAsyncCallback,
    type AsyncCallbackClassificationMap,
} from "./async-task-return"
import { isIgnoredUserMessage, isVisibleHostUserMessage } from "./utils"
import { anchorPartSide } from "../state/utils"
// ii-b-2 — the SAME form identity the informational basis uses to decide whether a cached amount
// may be reused. Reused rather than re-coined deliberately: "has this presented form changed?" is
// one question, and two answers to it drift. Acyclic — `informational-basis` imports only
// `node:crypto`, the state types, `ordinary-accounting` and `context-observation`, none of which
// reach this module.
import { presentedFormIdentity } from "./informational-basis"
import {
    appliedCallCountingFor,
    degradationLogFields,
    degradedBatchTokens,
    degradedTokens,
    recordDegradation,
    recordDroppedCandidate,
    resolveTransactionCounter,
    tryCount,
    tryCountBatch,
} from "./overflow-currency"
import type { Logger } from "../logger"
import {
    getDisplayCeiling,
    getEffectiveInputBoundary,
    getLastUserMessage,
    isMessageOutsideModelView,
} from "../shared-utils"
import {
    extractToolContent,
    hasTokenizedAssistantUsage,
    requiresFullCurrentViewProjection,
    observeAppliedCallFirstTransform,
    requiresAppliedCallFeatureOffCharge,
    resolveOverflowTokenCounter,
    type OverflowTokenCounter,
} from "../token-utils"
import { markPersistPending } from "../state/persistence"
import { recordAccumulationZeroing } from "../state/accumulation-zeroing"
import { hostToolView as storedHostToolView, configuredTool, semanticToolInList } from "../host/tool-binding"

export const TOOL_RESULT_OVERHEAD = 65
/**
 * The per-message framing allowance, and it is EXPORTED rather than copied.
 *
 * `estimatePostReadingGrowthForOverflow` adds `messageCount * PER_MESSAGE_OVERHEAD` outside its
 * degradation branch, and CP §6 row 3 names the same quantity "genuine removed-part overhead". The
 * projection-currency pricer (`priceDetailedProjectionView`, `projection-queue-valuation.ts`) needs exactly this number so that a
 * message removed WHOLE credits its framing in P, and a second definition of a framing constant is
 * the drift class this CP has closed at four separate addresses. One home, two readers.
 */
export const PER_MESSAGE_OVERHEAD = 4
const FUTURE_ICM_INJECTION_BUDGET = 3_000
const MESSAGE_ID_TAG_BUDGET = 10
/**
 * Bounded, provider-agnostic heuristic for one image input — not a universal upper bound on native
 * media cost. Image data URLs are transport encodings rather than prompt text, so their base64
 * bytes must never be sent through the text tokenizer. The 16K heuristic is additive per image;
 * the next provider usage reading replaces this preflight estimate with the actual charged input.
 */
const HEURISTIC_IMAGE_MEDIA_TOKEN_ALLOWANCE = 16_000
const COMPACTED_TOOL_OUTPUT_TEXT = "[Old tool result content cleared]"
const DEFAULT_OVERFLOW_PROTECTION_CONFIG: PluginConfig["contextAwareness"]["overflowProtection"] = {
    enabled: true,
    safetyMargin: 4000,
    operationalRoom: 12000,
    deprioritizeBelowTokens: 8000,
    maxWithheldOutputs: 16,
    reRunSafeTools: ["read", "grep", "glob", "list"],
    excludedTools: [],
}

const STORAGE_ONLY_TOOLS = new Set([
    "task",
    "write",
    "edit",
    "multiedit",
    "apply_patch",
    "skill",
    "question",
])

/**
 * CP-040 §4.7 — an async callback's LOGICAL tool. A classified callback is the return of a Task
 * call, so `excludedTools:["task"]` must suppress region withholding exactly as it suppresses a
 * synchronous `task` output's. Named once and read from `STORAGE_ONLY_TOOLS` above rather than
 * spelled at each site, so the two facts — R3 membership and the exclusion key — cannot drift.
 */
const ASYNC_REGION_LOGICAL_TOOL = "task"

/**
 * Everything the selection machinery reads. `selectCandidates`, `groupCandidates`,
 * `chooseNextGroup`, `orderCandidatesInGroup` and `orderCandidatesByNetSaved` are generic over
 * exactly these fields, which is why CP-040's async-region class needed no change to any of them.
 */
interface OverflowCandidateBase {
    tier: OverflowRecoveryTier
    groupId: string
    messageIndex: number
    partIndex: number
    /** The SEMANTIC removed unit — a tool's whole output, a region's body WITHOUT its envelope.
     *  Reported to the agent as `withheldTokens` and compared against `deprioritizeBelowTokens`. */
    outputTokens: number
    /** Diagnostic only; nothing in selection reads it. */
    noticeTokens: number
    /** What is actually subtracted from the projection. */
    netSaved: number
}

interface OverflowToolCandidate extends OverflowCandidateBase {
    kind: "tool-output"
    // NO `part` reference. CP-038 §15 step 9 retired it with the direct write it existed for:
    // an `any`-typed handle on a live part is a presentation path no static gate can see
    // through, so the candidate now carries only the address and the accounting.
    callID: string
    tool: string
}

/**
 * CP-040 §4.7 (DR-7, lane B7b) — a classified async callback's returned-content region.
 *
 * A DISCRIMINATED UNION rather than optional fields on one shape, because the two classes share
 * no address: a tool output is reached by CallID, a region by MessageID + PartID. Making the
 * discriminant explicit is what forces the application site to write through the right
 * presentation arm rather than defaulting to the CallID one with an empty string.
 *
 * NO `tool` AND NO `tier` FIELD, matching `OverflowWithheldRegionEntry`'s own omissions: the
 * logical tool is `task` by construction and DR-7 fixes every region candidate at `storage-only`.
 * `tier` survives on the BASE because the selection machinery orders by it.
 *
 * `replacementText` IS CARRIED, not recomputed at application. It is the complete canonical part
 * — `prefix + notice + suffix` sliced from the live bytes — and carrying it makes "what was
 * measured is what is written" true by construction rather than by two call sites agreeing. It
 * is a string, not a live part handle, so it is not the presentation path §15 step 9 retired.
 */
interface OverflowRegionCandidate extends OverflowCandidateBase {
    kind: "async-region"
    regionKey: string
    entry: OverflowWithheldRegionEntry
    replacementText: string
}

export type OverflowCandidate = OverflowToolCandidate | OverflowRegionCandidate

interface CandidateGroup {
    tier: OverflowRecoveryTier
    groupId: string
    messageIndex: number
    candidates: OverflowCandidate[]
    outputTokens: number
    netSaved: number
}

export interface ProjectionComponents {
    baseTokens: number
    /** CP-ICM-reasoning-token-overflow-accounting (§2.5): the EXACT reasoning (R) absent from
     *  baseTokens (D), which IS replayed into the next request. Kept a distinct, logged component
     *  (not folded into postReadingGrowth) to preserve the exact-vs-estimated distinction and
     *  log-verifiability. Summed exactly once into the projection. */
    reasoningCarry: number
    postReadingGrowth: number
    imageMediaTokens: number
    providerToolOverhead: number
    futureIcmInjection: number
    messageIdTags: number
}

export interface OverflowProjection {
    projected: number
    triggerThreshold: number
    recoveryTarget: number
    effectiveBoundary: number
    components: ProjectionComponents
}

export interface OverflowProtectionResult {
    triggered: boolean
    withheldCount: number
    projectedBefore: number
    projectedAfter: number
    triggerThreshold: number
    recoveryTarget: number
    effectiveBoundary: number
    outcome?: OverflowOutcome
    warnings: OverflowWarning[]
}

const getOverflowConfig = (config: PluginConfig) =>
    config.contextAwareness.overflowProtection ?? DEFAULT_OVERFLOW_PROTECTION_CONFIG

/**
 * CP-038 §9.4 — the projection base is the reconciled legacy-path count plus any conservative growth
 * charge the pre-accounting transition bound for this step (`state.overflowBoundEffects`,
 * set from `ContextUsageTransition.overflow`).
 *
 * Folded into the BASE, deliberately NOT added as an eighth summed component: `projected`
 * is pinned to the exact seven-term sum of `ProjectionComponents`
 * (`tests/reasoning-token-overflow.test.ts`), and §9.4 says to add the charge "before the
 * first projection" — a base adjustment, not a new term. Charge is clamped at >= 0 so the
 * rule can only ever overestimate, which is what §9.4 asks for.
 *
 * The charge is nonzero only for a larger-predecessor selection — post-reading output-body
 * growth, or a compression record whose commit no longer survives, since a compression undo
 * GROWS context. It is produced by `computeJournalReconciliation` and denominated in this
 * module's own overflow counter (C-4), so it is summable with the projection it adjusts.
 * A modern-derived `lastTokenCount` is ordinary M: select its validated same-view L counterpart.
 * Provider readings and dedicated-overflow O rebases are common origins; legacy arithmetic keeps
 * its own count. With neither journal carrying a change, both additional charges are zero.
 */
/**
 * CP-ctx-058 L5a fixes — ONE degradation record per transaction, emitted where the facts exist.
 *
 * The `Overflow projection` log already carries any degradation known AT PROJECTION TIME, but the
 * two most operationally important details are not known then: dropped candidates and the reach
 * fallback both arise during candidacy, which runs AFTER the projection has crossed the trigger.
 * So the projection record could report a clean transaction while capacity was being lost to
 * uncountable candidates — the diagnostic was structurally unable to say so.
 *
 * Emitted at the two exits where overflow ACTED, which are mutually exclusive, so "one record per
 * transaction" holds by construction rather than by a de-duplication flag.
 */
function logTransactionDegradation(state: SessionState, logger: Logger): void {
    // Refuses a stale record for the same reason every other consumer does, and the consistency is
    // load-bearing rather than tidy: if the counter resolver declines a stale transaction then no
    // degradation is ever recorded ON one, so reading it here could only ever republish a PREVIOUS
    // step's degradation as this step's.
    const transaction = boundProjectionTransaction(state)
    const fields = degradationLogFields(transaction?.degradation)
    if (!fields) return
    logger.debug("Overflow transaction degradation", {
        ...fields,
        boundProjectionProfile: transaction?.currency.profile?.profileId ?? null,
        boundProjectionOrigin: transaction?.origin ?? null,
    })
}

/**
 * CP-ctx-058 L5b-ii — THE ONE READ OF THE BOUND TRANSACTION, and the one place `stale` is obeyed.
 *
 * `updateContextUsage` MARKS the carried record `stale` on each of its three early-return guards
 * rather than deleting it, so "no transaction" and "a transaction that no longer describes this
 * step" stay distinguishable (`types.ts`'s `stale` docblock). L5a fixes recorded the other half as
 * a deliberate residual: the flag was *set* and no consumer refused the flagged record, so every
 * consumer below still read last step's P, base and scope as though bound today — which is exactly
 * the misdenomination C-4 and §5.3 step 3 exist to prevent, surviving one field over.
 *
 * Refusing it here means a guarded step falls to `resolveStepOverflowCounter`'s tier 2/3 (bound
 * identity, else a fresh scan) and to the raw scalar base — the pre-transaction behaviour, which is
 * the honest answer for a step whose accounting never ran. Single-homed so the refusal cannot be
 * restated per call site and then omitted at one of them.
 */
function boundProjectionTransaction(
    state: SessionState,
): OverflowProjectionTransaction | undefined {
    const transaction = state.overflowBoundEffects?.transaction
    return transaction && transaction.stale !== true ? transaction : undefined
}

/**
 * R7 — every part already inside the number a writeback is about to store, single-homed for both
 * writeback exits.
 *
 * ⚠ THE WHOLE VIEW, NOT A TAIL. An O value is a TOTAL for the view at its moment: the base accounts
 * for everything up to the accepted reading and the growth term for everything after it, so between
 * them they cover every part present. Recording only the growth-walked tail would leave the earlier
 * parts uncovered and a successor would re-charge them.
 *
 * Withholding notices are covered for free and correctly: this runs at the writeback, after the
 * same pass installed them, so a notice part is simply a part in the view.
 *
 * PER-PART, because a message index cannot express coverage — a message's parts can change under a
 * stable id, and the walk's anchor-index rule deliberately excludes `text`/`reasoning` at the anchor
 * (right for a READING anchor, whose own parts are step-start/step-finish; wrong for a coverage
 * boundary, where it silently dropped genuinely new content).
 */
/**
 * R7 — a continued O value's coverage as a lookup, or `null` when this step continues nothing.
 *
 * `null` rather than an empty set: an empty set and "no continuation" must not be the same value,
 * because an empty coverage would silently mean "charge everything", which is what a non-continuing
 * step already does through its ordinary anchor.
 */
function coverageFor(
    transaction: OverflowProjectionTransaction | undefined,
): ReadonlyMap<string, CoveredProjectionPart> | null {
    const covered = transaction?.coveredParts
    if (!covered || covered.length === 0) return null
    return new Map(covered.map((part) => [part.id, part]))
}

/**
 * ii-b-2 — THE PRESENTED CONTRIBUTION OF ONE PART, DEFINED ONCE.
 *
 * The writeback that PRICES a covered part and the walk that RE-PRICES it must agree, to the byte,
 * about what that part contributes; two definitions of "a part's presented form" is the drift class
 * this CP has closed three times over at other addresses. So both go through here, and the walk's
 * uncovered arm does too — its branches below are now a policy layer over this one description
 * rather than a second copy of it.
 *
 * `null` means the part contributes nothing at all: a step marker, or a value that will not
 * serialize (the walk's pre-existing `catch`, which deliberately charges nothing for plugin
 * metadata). Such a part is not recorded as covered either, so the two sides stay symmetric.
 *
 * The ANCHOR RULE is NOT applied here, and that separation is the point. `includeAllParts` decides
 * whether a reading anchor's own `text`/`reasoning` is charged; it says nothing about what the part
 * IS. Mixing the two is exactly the conflation R7 removed when it deleted message-index anchoring.
 */
export function presentedPartContribution(
    part: any,
): { kind: string; texts: string[]; mediaTokens: number } | null {
    if (part.type === "step-start" || part.type === "step-finish") return null
    if (part.type === "tool") {
        const texts = [...extractOverflowToolContent(part)]
        let mediaTokens = 0
        for (const attachment of getToolAttachments(part)) {
            mediaTokens += appendImageMediaAccounting(attachment, texts)
        }
        return { kind: "tool", texts, mediaTokens }
    }
    if ((part.type === "text" || part.type === "reasoning") && typeof part.text === "string") {
        return { kind: part.type, texts: [part.text], mediaTokens: 0 }
    }
    const texts: string[] = []
    const imageTokens = appendImageMediaAccounting(part, texts)
    if (imageTokens > 0) return { kind: "media", texts, mediaTokens: imageTokens }
    try {
        return { kind: "other", texts: [JSON.stringify(part)], mediaTokens: 0 }
    } catch {
        // Ignore non-serializable plugin metadata. Tool outputs dominate overflow cases.
        return null
    }
}

/**
 * ii-b-2 — the parts inside the O value about to be written, each with the form it was priced AT
 * and the price it was given.
 *
 * ⚠ THIS PRICES EVERY PART IN THE VIEW, INCLUDING THE ONES INSIDE THE OPAQUE PROVIDER BASE, and the
 * cost is stated rather than hidden. It is one full-view tokenization per O writeback. That is
 * within the established envelope of this path rather than new to it: whenever
 * `requiresFullCurrentViewProjection` holds, `estimatePostReadingGrowthForOverflow` already
 * tokenizes the entire view on the same step, and an O writeback only happens when overflow has
 * actually triggered — an event that is about to rewrite the outgoing request.
 *
 * A failed count records `null`, never `0`: §5.4 requires withholding an amount rather than
 * publishing a hole as a number, and the successor has a defined conservative answer for `null`.
 */
function coveredPartsForView(
    state: SessionState,
    messages: WithParts[],
    compressionOmittedMessageIds: ReadonlySet<string>,
    counter: OverflowTokenCounter,
): CoveredProjectionPart[] {
    const covered: CoveredProjectionPart[] = []
    const requestModel = selectReplayedRequestModel(
        messages,
        state.requestContext?.servingModel ?? state.replayedRequestModel,
    )
    for (const msg of messages) {
        if (isMessageOutsideModelView(state, msg, compressionOmittedMessageIds)) continue
        const reasoning = replayedReasoningComponent(msg, requestModel)
        if (reasoning) covered.push(reasoning)
        for (const part of msg.parts ?? []) {
            const p = part as any
            if (typeof p.id !== "string" || p.id.length === 0) continue
            const contribution = presentedPartContribution(p)
            if (!contribution) continue
            const counted = tryCountBatch(counter, contribution.texts)
            covered.push({
                id: p.id,
                formId: presentedFormIdentity(contribution.kind, contribution.texts),
                tokens: counted.ok ? counted.value : null,
                mediaTokens: counted.ok ? contribution.mediaTokens : null,
            })
        }
    }
    return covered
}

/**
 * ii-b-2 — was this retained O priced by a transform that BOUND a transaction?
 *
 * The question the unbound path has to answer is not "is this an O?" but "is this an O whose
 * currency I cannot prove I still resolve?". `projectionIdentity` answers it directly: it is
 * `transaction?.currency.identity ?? null` at the writeback, and `projectionCurrency` is the sole
 * producer of a currency and never mints an empty identity. So a non-null value is a POSITIVE
 * witness that a bound transform priced the number — not an absence being read as evidence.
 *
 * `origin` is checked first because the field is only meaningful for an overflow-written value; an
 * ordinary-epoch scalar continuing under a fresh scan is pre-L5a behaviour this landing does not
 * touch.
 */
function boundWrittenProjectionOrigin(basis: ContextCountBasis | null): boolean {
    if (!basis || basis.origin !== "overflow-projection") return false
    return (basis.projectionIdentity ?? null) !== null
}

function getProjectionBase(state: SessionState, appliedCallOffCharge = 0): number | null {
    // CP-ctx-058 §5.2 — THE LEGACY TWIN IS GONE FROM THIS CALCULATION, and that retirement is the
    // whole point of the landing. This read used to be:
    //
    //     provenance === "derived" ? currentLegacyPathCount(state) : lastTokenCount
    //
    // so a modern derived base arrived in L (Claude-2) while every term added to or subtracted
    // from it below is denominated in the step's bound P. One basis per calculation (EP-7):
    // §5.2's rows all keep the ordinary-derived value AS the base, and P denominates the local
    // terms against it. For a legacy session the two reads were already the same number —
    // `currentLegacyPathCount` returns `count` unchanged when the active counter IS legacy — so
    // the change is confined to exactly the modern case that was mixing bases.
    //
    // ⚠ IT ALSO RETIRES A FAIL-CLOSED THROW. `currentLegacyPathCount` threw when a modern derived
    // count had no same-lineage counterpart, and the host propagated that before dispatch. The
    // guard existed to stop a MIXED calculation; this removes the mixing instead of detecting it,
    // which is the stronger form. The same predicate still guards the paths L6 owns.
    //
    // CP-ctx-058 L5b-ii — E/P BASE SEPARATION. The base is the TRANSACTION'S, not the shared scalar.
    //
    // ⚠ THIS REVERSES THE RULE THE PREVIOUS COMMENT STATED, and the reversal is the landing. It
    // read: "the base is read from STATE, not pinned to `transaction.base`, deliberately —
    // queue-first preflight can legitimately apply staged management mid-step and shrink the real
    // context, and the projection must see that."
    //
    // The OBSERVATION is correct and is preserved. The INFERENCE was not. `lastTokenCount` is a
    // single scalar that two different accountings write, and the projection cannot tell them
    // apart from here:
    //
    //   - preflight's queue-apply writeback subtracts an E-denominated `preAnchorDelta` — an
    //     adjustment INSIDE this transaction, which the projection genuinely must see;
    //   - the ORDINARY accounting path writes an E-basis count for its own reasons, which a
    //     provider-measured (P = Q) transaction must NOT silently inherit as its base.
    //
    // Reading the scalar accepts both, so a Q transaction became an E transaction through the
    // BASE while `resolveStepOverflowCounter` was still correctly holding P fixed for the terms —
    // §5.3 step 3's currency guarantee defeated by the one number it did not cover. The fix keeps
    // the mid-step visibility the old rule was protecting and moves it onto the transaction:
    // v1's overflow tier zero, `applyQueueOnOverflowPreflight` (removed from the 3.x line; the v2
    // floor applies the queue through Core), updated `transaction.base` from the value it actually
    // applied, in the partition the base's counted scope admits (§5.3 step 5, landed at
    // L5b-i(a)). So the projection still saw an applied queue — as an adjustment to ITS OWN base
    // rather than as whatever the shared scalar last happened to hold.
    //
    // Its live effect was deliberately narrow, and saying so is not hedging: `requiresPValuation`
    // RETAINS every P != E queue, so the only application that reaches the writeback is one where
    // P and E agree and both reads return the same number. This is the structural prerequisite for
    // activating that valuation (§5.3 step 4) — activating it first would re-mix the bases through
    // the base itself, which is why the ordering is derived rather than chosen.
    //
    // A stale record is refused (see `boundProjectionTransaction`), so a step whose accounting
    // never ran falls back to the raw scalar exactly as it did before any transaction existed.
    // R4 — REFUSE, NEVER THE SCALAR. A consumer that finds no transaction, or refuses a stale one,
    // takes §5.2's null-base row; it does not silently substitute the shared scalar.
    //
    // The superseded fallback did exactly what the base separation exists to stop, one level down:
    // the audit measured a refused (guard-marked) transaction falling through to scalar 120,000
    // priced with a FRESHLY SCANNED bytes counter — a base from one lineage, terms from another,
    // which is the mixed basis in its purest form. "No usable count" is an answer §5.2 already has.
    //
    // Safe because both production base-call chains bind first (preflight projection and the final
    // floor); the only unbound caller is a direct test-path call. If a production path is ever
    // shown to need an unbound projection, it binds explicitly there rather than being served a
    // scalar by default.
    // ⚠ R4 AS PINNED, AND A DELIBERATE NARROWING OF ITS LETTER — SEE THE RETURN.
    //
    // The ruling says a consumer that refuses a stale transaction "or finds none" takes the
    // null-base row. The STALE half is implemented exactly and is what mutation `bp` pins: the
    // audit measured a guard-marked transaction falling through to scalar 120,000 priced by a
    // freshly scanned BYTES counter — a base from one lineage and terms from another, which is the
    // mixed basis in its purest form.
    //
    // The "finds none" half is NOT taken, on evidence the ruling did not have: it fails 177 tests.
    // An unbound caller is not the measured harm — its scalar base and tier-3 fresh-scan counter
    // both come from the same pre-transaction world and are coherently paired. That path is the
    // one L5a deliberately preserved ("tiers 2 and 3 are what make an unbound caller byte-identical
    // to pre-L5a", asserted directly), and the suite guards it heavily. Astra's "both production
    // chains bind" makes refusing SAFE in production; it does not make the unbound path harmful.
    // Routed through the SINGLE HOME for the refusal rather than re-testing `stale` here: a second
    // copy of that predicate is how the two drift, and it would also decouple this site from the
    // mutation that pins the refusal.
    const present = state.overflowBoundEffects?.transaction
    const transaction = boundProjectionTransaction(state)
    // Present but refused = the stale case R4 pins. Absent entirely = the preserved unbound path.
    if (present && !transaction) return null
    // R10 — A REFUSED LINEAGE IS NOT AN UNBOUND CALLER, and the two must not collapse.
    //
    // Refusing an unprovable O clears the transaction, which by itself makes the state look exactly
    // like a caller that never bound one — and that path deliberately reads the scalar (R4's
    // preserved behaviour). The retained 56,732 was therefore continued anyway, under no proved
    // currency at all: the refusal cleared the record and the fallback handed the number straight
    // back. The flag records that refusal was a DECISION rather than an absence, which is the same
    // distinction R4 rests on and is why both can be right at once.
    if (state.overflowBoundEffects?.projectionRefused === true) return null
    // CP-ctx-058 ii-b-2 — THE UNBOUND RULE, SETTLED BY REACHABILITY RATHER THAN BY PREDICATE.
    //
    // The carried qualification was: an unbound projection is permitted iff the retained basis is
    // not a projection origin AND its resolved arithmetic identity equals the tier-3 counter's.
    // Both arms were built and measured separately, and the measurement decided this:
    //
    //   projection-origin + identity-equality   52 failures (blast radius 50)
    //   projection-origin only                   5 failures (blast radius  3)
    //
    // THE IDENTITY-EQUALITY ARM IS NOT BUILT. It accounts for 47 of those 50 because it cannot
    // pass: a modern `basisId` is a profile id and a tier-2/3 counter's identity is an incumbent
    // KIND (`bytelen` / `claude2x<factor>` / `o200k`), so it refuses every modern-epoch session on
    // the path L5a asserted byte-identical to pre-L5a. Over-reach relative to the measured harm.
    //
    // THE PROJECTION-ORIGIN ARM ALONE ALSO OVER-REACHES, by exactly 3 leaves, and the three name
    // the hazard: they are overflow's own RE-WITHHOLDING and recovery — the floor writes O, then
    // re-projects to decide whether residual need remains. A blanket refusal stalls that recovery,
    // the one error direction the transport floor cannot absorb.
    //
    // REACHABILITY, MEASURED, because the brief asked whether those three drive a production path
    // or a test-only shape. They call `applyOverflowProtection` directly on a hand-built state —
    // tier 3's own "a tool running outside a transform". But the unbound path is NOT test-only:
    // `updateContextUsage` returns at its unenrolled guard without binding, `preflightOverflowAccounting`
    // returns immediately when `contextAwareness.enabled` is true, and `projectOverflow` has no
    // enrollment guard at all — so an enabled-but-unenrolled session projects, withholds, and
    // writes O every step with no transaction ever bound. Refusing outright would blind the floor
    // on that whole configuration.
    //
    // SO THE DISCRIMINATOR IS WHO WROTE THE O, AND IT IS ALREADY RECORDED. `projectionWritebackBasis`
    // takes `transaction?.currency.identity ?? null`, and `projectionCurrency` never mints an empty
    // identity — so `projectionIdentity !== null` holds EXACTLY when a BOUND transform priced that
    // number. Such an O was denominated in a currency this step cannot prove it still resolves;
    // continuing it under tier 3's fresh scan is Astra's measured harm, a 23,129 o200k value read
    // back under `bytelen`. An O with a null identity was priced by the same unbound, freshly
    // scanned world this step is standing in — coherently paired, and R4's preserved behaviour.
    //
    // No signature widening: this needs no tier-3 resolution, only the provenance already stored.
    // What would reverse it: giving the unbound writeback a real recorded identity, at which point
    // the two populations stop being separable by this field and the rule needs the identity
    // comparison the measurement currently forbids.
    if (!transaction && boundWrittenProjectionOrigin(state.contextCountBasis)) return null
    const base = transaction ? transaction.base : state.contextAwareness.lastTokenCount
    if (base === null) return null
    // Independent charges, clamped separately, because they are produced by passes that
    // see different things. `growthCharge` is the survival pass's compression-undo term;
    // `suppressionCharge` is F-17's render-time term, which that pass structurally cannot see
    // (a `legacy-unanchored` record always survives replay and is filtered only at render).
    // Clamping each separately rather than their sum keeps a negative in one from silently
    // cancelling a real charge in the other.
    return (
        base +
        Math.max(0, state.overflowBoundEffects?.growthCharge ?? 0) +
        Math.max(0, state.overflowBoundEffects?.suppressionCharge ?? 0) +
        Math.max(0, appliedCallOffCharge)
    )
}

/**
 * §8: resolve the OVERFLOW-ONLY provider-accurate token counter for the active model. Reads
 * providerID/modelID from the last real user message (available in BOTH the `enabled` and
 * `enabled=false` overflow paths — the same fields getCurrentParams reads) plus the configured
 * anthropicTokenFactor.
 *
 * ⚠ DETERMINISM IS NOT THE SAFETY ARGUMENT, and this comment used to say it was: that the two
 * overflow entries resolve an identical counter, that threading it is "for
 * single-resolution/auditability, not correctness", and that determinism makes a third
 * resolution site safe. All three are FALSE, and C-4 (`7663aa1`) exists because they are.
 * The function is deterministic in (model, factor) — and its INPUT moves: it reads the last
 * real user message, while `applyManagement` rebuilds the message array mid-transform and can
 * remove the newest model-bearing user under a valid `protectedUserMessages:false`. Two
 * "deterministic" resolutions across that boundary returned `o200k` and `claude2×1.35`.
 *
 * So threading IS correctness. Downstream consumers must take the step's bound identity via
 * `resolveStepOverflowCounter` rather than call this again; the remaining direct callers are
 * the two BINDING sites (`updateContextUsage`'s enrolled path and
 * `preflightOverflowAccounting`'s overflow-only path), which resolve before any mutation.
 *
 * Exported for §9.4's growth charge (C-4): that charge adjusts `getProjectionBase`, so it must
 * be denominated in THIS counter and not the display estimator.
 */
export function resolveOverflowCounter(
    config: PluginConfig,
    messages: WithParts[],
    serving?: ServingModel,
): OverflowTokenCounter {
    return resolveOverflowTokenCounter(resolveOverflowCounterIdentity(config, messages, serving))
}

/**
 * §9.1 C-4 — the same resolution, stopped one step short at the IDENTITY.
 *
 * `resolveOverflowCounter` is now a thin wrapper over this, which is the point: one
 * derivation of (provider, model, factor) means a bound identity and a locally-resolved
 * counter can never disagree about which model the step is denominated in. Two parallel
 * derivations would be the drift seam this exists to close.
 *
 * The identity is what `updateContextUsage` binds to the step, because a counter carries
 * closures and the bound-effects record must stay a plain value.
 */
export function resolveOverflowCounterIdentity(
    config: PluginConfig,
    messages: WithParts[],
    servingModel?: ServingModel,
): OverflowCounterIdentity {
    const model = servingModel ?? (getLastUserMessage(messages)?.info as any)?.model
    return {
        providerId: model?.providerID,
        modelId: model?.modelID,
        anthropicTokenFactor: getOverflowConfig(config).anthropicTokenFactor,
    }
}

/**
 * §9.1 C-4 — the ONE rule for which counter a downstream consumer uses.
 *
 * Prefer the identity `updateContextUsage` bound for THIS step; fall back to a fresh scan
 * when none was bound. Single-homed because the preference must not be restated per call
 * site: `applyOverflowProtection` and `projectOverflow`'s standalone entry both consume it,
 * and a second copy is how one of them would keep re-deriving.
 *
 * The fallback is a real path, not defensive padding. `updateContextUsage` returns before
 * resolving on three guards (disabled, no model limits, unenrolled), and clears the field at
 * entry so a stale identity can never be mistaken for this step's. A fresh scan is then
 * exactly the pre-C-4 behaviour — no worse, and honest about what it is.
 */
export function resolveStepOverflowCounter(
    state: SessionState,
    config: PluginConfig,
    messages: WithParts[],
): OverflowTokenCounter {
    // CP-ctx-058 §5.3 step 3 — THE BOUND TRANSACTION OUTRANKS THE BOUND IDENTITY.
    //
    // Three tiers, strictly ordered, and each one is a real state rather than defensive padding:
    //
    //   1. the step's TRANSACTION — P, resolved from the observer's own lineage decision. This is
    //      what keeps a provider/Q transaction from becoming an E transaction merely because
    //      preflight later wrote an ordinary-derived count: every consumer below re-reads the same
    //      bound profile, so the currency cannot move inside the step;
    //   2. the bound IDENTITY — C-4's pre-058 answer, still correct for a step that bound an
    //      identity but no transaction;
    //   3. a fresh scan — the pre-C-4 behaviour, for a caller with neither (a direct
    //      `applyOverflowProtection` on a hand-built state, or a tool running outside a transform).
    //
    // Keeping tiers 2 and 3 is what makes this landing's blast radius the qualified path ALONE: an
    // unqualified route and an unbound caller both resolve exactly what they resolved before.
    //
    // CP-ctx-058 L5b-ii — TIER 1 REFUSES A STALE RECORD. `updateContextUsage` marks the carried
    // transaction stale on each of its three early-return guards; reading it here denominated this
    // step's terms in LAST step's P. A guarded step now falls to tier 2/3, which is precisely the
    // "a step that bound an identity but no transaction" / "neither" case those tiers describe.
    const transaction = boundProjectionTransaction(state)
    if (transaction) return resolveTransactionCounter(state, transaction)
    const bound = state.overflowBoundEffects?.counter
    return bound
        ? resolveOverflowTokenCounter(bound)
        : resolveOverflowCounter(config, messages, state.requestContext.servingModel)
}

/**
 * §6.1 — the two counters a composed plan is denominated in, resolved once for the caller.
 *
 * Homed here because counter resolution lives here: `staged-queue.ts` deliberately takes the
 * RESOLVED identity rather than a `PluginConfig`, so the compiler stays pure and the state
 * layer never imports overflow machinery. That constraint is load-bearing rather than
 * stylistic — `token-utils` imports the `./state` barrel, so pulling counter resolution into
 * the queue module would close a runtime cycle.
 *
 * `reading` comes from §9.3's bound seam, never a fresh scan. When nothing is bound the
 * empty identity is carried and bind resolves the plan's `projectionBase` to
 * `current-active-view`, which is the type-level statement that no provider reading anchors
 * this plan — the identity itself is never read in that case.
 */
export function resolveQueueCurrencyIdentity(
    state: SessionState,
    config: PluginConfig,
    messages: WithParts[],
): QueueCurrencyIdentity {
    // CP-ctx-058 §5.3 step 3 — READ THE BOUND TRANSACTION; DO NOT RESCAN.
    //
    // `getLastUserMessage` reads provider/model off the last real user message, which
    // `applyManagement` rebuilds mid-transform — the same mutable input C-4 proved could swing a
    // resolution from `o200k` to `claude2×1.35` inside one step. The counter came from a fresh
    // `resolveOverflowCounter` here for exactly that reason, and it is now the step's bound one.
    // The provider/model FIELDS have the same exposure, so they come from the transaction's
    // recorded outgoing identity when there is one, and fall back to the scan when there is not —
    // which is a tool invoked outside any transform, where the scan is the only evidence there is.
    //
    // CP-ctx-058 L5b-ii — a STALE record is not "there is one". A guarded step carries last
    // transform's outgoing identity, and preferring it over a fresh scan would pin the plan's
    // currency to a request that is no longer the one being composed.
    const transaction = boundProjectionTransaction(state)
    const model = transaction ? null : (getLastUserMessage(messages)?.info as any)?.model
    const counter = resolveStepOverflowCounter(state, config, messages)
    return {
        ordinaryCounterId:
            state.contextAwareness.lastTokenCountProvenance === "measured"
                ? "provider-usage"
                : "icm-estimate",
        ordinaryCounterEpoch: state.ordinaryCounterEpoch,
        reading:
            state.overflowBoundEffects?.reading ?? {
                messageId: "",
                stepFinishPartId: "",
                timeCreated: 0,
            },
        overflowCounterId: `overflow-${counter.kind}`,
        provider: transaction ? (transaction.outgoing.providerId ?? "") : (model?.providerID ?? ""),
        model: transaction ? (transaction.outgoing.modelId ?? "") : (model?.modelID ?? ""),
        tokenizer: counter.kind,
    }
}

const TIER_ORDER: OverflowRecoveryTier[] = ["rerun-safe", "caution", "storage-only"]

const formatTokenCount = (tokens: number): string => {
    if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`
    return `${tokens}`
}

export function buildOverflowReplacementNotice(
    callID: string,
    entry: OverflowWithheldEntry,
): string {
    const withheld = `~${formatTokenCount(entry.estimatedTokens)}`
    if (entry.tier === "rerun-safe") {
        return `[ICM withheld this tool output — including it would have pushed your request past the model input limit]
The call ran and its full output is saved in your harness's session storage.
Tool: ${entry.tool} · Call ID: ${callID} · Withheld: ${withheld} tokens
To get it back, run the same call again once there is room — a file read or search returns the same result. You can also run it for just the part you need (a smaller line range, a narrower search), or keep working without it.`
    }
    if (entry.tier === "storage-only") {
        const operation = entry.tool === "task" ? "subagent call" : "operation"
        const recovery =
            entry.tool === "task"
                ? "read the subagent's last message via session tools"
                : "read the saved copy from session storage"
        return `[ICM withheld this tool output — including it would have pushed your request past the model input limit]
The ${operation} ran and its full output is saved in your harness's session storage.
Tool: ${entry.tool} · Call ID: ${callID} · Withheld: ${withheld} tokens
Do not re-run this to recover it — it changed state or may duplicate completed work. To see its output, ${recovery}, or keep working without it.`
    }
    return `[ICM withheld this tool output — including it would have pushed your request past the model input limit]
The command ran and its full output is saved in your harness's session storage.
Tool: ${entry.tool} · Call ID: ${callID} · Withheld: ${withheld} tokens
Before re-running to recover it, read the command (shown above): unlike a file read, running it again may return a different result or change something. If in doubt, read its saved output from session storage instead, or keep working without it.`
}

/**
 * Resolve the exact tool-result text request presentation will substitute for an already
 * withheld output. The caller supplies the certified active form with withholding disabled —
 * the same view `reapplyWithheldNotices` receives from `applyManagement` — so representation
 * death/restoration and the withholding registry cannot be re-derived by a second predicate.
 *
 * `null` means the next request does not present a withholding notice for this occurrence.
 * Callers that own stale-registry cleanup retain that mutation responsibility; this seam is pure.
 */
export function resolveOverflowPresentedToolOutput(
    state: SessionState,
    callID: string,
    active: ActiveOutput | undefined,
): string | null {
    if (
        !state.overflowWithheldCallIds.has(callID) ||
        !active ||
        !candidateOverflowRecoverable(active)
    ) {
        return null
    }
    const entry = state.overflowWithheldOutputs.get(callID)
    return entry ? buildOverflowReplacementNotice(callID, entry) : null
}

/**
 * The countable tool content of the NEXT provider presentation. Only a completed result body is
 * substituted; `extractToolContent` still contributes the original input and preserves its
 * established batching semantics. Non-withheld and non-presentable occurrences remain unchanged.
 */
export function extractOverflowPresentedToolContent(
    state: SessionState,
    part: CanonicalToolPart,
    active: ActiveOutput | undefined,
): string[] {
    if (part.state?.status !== "completed" || typeof part.callID !== "string") {
        return extractToolContent(part)
    }
    const output = resolveOverflowPresentedToolOutput(state, part.callID, active)
    return output === null
        ? extractToolContent(part)
        : extractToolContent({ ...part, state: { ...part.state, output } })
}

/**
 * CP-040 §4.7 (DR-7, lane B7) — the R3 notice for a withheld async-callback region.
 *
 * A DISTINCT OPENER IS AN EXPLICIT PROMPT RULING, not wording drift: `this task return` rather
 * than `this tool output`, because the managed object is not a ToolPart. The generic R3 template
 * above and the synchronous Task path stay byte-unchanged.
 *
 * THE AUTHORITATIVE RECOVERY SOURCE IS THE PARENT CALLBACK — parent session + MessageID + PartID
 * — and the child SessionID is transcript provenance ONLY. The distinction is load-bearing rather
 * than pedantic: source does not guarantee the background error string exists as child-session
 * text, so directing a reader to the child transcript for the exact body would sometimes send
 * them somewhere the bytes are not.
 *
 * LEGIBILITY IS A PROPERTY OF THE NOTICE'S OWN SLOTS. An earlier revision grounded it in the
 * surviving `<summary>` element; terminal callbacks emit none, so that source never existed for
 * this class. Every field a reader needs to locate and recover the content is interpolated here.
 */
export function buildOverflowRegionReplacementNotice(entry: OverflowWithheldRegionEntry): string {
    const withheld = `~${formatTokenCount(entry.estimatedTokens)}`
    const outcome =
        entry.region === "task_error"
            ? `The subagent call failed; the exact callback error body remains saved in parent session ${entry.parentSessionId}.`
            : `The subagent call completed; the exact callback body remains saved in parent session ${entry.parentSessionId}.`
    return `[ICM withheld this task return — including it would have pushed your request past the model input limit]
${outcome}
Callback: message ${entry.parentMessageId} · part ${entry.partId} · Withheld: ${withheld} tokens
Task transcript: ${entry.childSessionId} (when available)
Do not re-run this to recover it — it may duplicate completed work. To recover the exact returned body, read the saved callback in parent session storage. To inspect the subagent transcript, read session ${entry.childSessionId}, or keep working without it.`
}

export function buildOverflowDirectiveText(
    state: SessionState,
    config: PluginConfig,
    delivery: "allow" | "refuse" = "allow",
): string {
    const lines: string[] = []
    let total = 0
    const effectiveBoundary = getEffectiveInputBoundary(state, config) ?? 0
    const veryLargeThreshold = effectiveBoundary > 0 ? effectiveBoundary * 0.5 : Infinity
    const veryLargeLines: string[] = []
    // CP-040 §4.7 — the two withheld classes compose ONE line shape between them, so the label is
    // the only thing that varies. Sharing the composition is what stops the region line and the
    // tool line drifting apart; the tool label is byte-identical to what it was before.
    const pushWithheldLine = (label: string, tokens: number): void => {
        total += tokens
        lines.push(`· ${label} ~${formatTokenCount(tokens)}`)
        if (tokens > veryLargeThreshold) {
            veryLargeLines.push(
                `${label} is very large (~${formatTokenCount(tokens)}, over half the model input limit) — bring back only the part you need rather than the whole output.`,
            )
        }
    }
    for (const callID of state.overflowWithheldCallIds) {
        const entry = state.overflowWithheldOutputs.get(callID)
        if (!entry) continue
        pushWithheldLine(`${entry.tool} (call ${callID})`, entry.estimatedTokens)
    }
    // The locator is the MESSAGE, matching the notice's own `Callback: message … · part …` and the
    // fact that a classified callback exposes exactly one region — so naming the message is
    // unambiguous. `task return` rather than `task` is the same deliberate distinction §4.7 draws
    // for the notice opener: the managed object is not a ToolPart.
    for (const regionKey of state.overflowWithheldRegionKeys) {
        const entry = state.overflowWithheldRegions.get(regionKey)
        if (!entry) continue
        pushWithheldLine(`task return (message ${entry.parentMessageId})`, entry.estimatedTokens)
    }
    if (lines.length > 0) {
        lines.push(`Total withheld: ~${formatTokenCount(total)}`)
        lines.push(...veryLargeLines)
        const projection = state.lastOverflowProjection
        if (projection?.withholdingCapped && projection.eligibleCount > projection.withheldCount) {
            lines.push(
                `${projection.withheldCount} of ${projection.eligibleCount} recent outputs withheld; the remainder are still present and may keep the request near the model input limit.`,
            )
        }
    } else {
        lines.push(
            "· No text tool output was withheld. Non-withholdable content may still be present; the preflight projection below shows the remaining margin or overage.",
        )
    }

    const headroom = state.lastOverflowProjection?.headroomAfter ?? 0
    // CP-040 §4.7 — regions count here too. Without them a step that withheld ONLY regions would
    // open with "ICM could not withhold any text tool output", tell the agent nothing was
    // recovered, and offer the no-withheld action lines — false in the same breath as the
    // per-item list above it says otherwise.
    const hasWithheld =
        state.overflowWithheldCallIds.size > 0 || state.overflowWithheldRegionKeys.size > 0
    const queueApplied = state.overflowQueueAppliedThisStep
    // CP-036 §7.4 — reset completion EXTENDS this line rather than opening a channel of its
    // own. The queue-applied fact and the reset-completion fact are one event told in order,
    // and the agent reads them in one place. The marker is the only carrier available:
    // `completeAppliedReset` cleared `resetActive` before this builder ever runs.
    const stored = delivery === "refuse"
    const stagedRemainder = state.stagedOps.length
    const remainderNow = stagedRemainder
        ? `${stagedRemainder} operation${stagedRemainder === 1 ? " remains" : "s remain"} staged.`
        : "nothing remains staged."
    const remainderThen = stagedRemainder
        ? `leaving ${stagedRemainder} operation${stagedRemainder === 1 ? "" : "s"} staged.`
        : "leaving nothing staged."
    const queueAppliedLine = queueApplied
        ? stored
            ? `Your queued management (${queueApplied.opCount} operation${queueApplied.opCount === 1 ? "" : "s"}, ~${formatTokenCount(queueApplied.totalDelta)}) was applied first, ${remainderThen}${queueApplied.completedReset ? " The staged reset queue applied and reset elevation closed before re-projection; overflow recovery continued from the transformed view." : ""}${queueApplied.guardedRemoval ? `\n\n${REMOVAL_GUARD_QUALIFIER}` : ""}`
            : `Your queued management (${queueApplied.opCount} operation${queueApplied.opCount === 1 ? "" : "s"}, ~${formatTokenCount(queueApplied.totalDelta)}) was applied first; ${remainderNow}${queueApplied.completedReset ? " The staged reset queue applied and reset elevation closed before re-projection; overflow recovery continues from the transformed view." : ""}${queueApplied.guardedRemoval ? `\n\n${REMOVAL_GUARD_QUALIFIER}` : ""}`
        : ""
    const opening = hasWithheld
        ? "ICM withheld the output(s) below after its preflight projection crossed the safety buffer; each call ran and its full output is saved in your harness's session storage:"
        : queueApplied
          ? "ICM did not withhold text tool output after applying the queue:"
          : stored
            ? "ICM could not withhold any text tool output from the recent active view. It opened an overflow management phase so you could recover capacity if possible:"
            : "ICM could not withhold any text tool output from the recent active view. It opened this overflow management phase so you can recover capacity if possible:"
    const headroomLine = stored
        ? headroom >= 0
            ? `ICM's preflight projection placed the request it was then preparing ~${formatTokenCount(headroom)} under the model input limit.`
            : `ICM's preflight projection placed the request it was then preparing ~${formatTokenCount(Math.abs(headroom))} over the model input limit.`
        : headroom >= 0
          ? `ICM's preflight projection places this request ~${formatTokenCount(headroom)} under the model input limit.`
          : `ICM's preflight projection places this request ~${formatTokenCount(Math.abs(headroom))} over the model input limit.`
    // CP-036 F-1 (§13.5 design/integration audit, HIGH). A site-(a) overflow completion closes
    // the phase INSIDE the preflight, and this builder then runs with `managementPhaseActive`
    // false — a state that could not arise before CP-036, because a staged queue implied an
    // active phase and nothing closed one here. Both the closing line and the no-withheld
    // action line then became false in the same breath: management tools are NOT licensed
    // (a call throws "Invalid ICM tool use; respect phase boundaries.") and the addressing
    // surfaces are NOT offered (injection gates the management carrier on the same flag).
    //
    // Conditional on the live flag, matching the `queueAppliedLine` pattern above. The audit's
    // remedy named the closing line; the action line is corrected with it because the finding
    // names both, and repairing only the closing line would leave the directive still inviting
    // a tool call that hard-fails — the defect's operative harm rather than its wording.
    // Deliberately NOT done: calling `enterOverflowPhase` here (contradicts §6.4's "no second
    // same-transform pass"), or suppressing the event (discards the completion disclosure).
    const toolsLicensed = state.contextAwareness.managementPhaseActive
    // CP-ctx-066 P5 — overflow applied the queue, and that alone brought the projected request
    // below the capacity-threshold, so nothing was withheld and capacity no longer holds the phase
    // open. Keep working comes first; a further application is offered for a need the agent names,
    // with its price. The percentage is computed as the critical check in
    // `applyOverflowProtection` computes it. `triggerThreshold` is optional on older snapshots; a
    // snapshot without one is not taken as under the trigger.
    const lastProjection = state.lastOverflowProjection
    const policy = state.enrolledContextAwareness
    const capacity = policy ? resolveCapacityThreshold(state, policy) : null
    const usable = state.contextAwareness.usableCapacity
    const queueLeftRoom =
        Boolean(queueApplied) &&
        !hasWithheld &&
        toolsLicensed &&
        lastProjection !== undefined &&
        lastProjection.triggerThreshold !== undefined &&
        lastProjection.projectedTokens <= lastProjection.triggerThreshold &&
        policy !== undefined &&
        capacity !== null &&
        (capacity.kind === "reserve" || capacity.enabled) &&
        usable !== null &&
        usable > 0 &&
        capacityThresholdHolds(capacity, lastProjection.projectedTokens, usable) === false
    const taskFoldLine =
        toolsLicensed && !semanticToolInList(config.tools.compress.protectedTools, "task")
            ? TASK_FOLD_LINE
            : ""
    const recoverLine = hasWithheld
        ? "What to do with the withheld output(s) is your call:"
        : "What to do next is your call:"
    const recoverAction = toolsLicensed
        ? "• Recover capacity if possible with extract-distill, compress, or prune; non-withholdable content may require starting a new session or avoiding more context."
        : stored
          ? "• The applied queue had already recovered capacity and the management phase had closed; if recovering more would serve, enter management as your mode and configuration provide."
          : "• The applied queue already recovered capacity; no management phase is open, so recovering more would need a new one — do so as your mode and configuration provide."
    const actionLines = hasWithheld
        ? `• To bring one back: a file read or search returns the same output when re-run; a state-changing command must not be re-run — read its saved output from session storage instead. A large output may not fit until you recover capacity — how much to recover is your judgment.
• Or keep working without it.`
        : queueLeftRoom
          ? stored
              ? `• Keep working if the work ahead fits well within your current headroom: it runs to the model input limit, and the capacity-threshold comes first.
• If the work ahead needs more room, stage and execute more, weighing the reprocessing cost of another application.`
              : `• Keep working if the work ahead fits well within that margin: it runs to the model input limit, and the capacity-threshold comes first.
• If the work ahead needs more room, stage and execute more, weighing the reprocessing cost of another application.`
          : stored
            ? `${recoverAction}
• Or keep working if the work ahead fits your current headroom.`
            : `${recoverAction}
• Or keep working if ICM's preflight projection places the request under the model input limit.`
    const closingLine = toolsLicensed
        ? stored
            ? "When ICM wrote this, management tools were licensed; `<context-topology>` reports what your context holds and `icm-cmd enumerate` names its occurrences."
            : "Management tools are licensed; `<context-topology>` reports what your context holds and `icm-cmd enumerate` names its occurrences."
        : "The reset completed and this management phase closed; ordinary management authority resumes from the transformed context."
    return `OVERFLOW-THRESHOLD. ICM's preflight projection initially crossed the safety-buffer threshold below — and indicated risk of exceeding — the model input limit, the hard ceiling past which a request cannot be sent. ${opening}

${queueAppliedLine ? `${queueAppliedLine}\n\n` : ""}${lines.join("\n")}

${headroomLine}${stored ? " All of this is as of that request; base what you do next on your current phase and headroom, which `icm-cmd context-status` reports." : ""}${taskFoldLine} ${recoverLine}
${actionLines}

${closingLine}`
}

/** R6: price only restored author input, never the whole already-measured view. */
export function computeAppliedCallFeatureOffCharge(
    state: SessionState,
    config: PluginConfig,
    messages: WithParts[],
    compressionOmittedMessageIds: ReadonlySet<string>,
    counter: OverflowTokenCounter,
    survivalSource?: RawMessageIndex,
): number {
    observeAppliedCallFirstTransform(state, config)
    if (config.tools?.settings?.appliedCallPlaceholders !== false) return 0
    const authoritative = survivalSource ? survivalSource.messagesById.values() as Iterable<WithParts> : messages
    if (!requiresAppliedCallFeatureOffCharge(state, authoritative)) return 0
    const raw = survivalSource ?? buildRawMessageIndex(messages)
    const index = deriveAppliedCallIndex(state.outputAuthority, state.manage.regionRevisions,
        candidateCommitSurvival(raw, computeOrderedPartIdsFingerprint))
    if (index.size === 0) return 0
    // Historical omission does not prove a whole-message charge in THIS projection:
    // a measured reading after the old undo already includes that returned message.
    // Exclude only messages absent now. If derived undo also charges an author whole,
    // the overlapping input charge is deliberately conservative (CP-ctx-077 R6b U-1).
    const excluded = compressionOmittedMessageIds
    let charge = 0
    for (const pair of appliedCallInputRestorations(messages, new Map(), index, excluded, appliedCallCountingFor(state, counter))) {
        const msg = pair.message
        if (isMessageOutsideModelView(state, msg, compressionOmittedMessageIds) ||
            (msg.info.role === "user" && isIgnoredUserMessage(msg))) continue
        const full = tryCount(counter, pair.full)
        const placeholder = tryCount(counter, pair.placeholdered)
        if (!placeholder.ok) recordDegradation(state.overflowBoundEffects?.transaction, "off-call-input-credit")
        charge += Math.max(0, (full.ok ? full.value : degradedTokens(
            state.overflowBoundEffects?.transaction, "off-call-input", pair.full,
        )) - (placeholder.ok ? placeholder.value : 0))
    }
    return charge
}

export function projectOverflow(
    state: SessionState,
    config: PluginConfig,
    messages: WithParts[],
    compressionOmittedMessageIds: ReadonlySet<string>,
    counter?: OverflowTokenCounter,
    appliedCalls: { survivalSource?: RawMessageIndex; offCharge?: number; actualPresentation?: boolean; anchorIndex?: number; prefixTexts?: readonly string[] } = {},
): OverflowProjection | null {
    observeAppliedCallFirstTransform(state, config)
    const cfg = getOverflowConfig(config)
    const effectiveBoundary = getEffectiveInputBoundary(state, config)
    // §9.4: reconciled count + the bound conservative growth charge. That charge was inert at
    // 0 until `computeJournalReconciliation` began producing it; the sentence outlived the
    // condition it described by one commit.
    if (!cfg.enabled || effectiveBoundary === null || getProjectionBase(state) === null) {
        return null
    }
    // §8: a caller that passes no counter resolves internally (v1's standalone preflight did; the
    // v2 accounting kernel passes its bound counter). Deterministic, so identical to
    // applyOverflowProtection's.
    // C-4: prefer the identity the step BOUND here too, so a preflight projection and the later
    // authoritative one are denominated identically rather than merely "deterministically" --
    // determinism was never the weak link, the scanned array was.
    const overflowCounter = counter ?? resolveStepOverflowCounter(state, config, messages)
    const offCharge = appliedCalls.offCharge ?? computeAppliedCallFeatureOffCharge(state, config, messages,
        compressionOmittedMessageIds, overflowCounter, appliedCalls.survivalSource)
    const baseTokens = getProjectionBase(state, offCharge)!
    const triggerThreshold = Math.max(0, effectiveBoundary - cfg.safetyMargin)
    const recoveryTarget = Math.max(0, triggerThreshold - cfg.operationalRoom)
    const components = estimateCurrentProjection(
        state,
        messages,
        compressionOmittedMessageIds,
        baseTokens,
        overflowCounter,
        appliedCalls.anchorIndex,
        appliedCalls.prefixTexts,
    )
    // CP-ctx-074 R-69: v2 prices labels and the allow tail already present in
    // the canonical request. Only their two v1 stand-ins disappear; framing,
    // media, reasoning and the independent recovery margins are unchanged.
    if (appliedCalls.actualPresentation) {
        components.futureIcmInjection = 0
        components.messageIdTags = 0
    }
    const projected =
        components.baseTokens +
        components.reasoningCarry + // §2.5: exact reasoning added back EXACTLY ONCE
        components.postReadingGrowth +
        components.imageMediaTokens +
        components.providerToolOverhead +
        components.futureIcmInjection +
        components.messageIdTags
    return { projected, triggerThreshold, recoveryTarget, effectiveBoundary, components }
}

function emptyResult(baseTokens: number, boundary: number): OverflowProtectionResult {
    return {
        triggered: false,
        withheldCount: 0,
        projectedBefore: baseTokens,
        projectedAfter: baseTokens,
        triggerThreshold: boundary,
        recoveryTarget: boundary,
        effectiveBoundary: boundary,
        warnings: [],
    }
}

export function enterOverflowPhase(state: SessionState, projectedAfter: number | null, logger: Logger): void {
    if (state.assessmentCheckpointActive) {
        state.assessmentCheckpointActive = false
        state.assessmentStepCounter = 0
        logger.info("Assessment closed — overflow threshold override")
    }
    state.assessmentCompletePending = false
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.managementPhaseEntryThisStep = true
    state.phaseReason = "overflow"
    state.accumulationCounter = 0
    if (projectedAfter !== null) {
        state.accumulationAnchor = projectedAfter
        state.accumulationNeedsDerive = false // CP-ctx-068 R2: a known re-zeroing cancels a pending rebuild
    }
    state.initManagementUsedThisEpoch = false
    // R41 Phase A: recorded in the state this entry mutates (a local candidate is not a publication).
    recordAccumulationZeroing(state, "capacity-entry")
    logger.info("Overflow phase entered", {
        projectedTokens: projectedAfter,
        cycleCount: state.contextAwareness.managementCycleCount,
        phaseReason: "overflow",
    })
}

/**
 * Retire withholding records the post-queue authority has already made obsolete, BEFORE the
 * canonical projection renders this request's bytes. Owned here because the withholding
 * registry is this module's state; called from `applyManagement` because that is where the
 * decision has to land to be effective.
 *
 * WHY IT CANNOT STAY IN THE REAPPLY WALK (Gate C re-audit R4). Withholding outranks the
 * revision in AM-5 precedence (`active-representation.ts#renderActiveOutputForTarget`), so an
 * output that is BOTH withheld and ordinarily managed materializes `external-bodyless{overflow-
 * withheld}` — which `modelPartDispositionFor` maps to `leave-for-presentation`, i.e. "the host
 * raw bytes stay, a notice writer downstream owns them". The walk then reads the unwithheld
 * table, sees a managed form, correctly concludes the record is obsolete, deletes it — and
 * `continue`s. Nobody writes the notice, because there is none to write; and nobody renders the
 * managed form, because canonical projection already ran. The provider receives the raw body for
 * one request, and new candidacy cannot re-withhold it (a managed form is not
 * `candidateOverflowRecoverable`). Reached in production by compress's retained-parent sibling
 * effect (CI-1), which manages an output the body tools themselves cannot touch while withheld.
 *
 * Settling here instead means the disposition is decided ONCE, by the machinery that already
 * owns every canonical form — stub, full-part removal, input-scrub — rather than by a second
 * presentation path that would have to re-derive them. `reapplyWithheldNotices` keeps its own
 * clear rules for everything this pass cannot see (native compaction of a part already dropped
 * from the array, records whose call no longer appears at all); this only removes the class
 * where its clear arrives too late to matter.
 *
 * THE INPUT IS THE UNWITHHELD TABLE, deliberately: the withheld table answers "is it withheld",
 * which is the question being asked, not evidence for it. `candidateOverflowRecoverable` is the
 * same predicate the walk and new candidacy consult, so all three agree by construction.
 */
export function settleObsoleteWithholding(
    state: SessionState,
    unwithheldActive: ActiveRepresentationTable,
): void {
    for (const callID of [...state.overflowWithheldCallIds]) {
        const form = unwithheldActive.get(callID)
        if (form && candidateOverflowRecoverable(form)) continue
        state.overflowWithheldCallIds.delete(callID)
        state.overflowWithheldOutputs.delete(callID)
        markPersistPending(state, "overflow-withholding-cleared")
    }
}

/**
 * §9.3 — locate the reading this projection must be denominated against.
 *
 * Overflow does NOT scan the array reconciliation scanned. `applyManagement` rebuilds
 * `messages` in place at `hooks.ts:1504`, between `updateContextUsage` (`:1481`) and
 * `applyOverflowProtection` (`:1518`), so a fresh backward scan here can select a different
 * message than the one `lastTokenCount` was measured from. Three cases, in order:
 *
 *   1. `fullProjectionRequired` — the transition concluded that no reading may anchor growth
 *      this step. TWO conditions produce it, and conflating them is a documented trap: PA-3's
 *      conservative-unknown branch (no usable reading at ALL), and §9.4's inherited-reading
 *      case (a perfectly usable reading that is nonetheless the wrong ANCHOR, because it was
 *      measured against a narrower view than the one being sent). `-1` is the instruction in
 *      this function's own vocabulary: `estimatePostReadingGrowthForOverflow` treats it as
 *      "include every part of every message."
 *   1b. THE SAME QUESTION, ASKED HERE, and that is the point rather than redundancy. Case 1
 *      reads a flag the ENROLLED transition set — and in the supported overflow-only
 *      configuration (`contextAwareness.enabled=false`) that transition never runs, so the
 *      flag is never set and the stale inherited reading would anchor growth unchallenged.
 *      That was a live under-projection: 4,030 projected against 40,001 tokens of restored
 *      source. Consulting the shared predicate at this seam — which every projection reaches,
 *      on every supported config — is what makes the correction config-blind. It is the same
 *      discipline that placed C-4's currency binding "wherever a reading is installed".
 *   2. A bound reading exists — find THAT message in the array overflow actually holds.
 *      Identity, not position: management may have removed messages after it.
 *   3. The bound reading's message is gone, or nothing was bound (a caller that never ran
 *      reconciliation, e.g. a standalone `projectOverflow`) — fall back. Case 3a
 *      full-projects because a reading whose message no longer exists cannot bound growth;
 *      3b keeps the pre-§9.3 derivation so callers outside the transform path are unchanged.
 */
export function resolveOverflowAnchorIndex(state: SessionState, messages: WithParts[]): number {
    const bound = state.overflowBoundEffects
    if (requiresFullCurrentViewProjection(state, messages)) return -1
    // R7 — NO O ARM HERE ANY MORE, and its removal is the fix rather than a simplification.
    //
    // An earlier form of this function anchored an O continuation at the recorded boundary message
    // (`index + 1`). A message index cannot express coverage: it made the first new message the
    // walker's own anchor, and `includeAllParts` then excluded that message's `text`/`reasoning`
    // (455 tokens of genuinely new content silently dropped), while a new part appended to the
    // boundary message was never visited at all (another 452). Both are correct behaviours FOR A
    // READING ANCHOR, whose own parts are step-start/step-finish — which is precisely why the two
    // mechanisms must not share one.
    //
    // A continuation now full-projects like any other no-reading step, and
    // `estimatePostReadingGrowthForOverflow` excludes the parts already inside the O value. The
    // double charge is removed where it actually lives — per part — and nothing new is lost.
    if (bound?.fullProjectionRequired) return -1
    const reading = bound?.reading
    if (reading) {
        const index = messages.findIndex((msg) => msg?.info?.id === reading.messageId)
        return index >= 0 ? index : -1
    }
    return findLastTokenizedAssistantIndex(messages)
}

function estimateCurrentProjection(
    state: SessionState,
    messages: WithParts[],
    compressionOmittedMessageIds: ReadonlySet<string>,
    baseTokens: number,
    counter: OverflowTokenCounter,
    anchorIndex?: number,
    prefixTexts: readonly string[] = [],
): ProjectionComponents {
    const anchorIdx = anchorIndex ?? resolveOverflowAnchorIndex(state, messages)
    const {
        tokens: postReadingGrowth,
        imageMediaTokens,
        toolCount,
    } = estimatePostReadingGrowthForOverflow(
        state,
        messages,
        compressionOmittedMessageIds,
        anchorIdx,
        counter,
        // R7 — the parts already inside a continued O value, from THIS step's bound record. A stale
        // record is refused by the same single home every other consumer uses, so a carried
        // coverage set can never suppress growth for a step it does not belong to.
        coverageFor(boundProjectionTransaction(state)),
        prefixTexts,
    )
    const messageIdTags = estimateMessageIdTagBudget(
        state,
        messages,
        compressionOmittedMessageIds,
    )
    return {
        baseTokens,
        // CP-ICM-reasoning-token-overflow-accounting (§2.5): exact reasoning absent from D, added
        // back here only. `?? 0` guards a legacy/unpopulated carry (non-reasoning models → 0 no-op).
        reasoningCarry: state.contextAwareness.overflowReasoningCarry ?? 0,
        postReadingGrowth,
        imageMediaTokens,
        providerToolOverhead: toolCount * TOOL_RESULT_OVERHEAD,
        // H2 writes after this response: none of that future notice is in THIS request.
        // Tags keep their separate presentation allowance.
        futureIcmInjection: effectiveDelivery(state.requestContext) === "refuse" ? 0 : FUTURE_ICM_INJECTION_BUDGET,
        messageIdTags,
    }
}

export function findLastTokenizedAssistantIndex(messages: WithParts[]): number {
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        const info = msg.info as any
        // Widened predicate (§2.6): output > 0 OR reasoning > 0 — keep the anchor scan in lockstep
        // with the producers so the carry (set from the scan message) and the growth (which skips
        // this anchor's own reasoning) reference the same message.
        if (msg.info.role === "assistant" && hasTokenizedAssistantUsage(info.tokens)) {
            return i
        }
    }
    return -1
}

function estimatePostReadingGrowthForOverflow(
    state: SessionState,
    messages: WithParts[],
    compressionOmittedMessageIds: ReadonlySet<string>,
    anchorIdx: number,
    counter: OverflowTokenCounter,
    /**
     * R7 — parts already inside a continued O value. Excluded here rather than skipped by index,
     * because coverage is a property of PARTS: the same message can hold covered and new parts at
     * once, which no anchor index can express.
     *
     * ii-b-2 — and it is a MAP now, not a set: a covered part carries the form it was priced at, so
     * one that has since been rewritten is charged for the difference instead of skipped outright.
     */
    coverage: ReadonlyMap<string, CoveredProjectionPart> | null = null,
    prefixTexts: readonly string[] = [],
): { tokens: number; imageMediaTokens: number; toolCount: number } {
    // R88's no-reading v2 caller supplies current system/tool-definition text.
    // It belongs to this SAME joined batch, not a separately priced marginal or
    // extra message/tool envelope. Existing reading-relative callers supply none.
    const contents: string[] = [...prefixTexts]
    let messageCount = 0
    let toolCount = 0
    let imageMediaTokens = 0
    /**
     * ii-b-2 — the signed re-pricing of covered parts whose form changed. Kept OUT of `contents`
     * because it is a difference rather than a body: `contents` can only ever add.
     */
    let changedCoveredDelta = 0
    let reasoningGrowth = 0
    const requestModel = selectReplayedRequestModel(
        messages,
        state.requestContext?.servingModel ?? state.replayedRequestModel,
    )
    for (let i = Math.max(0, anchorIdx); i < messages.length; i++) {
        const msg = messages[i]
        if (isMessageOutsideModelView(state, msg, compressionOmittedMessageIds)) continue
        const includeAllParts = anchorIdx === -1 || i > anchorIdx
        let countedThisMessage = false
        // R7 — a message holding ANY covered part was already accounted for in the O value, so its
        // per-message overhead was too. Only a wholly new message earns another one: that is what
        // makes a new part appended to a covered message cost its content and nothing more, while a
        // genuinely new message still costs content + overhead.
        let hadCoveredPart = false
        // CP-ctx-067 §B1: the reading anchor's R is already inside the base/carry.
        if (includeAllParts) {
            const component = replayedReasoningComponent(msg, requestModel)
            const priced = coverage?.get(replayedReasoningComponentId(msg.info.id))
            if (priced) {
                hadCoveredPart = true
                reasoningGrowth += (component?.tokens ?? 0) - (priced.tokens ?? 0)
            } else if (component) {
                reasoningGrowth += component.tokens
                countedThisMessage = true
            }
        }
        for (const part of msg.parts ?? []) {
            const p = part as any
            const contribution = presentedPartContribution(p)
            if (!contribution) continue
            // CP-ctx-058 L9-R1 — AT THE ANCHOR MESSAGE, ONLY ITS FINAL STEP LIES OUTSIDE THE READING.
            //
            // `!includeAllParts` is exactly "this is the anchor message" (the loop starts at
            // `max(0, anchorIdx)`, so `i < anchorIdx` is unreachable). The reading this walk is
            // denominated against was written at that message's LAST step-finish, so a part carried
            // in one of its earlier steps is already inside the base — and a pre-anchor MESSAGE's
            // parts are never visited by this loop at all. Skipping here, BEFORE the covered-part
            // branch as well as before the charge, is what makes those two populations behave
            // identically: an earlier-step part at the anchor is neither charged nor re-priced, it
            // is simply the base's business. Charging it was a standing conservative over-charge
            // (measured 974 → 490 in `postReadingGrowth` for one such part); combined with a
            // partition that also called it pre-anchor, a prune moved both terms and the projection
            // fell by 2S for a saving of S.
            //
            // ONLY `"pre"` SKIPS. `anchorPartSide` answers `null` for an anchor message carrying no
            // step boundary, and this walk's pre-existing answer there was to charge every tool
            // part — so a `null` falls through and is charged, unchanged. The repair applies where
            // the step evidence exists and declines where it does not.
            if (!includeAllParts && anchorPartSide(msg, part) === "pre") continue
            const priced = coverage && typeof p.id === "string" ? coverage.get(p.id) : undefined
            if (priced) {
                // Already inside the O value — but only in the FORM it was priced at.
                hadCoveredPart = true
                const currentFormId = presentedFormIdentity(contribution.kind, contribution.texts)
                if (currentFormId === priced.formId) continue
                if (priced.tokens !== null) {
                    const recounted = tryCountBatch(counter, contribution.texts)
                    if (recounted.ok) {
                        // SIGNED, and deliberately unclamped. A covered part that SHRANK must pull
                        // the projection down: the base still holds its larger form, so clamping
                        // here would keep withholding against capacity that is genuinely free.
                        changedCoveredDelta += recounted.value - priced.tokens
                        imageMediaTokens += contribution.mediaTokens - (priced.mediaTokens ?? 0)
                        continue
                    }
                }
                // §5.4's growth row, taken literally: with no usable price on one side, charge the
                // complete presented AFTER body rather than a difference that would be part
                // measurement and part estimate. Routed through `contents` so the batch's own
                // degradation still applies if the whole count fails as well. No `toolCount` and no
                // per-message overhead — the part's ENVELOPE was already paid for in O; only its
                // body changed.
                contents.push(...contribution.texts)
                imageMediaTokens += contribution.mediaTokens
                continue
            }
            // Tool parts are charged regardless of the anchor rule; everything else at the anchor
            // message is step-start/step-finish scaffolding the reading already priced.
            if (contribution.kind !== "tool" && !includeAllParts) continue
            contents.push(...contribution.texts)
            imageMediaTokens += contribution.mediaTokens
            if (contribution.kind === "tool" && !(part as any).state?.metadata?.icmCounted) toolCount++
            countedThisMessage = true
        }
        if (countedThisMessage && !hadCoveredPart) messageCount++
    }
    // §8 side (a): count post-reading growth with the provider counter (o200k for GPT), not the
    // shared Claude-2 estimateTokensBatch.
    //
    // CP-ctx-058 §5.4 growth row — on a count failure the FAILED TERM degrades to byte length and
    // says so, while `messageCount * PER_MESSAGE_OVERHEAD` is retained. "Byte length only for the
    // failed term, retaining existing structural allowances and clamping" is literal: substituting
    // the whole calculation would silently discard the per-message overhead this projection needs.
    const counted = tryCountBatch(counter, contents)
    return {
        tokens:
            (counted.ok
                ? counted.value
                : degradedBatchTokens(
                      state.overflowBoundEffects?.transaction,
                      "post-reading-growth",
                      contents,
                  )) +
            messageCount * PER_MESSAGE_OVERHEAD +
            // ii-b-2 — added AFTER the degradation branch, never inside it: this term is already a
            // difference of two counted values, so byte-degrading it would mix a measurement with
            // an estimate on the two sides of one subtraction.
            changedCoveredDelta + reasoningGrowth,
        imageMediaTokens,
        toolCount,
    }
}

function estimateMessageIdTagBudget(
    state: SessionState,
    messages: WithParts[],
    compressionOmittedMessageIds: ReadonlySet<string>,
): number {
    let count = 0
    for (const msg of messages) {
        if (isMessageOutsideModelView(state, msg, compressionOmittedMessageIds)) continue
        // CP-040 §4.1 — budget exactly the tags actual insertion will add, by asking the SAME
        // predicate `insertMessageIdContext` asks. This site previously reconstructed the gate
        // inline as `every(p => p.synthetic || p.ignored)`, which was never equivalent to the
        // insertion site's `allIgnored || allSynthetic`: a message holding one
        // synthetic-not-ignored part and one ignored-not-synthetic part satisfies the
        // per-part disjunction while failing both universals, so it was TAGGED and not
        // BUDGETED. That divergence predates this CP and is closed here rather than carried
        // forward — an under-budgeted tag is an overflow projection that reads low.
        if (msg.info.role === "user" && !isVisibleHostUserMessage(msg)) {
            continue
        }
        count++
    }
    return count * MESSAGE_ID_TAG_BUDGET
}

export function buildOverflowWarnings(outcome: OverflowOutcome): OverflowWarning[] {
    if (outcome !== "prevention-failed") return []
    return [
        {
            kind: "prevention-failed",
            message:
                "[ICM] Overflow protection still projects this request above the model input limit after available withholding; the next request may fail.",
        },
    ]
}

function classifyRecoveryTier(
    semantic: string,
    cfg: PluginConfig["contextAwareness"]["overflowProtection"],
): OverflowRecoveryTier {
    if (STORAGE_ONLY_TOOLS.has(semantic)) return "storage-only"
    if (semanticToolInList(cfg.reRunSafeTools, semantic)) return "rerun-safe"
    return "caution"
}

export function collectCandidates(
    state: SessionState,
    config: PluginConfig,
    messages: WithParts[],
    compressionOmittedMessageIds: ReadonlySet<string>,
    resolveActive: () => ActiveRepresentationTable,
    resolveClassifications: () => AsyncCallbackClassificationMap,
    counter: OverflowTokenCounter,
): OverflowCandidate[] {
    const out: OverflowCandidate[] = []
    const overflowConfig = getOverflowConfig(config)
    const transaction = state.overflowBoundEffects?.transaction
    const floorIdx = findReachFloorIndex(
        state,
        overflowConfig,
        messages,
        compressionOmittedMessageIds,
        counter,
    )
    // CP-040 §4.7 — classification runs over the WHOLE array while candidacy is bounded by the
    // reach floor, and the asymmetry is deliberate: a callback correlates through its source Task
    // stub, which routinely sits earlier in history than the floor. Narrowing the classifier's
    // input to the reach window would make deep callbacks fail to classify and silently drop out
    // of candidacy — a reach bug wearing a classification bug's clothes.
    //
    // THE PRE-MANAGEMENT VERDICT IS THE SAME CORRECTION ONE STEP FURTHER, and the sentence above
    // is why it was owed: a stub folded out of the presented array by this step's compress — or a
    // stub whose own tool output this step's prune replaced — is narrowing of exactly the kind
    // that paragraph forbids, differing only in which mechanism removed it. The candidate loop
    // still walks `messages` and slices ITS bytes; only the correlation index is resolved from
    // before management.
    //
    // Still paid only when `task` can actually be withheld, and only inside candidacy, which runs
    // only after the projection has already crossed the trigger. Where the caller supplies the
    // verdict this costs nothing; where it does not, the resolver classifies at most once.
    const classifications = semanticToolInList(overflowConfig.excludedTools, ASYNC_REGION_LOGICAL_TOOL)
        ? undefined
        : resolveClassifications()
    for (let i = floorIdx; i < messages.length; i++) {
        const msg = messages[i]
        if (isMessageOutsideModelView(state, msg, compressionOmittedMessageIds)) continue
        const groupId = msg.info.id || `message-${i}`
        if (classifications) {
            const region = regionCandidateFor(
                state,
                msg,
                i,
                groupId,
                classifications,
                overflowConfig,
                counter,
            )
            if (region) out.push(region)
        }
        for (let partIndex = 0; partIndex < (msg.parts ?? []).length; partIndex++) {
            const part = msg.parts[partIndex]
            const p = part as any
            if (p.type !== "tool" || !p.callID || !p.tool) continue
            if (p.state?.status !== "completed" || typeof p.state.output !== "string") continue
            if (isCompactedToolPart(p)) continue
            if (state.overflowWithheldCallIds.has(p.callID)) continue
            const form = resolveActive().get(p.callID)
            if (!form || !candidateOverflowRecoverable(form)) continue
            if (configuredTool(overflowConfig.excludedTools, p.tool) || hasAttachmentOutput(p)) continue
            // §8 side (b): count BOTH the candidate output AND its replacement notice with the
            // SAME provider counter — they form netSaved = output − notice, subtracted directly from
            // the projection (also provider-counted), so a tokenizer mismatch would make the
            // subtraction a unit mismatch and stop withholding early/late.
            //
            // CP-ctx-058 §5.4 candidate row — DROP, CREDIT ZERO, RECORD, CONTINUE. The loop's own
            // `continue` is the drop: an uncountable candidate is skipped exactly as a non-viable
            // one is, so no new control flow is needed and ordered recovery among the remaining
            // candidates is preserved. What is forbidden is the alternative the removed
            // `countO200k` catch used to supply — a byte before/after difference standing in as
            // removal credit, which credits a saving in a currency the projection is not in.
            const outputAttempt = tryCount(counter, p.state.output)
            if (!outputAttempt.ok) {
                recordDroppedCandidate(transaction, p.callID)
                continue
            }
            const outputTokens = outputAttempt.value
            const tier = classifyRecoveryTier(storedHostToolView(p.tool, undefined).tool, overflowConfig)
            const noticeAttempt = tryCount(
                counter,
                buildOverflowReplacementNotice(p.callID, {
                    tool: p.tool,
                    tier,
                    estimatedTokens: outputTokens,
                }),
            )
            if (!noticeAttempt.ok) {
                recordDroppedCandidate(transaction, p.callID)
                continue
            }
            const noticeTokens = noticeAttempt.value
            const netSaved = Math.max(0, outputTokens - noticeTokens)
            if (netSaved <= 0) continue
            out.push({
                kind: "tool-output",
                callID: p.callID,
                tool: p.tool,
                tier,
                groupId,
                messageIndex: i,
                partIndex,
                outputTokens,
                noticeTokens,
                netSaved,
            })
        }
    }
    return out
}

/**
 * CP-040 §4.7 (DR-7) — one classified callback yields at most one candidate.
 *
 * "ONE CALLBACK, ONE CAP SLOT" HOLDS BY CONSTRUCTION, not by a capping rule: a classified
 * callback exposes exactly one region (the two-hole prior-output shape is DECLINED, never
 * classified), so there is no selection *among* regions to make and nothing here to bound.
 *
 * THE TWO SKIP GATES MIRROR THE CALLID SIBLING'S, and both are load-bearing:
 *
 *   already withheld — the sibling's `overflowWithheldCallIds.has(...)`. Without it a region
 *   would be re-selected every step, double-counting its `netSaved` against a projection that
 *   already reflects the notice.
 *
 *   ordinarily managed — for this region check, `state.manage.regionRevisions[regionKey]`, a
 *   durable journal: once a region earns a revision entry it stays managed for this gate.
 *   Management and withholding are mutually exclusive, and management wins. A region whose
 *   revisions no longer survive is merely not withheld, whereas withholding a region the agent
 *   has already refined would replace the agent's own body with a notice and then measure the
 *   saving against bytes the model was never shown — so keying on durable membership here is
 *   the safe direction. The CallID sibling no longer matches this durability: CP-ctx-054 moved
 *   its check onto the active-representation table (`resolveActive().get(callID)` +
 *   `candidateOverflowRecoverable`; `manage.toolIds`/`extractDistillReplacements` were RETIRED by
 *   CP-ctx-054 and no longer exist on SessionState), which is explicitly survival-filtered — record death restores
 *   `raw-terminal` and makes the output overflow-recoverable again.
 *
 * THE PART IS FOUND BY THE WITNESS'S PartID, not by index 0. Admission fixes a callback's region
 * at the first part today, but addressing by identity is what keeps this correct if a co-located
 * reminder is ever ordered ahead of it — and it is the same PartID the notice, the withholding
 * record and the presentation operation all carry, so one proven address serves all four.
 */
function regionCandidateFor(
    state: SessionState,
    msg: WithParts,
    messageIndex: number,
    groupId: string,
    classifications: AsyncCallbackClassificationMap,
    overflowConfig: PluginConfig["contextAwareness"]["overflowProtection"],
    counter: OverflowTokenCounter,
): OverflowRegionCandidate | null {
    const outcome = classifications.get(msg.info.id)
    if (!isClassifiedAsyncCallback(outcome)) return null

    const target = asyncRegionTargetFor({
        parentMessageId: outcome.witness.parentMessageId,
        partId: outcome.witness.partId,
        region: outcome.value.regionTag,
    })
    if (!target) return null
    const regionKey = asyncRegionKey(target)

    if (state.overflowWithheldRegionKeys.has(regionKey)) return null
    if ((state.manage.regionRevisions[regionKey]?.length ?? 0) > 0) return null

    const parts = msg.parts ?? []
    const partIndex = parts.findIndex((p) => (p as any)?.id === outcome.witness.partId)
    if (partIndex < 0) return null
    const part = parts[partIndex] as any
    if (part.type !== "text" || typeof part.text !== "string") return null

    const partText: string = part.text
    const { bodyStart, bodyEnd } = outcome.value
    if (bodyStart < 0 || bodyEnd < bodyStart || bodyEnd > partText.length) return null

    // §8 side (b) and DR-8's currency rule, in one place so they cannot disagree. The SEMANTIC
    // removed unit is the body alone — that is what the notice reports and what is credited as
    // `withheldTokens` — while `netSaved`, the figure actually subtracted from the projection, is
    // the COMPLETE canonical part before minus after. The envelope appears on both sides and so
    // cancels except for the tokenizer boundary effects DR-8 asks to be represented; no envelope
    // byte is ever claimed as removed. Both use the step's bound `counter`, the same currency the
    // projection is denominated in — the unit mix CP-045 C-4 already paid for.
    //
    // CP-ctx-058 §5.4 candidate row, region arm. FOUR counts have to succeed for this candidate to
    // be viable — body, complete-before, complete-after and notice — and any one of them failing
    // drops the whole candidate with zero credit. Partial success is NOT an option here: crediting
    // a body whose before/after could not be counted would report `withheldTokens` in P while the
    // figure subtracted from the projection came from somewhere else.
    const transaction = state.overflowBoundEffects?.transaction
    const bodyAttempt = tryCount(counter, partText.slice(bodyStart, bodyEnd))
    if (!bodyAttempt.ok) {
        recordDroppedCandidate(transaction, regionKey)
        return null
    }
    const outputTokens = bodyAttempt.value
    const entry: OverflowWithheldRegionEntry = {
        parentSessionId: outcome.witness.parentSessionId,
        parentMessageId: outcome.witness.parentMessageId,
        partId: outcome.witness.partId,
        region: outcome.value.regionTag,
        childSessionId: outcome.value.childSessionId,
        estimatedTokens: outputTokens,
    }
    const notice = buildOverflowRegionReplacementNotice(entry)
    const replacementText = partText.slice(0, bodyStart) + notice + partText.slice(bodyEnd)
    const beforeAttempt = tryCount(counter, partText)
    const afterAttempt = tryCount(counter, replacementText)
    const noticeAttempt = tryCount(counter, notice)
    if (!beforeAttempt.ok || !afterAttempt.ok || !noticeAttempt.ok) {
        recordDroppedCandidate(transaction, regionKey)
        return null
    }
    const netSaved = Math.max(0, beforeAttempt.value - afterAttempt.value)
    if (netSaved <= 0) return null

    return {
        kind: "async-region",
        regionKey,
        entry,
        replacementText,
        // DERIVED, never hardcoded to `"storage-only"`. `task` is in `STORAGE_ONLY_TOOLS` and the
        // R3 classifier runs BEFORE configurable `reRunSafeTools`, so naming `task` there cannot
        // promote a region to R1 — deriving makes DR-7's fixed tier hold by construction and
        // keeps it true if the R3 set is ever edited.
        tier: classifyRecoveryTier(ASYNC_REGION_LOGICAL_TOOL, overflowConfig),
        groupId,
        messageIndex,
        partIndex,
        outputTokens,
        noticeTokens: noticeAttempt.value,
        netSaved,
    }
}

function findReachFloorIndex(
    state: SessionState,
    overflowConfig: PluginConfig["contextAwareness"]["overflowProtection"],
    messages: WithParts[],
    compressionOmittedMessageIds: ReadonlySet<string>,
    counter: OverflowTokenCounter,
): number {
    const contextWindow = state.modelContextLimit ?? getDisplayCeiling(state)
    if (!contextWindow || contextWindow <= 0) return 0
    const reachBudget = contextWindow * resolveReachBackstopPct(overflowConfig, contextWindow)
    let accumulated = 0

    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (isMessageOutsideModelView(state, msg, compressionOmittedMessageIds)) continue
        // §8.2c: the reach floor must share the projection's tokenizer currency — Claude-2's
        // over-count on GPT crosses the budget early → too-shallow floor → missed candidates.
        accumulated += estimateMessageTokensForReach(
            msg,
            counter,
            state.overflowBoundEffects?.transaction,
        )
        if (accumulated >= reachBudget) return i
    }
    return 0
}

function estimateMessageTokensForReach(
    msg: WithParts,
    counter: OverflowTokenCounter,
    transaction?: OverflowProjectionTransaction | null,
): number {
    const contents: string[] = []
    for (const part of msg.parts ?? []) {
        const p = part as any
        if (p.type === "step-start" || p.type === "step-finish") continue
        if (p.type === "tool") {
            contents.push(...extractOverflowToolContent(p))
            for (const attachment of getToolAttachments(p)) {
                appendImageMediaAccounting(attachment, contents)
            }
            continue
        }
        if ((p.type === "text" || p.type === "reasoning") && typeof p.text === "string") {
            contents.push(p.text)
            continue
        }
        const imageTokens = appendImageMediaAccounting(p, contents)
        if (imageTokens > 0) continue
        try {
            contents.push(JSON.stringify(p))
        } catch {
            // Ignore non-serializable plugin metadata.
        }
    }
    // Reach is a search-depth policy, not request projection. Image heuristics do not consume the
    // budget: scanning farther back only exposes recovery candidates. Sanitized metadata remains.
    //
    // CP-ctx-058 §5.4 — THE LABELLED NON-CREDIT SIZING FALLBACK. A failed reach sizing degrades to
    // byte length rather than dropping the message, and "non-credit" is what makes that safe: this
    // figure sets how far back candidacy searches and is never subtracted from the projection, so
    // an over-estimate only shortens the search. Returning 0 would be the dangerous direction —
    // it would let the walk run past the backstop the budget exists to enforce.
    const counted = tryCountBatch(counter, contents)
    return (
        (counted.ok ? counted.value : degradedBatchTokens(transaction, "reach-sizing", contents)) +
        PER_MESSAGE_OVERHEAD
    )
}

/**
 * Add one image to overflow accounting without ever exposing its URL/data payload to a text
 * tokenizer. Top-level user FileParts and tool-result state.attachments both pass through this
 * function, which normalizes them to the same provider-relevant metadata and heuristic allowance.
 */
function appendImageMediaAccounting(media: any, contents: string[]): number {
    if (media?.type !== "file" || typeof media.mime !== "string") return 0
    const mime = media.mime.toLowerCase()
    if (!mime.startsWith("image/")) return 0

    const metadata = {
        type: "image",
        mime,
        ...(typeof media.filename === "string" && media.filename
            ? { filename: media.filename }
            : {}),
    }
    contents.push(JSON.stringify(metadata))
    return HEURISTIC_IMAGE_MEDIA_TOKEN_ALLOWANCE
}

function getToolAttachments(part: any): any[] {
    if (isCompactedToolPart(part)) return []
    return Array.isArray(part.state?.attachments) ? part.state.attachments : []
}

function extractOverflowToolContent(part: any): string[] {
    if (!isCompactedToolPart(part)) return extractToolContent(part)
    return extractToolContent({
        ...part,
        state: { ...part.state, output: COMPACTED_TOOL_OUTPUT_TEXT },
    })
}

function isCompactedToolPart(part: any): boolean {
    return part.state?.status === "completed" && Boolean(part.state?.time?.compacted)
}

function hasAttachmentOutput(part: any): boolean {
    return getToolAttachments(part).length > 0
}

export function selectCandidates(
    candidates: OverflowCandidate[],
    neededTokens: number,
    cfg: PluginConfig["contextAwareness"]["overflowProtection"],
): OverflowCandidate[] {
    const max = cfg.maxWithheldOutputs
    if (max <= 0) return []
    const selected: OverflowCandidate[] = []
    let saved = 0

    for (const tier of TIER_ORDER) {
        let groups = groupCandidates(candidates.filter((c) => c.tier === tier))
        while (groups.length > 0 && selected.length < max && saved < neededTokens) {
            const remainingNeed = neededTokens - saved
            const next = chooseNextGroup(groups, remainingNeed, cfg.deprioritizeBelowTokens)
            if (!next) break
            groups = groups.filter((g) => g !== next)
            const room = max - selected.length
            const candidatesToWithhold =
                next.candidates.length > room
                    ? orderCandidatesByNetSaved(next.candidates).slice(0, room)
                    : orderCandidatesInGroup(next.candidates)
            if (candidatesToWithhold.length === 0) break
            selected.push(...candidatesToWithhold)
            saved += candidatesToWithhold.reduce((sum, c) => sum + c.netSaved, 0)
        }
        if (saved >= neededTokens || selected.length >= max) break
    }

    return selected
}

function groupCandidates(candidates: OverflowCandidate[]): CandidateGroup[] {
    const groups = new Map<string, CandidateGroup>()
    for (const c of candidates) {
        const key = `${c.tier}:${c.groupId}`
        const group = groups.get(key)
        if (group) {
            group.candidates.push(c)
            group.messageIndex = Math.min(group.messageIndex, c.messageIndex)
            group.outputTokens += c.outputTokens
            group.netSaved += c.netSaved
        } else {
            groups.set(key, {
                tier: c.tier,
                groupId: c.groupId,
                messageIndex: c.messageIndex,
                candidates: [c],
                outputTokens: c.outputTokens,
                netSaved: c.netSaved,
            })
        }
    }
    return [...groups.values()]
}

function chooseNextGroup(
    groups: CandidateGroup[],
    remainingNeed: number,
    deprioritizeBelowTokens: number,
): CandidateGroup | null {
    if (groups.length === 0) return null
    const sufficient = groups.filter((g) => g.netSaved >= remainingNeed)
    const pool = sufficient.length > 0 ? sufficient : groups
    return [...pool].sort((a, b) => {
        if (sufficient.length === 0) {
            const trivialDiff =
                Number(a.outputTokens < deprioritizeBelowTokens) -
                Number(b.outputTokens < deprioritizeBelowTokens)
            if (trivialDiff !== 0) return trivialDiff
        }
        const recencyDiff = b.messageIndex - a.messageIndex
        if (recencyDiff !== 0) return recencyDiff
        return b.outputTokens - a.outputTokens
    })[0]
}

function orderCandidatesInGroup(candidates: OverflowCandidate[]): OverflowCandidate[] {
    return [...candidates].sort((a, b) => a.partIndex - b.partIndex)
}

function orderCandidatesByNetSaved(candidates: OverflowCandidate[]): OverflowCandidate[] {
    return [...candidates].sort((a, b) => {
        const savedDiff = b.netSaved - a.netSaved
        if (savedDiff !== 0) return savedDiff
        return a.partIndex - b.partIndex
    })
}
