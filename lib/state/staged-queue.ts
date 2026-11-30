import { validateOutputAuthorityCandidateGraph, type OutputAuthorityCandidateGraph } from "./output-authority-candidate-graph"
import type { AppliedEffectsRecord, StagedApplicationEffects, ToolRevision } from "./types"
// TYPE-ONLY, and that is what keeps this edge free: the import erases at compile time, so no
// runtime `lib/state` -> `lib/messages` dependency is created by naming the valuer's contract here.
import type { CertifiedSiblingValuer } from "../messages/certified-closure-valuation"
import { buildDirectCB3RevisionCandidate, buildCompressInducedRevisionCandidates } from "./output-authority-graded-revisions"
import type { ToolContext } from "@opencode-ai/plugin"
import type {
    ActiveRepresentationTable,
    CompressSummary,
    AuthoredMutationKey,
    BoundaryFreeBlockRemovalDraft,
    BoundaryFreeCommitDraft,
    BoundaryFreeCompressDraft,
    BoundaryFreeRegionRevisionDraft,
    IntentDisposition,
    LegacyCompressRecord,
    ManageOrigin,
    OrdinaryCurrencyEffects,
    OverflowCurrencyEffects,
    PlanError,
    ProviderReadingIdentity,
    QueueCompileResult,
    RawMessageIndex,
    SessionState,
    StagedBlockPruneOperation,
    StagedCompressOperation,
    StagedManagementTool,
    StagedOperation,
    StagedOperationDraft,
    StagedRegionExtractDistillOperation,
    StagedRegionPruneOperation,
    StagedRegionTarget,
    ToolRepresentation,
    UnboundComposedQueuePlan,
    WithParts,
} from "./types"
import type { Logger } from "../logger"
// Type-only: bind imports `compareAuthoredKeys`/`authoredKeyId` from here at RUNTIME, so a
// value import in this direction would close a module cycle. Erased, therefore safe.
import type { BoundCommit } from "./bind"
// `saveSessionState` is deliberately absent: the transactional model removed the
// failure-path snapshot write (the `void ….then()` no-catch outlier at the former :197).
// Nothing is applied on failure, so there is no partial state to snapshot — only
// `markPersistPending` for the stay-open fields, which the coalesced flush persists.
import { markPersistPending } from "./persistence"
import { anchorPartSide } from "./utils"
import { restComposedPlan } from "./composed-plan"
import { stayOpenManagementPhase } from "./phase-lifecycle"
import { prepareStatsForPositiveCredit } from "./ordinary-counter-epoch"
// `allocateBlockId` is deliberately NOT imported: CJ-2 replaced its `max(active)+1`
// allocation with the session high-water. It remains exported for the v3 compatibility
// surface, but the queue must never call it again.
import { addCompressedBlockHeader, upsertCompressedSummary } from "../tools/compress-utils"
import {
    collectExactAncestryOmissions,
    CompressionGraphError,
    composeCompressionJournal,
    degradedCompressRecords,
    sealLegacyRecord,
    validateCompressionGraph,
} from "./compress-journal"
import { findLastTokenizedAssistantIndex } from "../messages/overflow-protection"
import { OrdinaryAccountingError } from "./ordinary-accounting"
// Value import into `lib/state/*` from `lib/messages/utils`, matching the established
// direction at `post-management-baseline.ts:4`; no cycle is closed.
import { getInstructionBeingExecuted } from "../messages/utils"
// CP-040 §3.5.2 — same direction, same absence of a cycle: `async-task-return.ts` reaches back
// into `lib/state` for `CommitBoundary`/`AuthoredMutationKey` and `WithParts` by TYPE ONLY, and
// its two value imports (`state/fingerprints`, `messages/active-representation`) import nothing
// from this module. Verified rather than assumed.
import { asyncRegionTargetFor } from "../messages/async-task-return"
import type { AsyncRegionRevision } from "../messages/async-task-return"
// CP-ctx-054 Addendum 1 Rev3, Lane 3 §3.2 A2 — same established direction as the imports
// above (value import into `lib/state/*` from `lib/messages/*`; no cycle closes). Deliberately
// NOT from `./bind`, which already imports (type-only) from this module — see
// `preserve-parent-resolver.ts`'s file header for why that would close a cycle.
import { buildRawMessageIndex } from "../messages/active-representation"
import { resolvePreserveParents } from "./preserve-parent-resolver"
import { isMessageOutsideModelView, isNativelyCompacted, isReplayExcluded } from "../shared-utils"
// §9.3 Lane 3 item 1 — value import into `lib/state/*` from a sibling `lib/state/*` leaf
// module. Safe direction: `exact-candidate-topology.ts`'s own file header states it imports
// from neither `staged-queue.ts` nor `bind.ts`, so no cycle closes.
import { deriveOutputAuthorityCandidate } from "./exact-candidate-topology"
import { deriveCurrentCompressionSnapshot, isPolicyReadSnapshot, type CurrentCompressionSnapshot } from "./current-compression"

export interface SupersededTarget {
    callID: string
    tool: "prune" | "extract-distill"
    seq: number
    removedOperation: boolean
}

export interface StageOperationResult {
    operation: StagedOperation
    superseded: SupersededTarget[]
    opCount: number
    plannedTotal: number
}

/** Explicit queue applications currently spanning prepare → persist → install, by live state. */
const explicitQueueApplications = new WeakMap<SessionState, number>()

/** A stage reached its commit point while explicit execute-management was applying the queue. */
export class QueueApplicationInFlightError extends Error {
    constructor() {
        super(
            "execute-management is applying the staged queue; this operation was not queued. " +
                "Re-run it after execute-management finishes if management is still active.",
        )
        this.name = "QueueApplicationInFlightError"
    }
}

/** True while one or more explicit queue applications hold this exact live state object. */
export function isExplicitQueueApplicationInFlight(state: SessionState): boolean {
    return (explicitQueueApplications.get(state) ?? 0) > 0
}

/**
 * CP-ctx-054 Addendum 1 Rev3, Lane 3 §3.7.1 — byte-exact application-time failure when a
 * counted compress's preserve target no longer resolves to its containing message.
 *
 * Thrown inside `prepareStagedQueue`'s existing settlement-protected `try`, before compute/
 * apply or exact/CB-3 branching — nothing applies or persists, and the caller's `catch` calls
 * `settleFailedManagementAttempt({stage:"prepare"})` before rethrowing, exactly as every other
 * `prepareStagedQueue` failure does. This is a narrow exception for an affirmative retention
 * commitment that cannot currently be honored, not a conversion of total compilation into
 * universal fail-closed execution — an unrelated invalid compile, or a valid-preserve op with
 * an unresolved exact/CB-3 commit boundary, still degrades through F-7/CB-3 as before.
 */
export class PreserveApplicationError extends Error {
    constructor(refOrCallId: string) {
        super(
            `Cannot apply compress: preserve target ${refOrCallId} no longer resolves to its ` +
                "containing message. Nothing applied; the queue is retained. " +
                "`icm-cmd queue-clear compress` clears every queued compress operation; run it, " +
                "then re-stage the compress work from current refs.",
        )
        this.name = "PreserveApplicationError"
    }
}

/**
 * §3.7.1 — "the agent-facing compound ref from the phase map when available, with the internal
 * call ID only as a diagnostic fallback if that map entry is gone." `manageableIdMap` is
 * ref-to-callID; this is the reverse lookup. It is NOT imported from
 * `lib/tools/queue-result.ts` — `lib/state/*` does not depend on `lib/tools/*`.
 *
 * AND IT IS NO LONGER THE SAME RULE as that file's `refForCallID`, which this docblock used to
 * claim. Both prefer a staged label over the body map, but they search different populations:
 * `refForCallID` scans EVERY staged compress op's labels, because its composition-note caller
 * holds no particular operation; this one consults ONLY the op it was handed, because its caller
 * always has the failing operation in hand and that op's own label is the precise answer. Two
 * implementations of one rule are the hazard this codebase keeps naming — these are deliberately
 * two rules, and the difference is which op's labels are in scope.
 *
 * CP-ctx-061 §3.4 — THE STAGED LABEL COMES FIRST, and the reason is not preference. The body map
 * is now the wrong place to look for the address of a preserved output: compress no longer
 * resolves `preserve` through it, so the whole population this CP makes preservable — an output
 * body protection kept OUT of that map — has no entry there to find. The map reverse-scan is
 * retained as the second source for operations staged before labels existed (or by a fixture
 * that omits them), and the raw CallID remains the truthful floor. Nothing here resolves
 * identity; the CallID is already known and this only chooses how to NAME it.
 */
function refOrCallIdForApplicationFailure(
    state: SessionState,
    op: StagedCompressOperation,
    callId: string,
): string {
    const labelled = op.preserveRefLabels?.find((entry) => entry.callID === callId)
    if (labelled) return labelled.ref
    for (const [ref, mappedCallId] of state.manageableIdMap) {
        if (mappedCallId === callId) return ref
    }
    return callId
}

/**
 * Hold the explicit-application fence across the supplied asynchronous interval.
 *
 * Ref-counting is load-bearing: two host-concurrent execute calls serialize inside the durable
 * lane, but both raise this fence before joining it. Completion of the first must not admit a
 * stage while the second still waits. The `WeakMap` is deliberately process-local and keyed by
 * stable `SessionState` identity, so session retirement needs no second lifecycle registry.
 */
export async function runWithExplicitQueueApplicationFence<T>(
    state: SessionState,
    fn: () => Promise<T> | T,
): Promise<T> {
    explicitQueueApplications.set(state, (explicitQueueApplications.get(state) ?? 0) + 1)
    try {
        return await fn()
    } finally {
        const remaining = (explicitQueueApplications.get(state) ?? 1) - 1
        if (remaining <= 0) {
            explicitQueueApplications.delete(state)
        } else {
            explicitQueueApplications.set(state, remaining)
        }
    }
}

export interface AppliedStagedOperationSummary {
    seq: number
    tool: StagedManagementTool
    plannedDelta: number
    targetCount: number
    beforeTokens: number | null
    afterTokens: number
    blockId?: number
}

export interface ApplyStagedQueueResult {
    removalGuard?: import("../accounting/removal-guard").RemovalAdjustment
    /** CP-ctx-094 C-5: the installed count's credited change (`AppliedEffectsRecord.creditedRelief`); absent when unknown. */
    creditedRelief?: number
    /**
     * CP-ctx-058 §5.3 step 4 — which arithmetic the deltas below are actually in, carried OFF THE
     * APPLIED ARM rather than re-derived by each caller from `bound ? … : …`.
     *
     * A caller cannot compute this any more: whether an unbound application reports committed
     * bytes or the staged plan depends on whether its valuation succeeded, which only
     * `installStagedQueue` knows. It was already a latent proxy defect — `applyStagedQueue`
     * logged with no label at all and therefore reported `V2-staged-placeholder` even when a
     * commit had bound — and this field is what the field-test corpus analysis discriminates the
     * application paths by, so a stale label there is a wrong answer in the evidence.
     */
    representation: StagedApplicationEffects["representation"]
    opCount: number
    totalDelta: number
    preAnchorDelta: number
    postAnchorDelta: number
    perOpSummaries: AppliedStagedOperationSummary[]
}

/** Both forms the guard below has to answer for: a staged block prune before and after `seq`. */
type StagedBlockPruneLike =
    | StagedBlockPruneOperation
    | Omit<StagedBlockPruneOperation, "seq" | "counterEpoch">

/**
 * CP-033 §4.5 — the single home for *"is this the block-domain prune?"*.
 *
 * ONE home, deliberately. `blockGrantKey`'s note records why every key class inside the
 * promotion grant must be minted from one site; the same argument governs a discriminator. Two
 * hand-written `"blocks" in op` tests are two things to keep in agreement, and the one that
 * drifts fails SILENTLY — by taking the wrong branch, not by throwing. This mirrors
 * `createsBlock`, which does exactly this job for the journal's record union.
 *
 * Typed over the draft union as well, because `primaryTargetsFor` runs before a `seq` exists.
 * The predicate still subtracts correctly at `StagedOperation` sites: `StagedPruneOperation`
 * carries no `blocks` and so is assignable to neither member, which leaves it — and only it —
 * standing in the false branch.
 */
export function isBlockPrune(
    op: StagedOperation | StagedOperationDraft,
): op is StagedBlockPruneLike {
    return op.tool === "prune" && "blocks" in op
}

type StagedRegionPruneLike =
    | StagedRegionPruneOperation
    | Omit<StagedRegionPruneOperation, "seq" | "counterEpoch">
type StagedRegionDistillLike =
    | StagedRegionExtractDistillOperation
    | Omit<StagedRegionExtractDistillOperation, "seq" | "counterEpoch">

/**
 * CP-040 §3.5.2 — the single home for *"is this the async-region prune?"*, and its
 * extract-distill sibling below.
 *
 * ONE home each, for `isBlockPrune`'s reason exactly: two hand-written `"regions" in op` tests
 * are two things to keep in agreement, and the one that drifts fails SILENTLY by taking the
 * wrong branch rather than by throwing.
 *
 * Typed over the draft union as well, because `normalizeDraft` and `primaryTargetsFor` both run
 * before a `seq` exists.
 *
 * ORDER MATTERS AT CALL SITES and the type system does not enforce it: three prune variants now
 * share `tool: "prune"`, so a site must subtract BOTH block and region before it may read
 * `op.callIDs`. Reading `isBlockPrune` alone no longer leaves `StagedPruneOperation` standing
 * alone in the false branch — which is why every such site in this file was re-examined rather
 * than assumed still correct.
 */
export function isRegionPrune(
    op: StagedOperation | StagedOperationDraft,
): op is StagedRegionPruneLike {
    return op.tool === "prune" && "regions" in op
}

export function isRegionExtractDistill(
    op: StagedOperation | StagedOperationDraft,
): op is StagedRegionDistillLike {
    return op.tool === "extract-distill" && "region" in op
}

/** Every region target a staged operation carries, in authored order. `[]` for every other op. */
export function regionTargetsOf(
    op: StagedOperation | StagedOperationDraft,
): readonly StagedRegionTarget[] {
    if (isRegionPrune(op)) return op.regions
    if (isRegionExtractDistill(op)) return [op.region]
    return []
}

/**
 * The tools whose own part this resolver can locate.
 *
 * Wider than `StagedManagementTool` because the same scan serves two callers with the same
 * rule: the three STAGING handlers capturing their §2.14 authored position, and
 * `execute-management` resolving CB-3's commit boundary. When the runtime invocation
 * identifier is usable, the scan narrows to the same-tool part carrying that identifier;
 * otherwise it retains name-only matching. Either scan fails closed on 0/≥2 candidates, so
 * giving the commit boundary its own near-duplicate resolver would be two implementations of
 * one rule, free to drift about which part authored a mutation.
 */
export type AuthoredMutationTool = StagedManagementTool | "execute-management"

/**
 * Read the invoking plugin tool call's own identifier from the runtime context.
 *
 * The published `ToolContext` type does not declare `callID`, while OpenCode's current
 * `fromPlugin` bridge populates it at runtime by spreading the internal tool context. That
 * value is the same identifier the resulting tool part carries, which makes it a valid scan
 * key. If the runtime value is absent or unusable, this returns `undefined` and callers retain
 * the name-only scan.
 *
 * The native route's `toolCallId: ctx?.id ?? name` can give same-tool calls identical
 * identifiers if `ctx.id` is absent. An exact scan then returns null on 0/≥2 matches rather
 * than guessing, preserving the fallback's fail-closed result.
 */
export function invocationCallId(toolCtx: ToolContext): string | undefined {
    const callId = (toolCtx as ToolContext & { readonly callID?: unknown }).callID
    return typeof callId === "string" && callId.length > 0 ? callId : undefined
}

/**
 * Resolve a mutating tool's own §2.14 authored position from authoritative raw part order.
 *
 * When `invokingCallId` is supplied, only the part carrying that exact identifier is a
 * candidate. When it is omitted, the resolver retains the name-only scan. The applicable scan
 * fails closed (returns null) on an absent authoring message or an empty or ambiguous candidate
 * set — §4.2's CB-3 rule — rather than attributing a mutation to the wrong invocation.
 */
export function resolveAuthoredKey(
    messages: readonly WithParts[],
    messageId: string,
    tool: AuthoredMutationTool,
    invokingCallId?: string,
): AuthoredMutationKey | null {
    if (!messageId) {
        return null
    }
    const messageOrdinal = messages.findIndex((msg) => msg?.info?.id === messageId)
    if (messageOrdinal < 0) {
        return null
    }
    const message = messages[messageOrdinal]
    const parts = Array.isArray(message.parts) ? message.parts : []

    let found: { partIndex: number; partId: string; callId: string } | null = null
    for (let partIndex = 0; partIndex < parts.length; partIndex++) {
        const part = parts[partIndex] as any
        if (part?.type !== "tool" || part.tool !== tool) {
            continue
        }
        const callId = part.callID
        const partId = part.id
        if (typeof callId !== "string" || !callId || typeof partId !== "string" || !partId) {
            continue
        }
        if (invokingCallId !== undefined && callId !== invokingCallId) {
            continue
        }
        if (found !== null) {
            return null // ≥2 candidates — ambiguous, fail closed (CB-3)
        }
        found = { partIndex, partId, callId }
    }
    if (found === null) {
        return null // 0 candidates — fail closed (CB-3)
    }

    return {
        messageOrdinal,
        // Validates the ordinal rather than ordering it (§2.14); 0 when the host omits it.
        messageCreatedAt: (message.info as any)?.time?.created ?? 0,
        messageId,
        partIndex: found.partIndex,
        partId: found.partId,
        callId: found.callId,
    }
}

/**
 * §2.14's lexicographic authored order: `(messageOrdinal, partIndex, partId, callId)`.
 * `messageCreatedAt`/`messageId` validate the ordinal rather than ordering it.
 *
 * Homed here beside the other authored-key primitives (`resolveAuthoredKey`,
 * `authoredKeyId`) so bind depends on the queue module rather than the reverse.
 */
export function compareAuthoredKeys(a: AuthoredMutationKey, b: AuthoredMutationKey): number {
    if (a.messageOrdinal !== b.messageOrdinal) return a.messageOrdinal - b.messageOrdinal
    if (a.partIndex !== b.partIndex) return a.partIndex - b.partIndex
    if (a.partId !== b.partId) return a.partId < b.partId ? -1 : a.partId > b.partId ? 1 : 0
    return a.callId < b.callId ? -1 : a.callId > b.callId ? 1 : 0
}

/**
 * Stable identity of an authored key, for keying maps without a nested comparison.
 *
 * Fields are NUL-separated rather than concatenated: without a separator,
 * `(ordinal 1, partIndex 12)` and `(ordinal 11, partIndex 2)` would both render `112`.
 */
export function authoredKeyId(key: AuthoredMutationKey): string {
    return `${key.messageOrdinal}\u0000${key.partIndex}\u0000${key.partId}\u0000${key.callId}`
}

/**
 * §6.1 step (6) application order: **authored position governs; arrival order is the
 * fallback.**
 *
 * This is not cosmetic ordering. CJ-2 allocates block IDs in authored order, and CJ-1 then
 * relies on that: *"walk exact records in authored order, of which ascending
 * `createdBlockId` is the realization for block-creating records."* If allocation ran in
 * arrival order while bind sorted records by authored key, the two orders would disagree
 * exactly when they matter and replay position would no longer follow the record IDs.
 *
 * The fallback is real, not defensive. `authoredKey` is OPTIONAL at the intent (Strain-1):
 * `resolveAuthoredKey` legitimately returns null when the authoring message is absent from
 * raw or when the applicable identifier-aware or name-only scan has 0/≥2 candidates (CB-3).
 * A keyless intent can reach a commit only when it is subsumed and therefore emits no record;
 * when it is counted/record-producing, `compileQueue` fails it closed. Either kind can sit in
 * a queue being prepared, so the comparator must total-order the mixed case rather than throw
 * inside a sort.
 *
 * In ordinary operation the two orders AGREE: a tool call staged earlier in the same
 * message has the lower part index, and later messages stage later. They diverge only under
 * the concurrency DD-61's unresolved half addresses — which is precisely why arrival order
 * is documented as what governs there (`mutation-lane.ts`), and why sorting by authored key
 * here costs nothing in the common case.
 */
export function compareStagedOps(a: StagedOperation, b: StagedOperation): number {
    if (a.authoredKey && b.authoredKey) {
        const byAuthored = compareAuthoredKeys(a.authoredKey, b.authoredKey)
        if (byAuthored !== 0) return byAuthored
        return a.seq - b.seq
    }
    // F-11 — the mixed case gets a DEFINED position between the classes, rather than falling
    // through to a `seq` comparison across them. Comparing across was intransitive, and the
    // doc-comment above claims the opposite ("must total-order the mixed case"). Concretely:
    // A(key K1, seq 5), C(key K2, seq 1) with K1 < K2 gives A < C by key; B(keyless, seq 3)
    // gives B < A and C < B by seq — a cycle. `Array.prototype.sort` with an inconsistent
    // comparator is implementation-defined and may return an arbitrary permutation.
    //
    // Keyless sorts LAST. When a keyless op is counted/record-producing, `compileQueue` is
    // invalid and the whole commit degrades; a subsumed keyless op is valid precisely because
    // it emits no draft or record. The two things a degraded batch still does are flat-store
    // application order and BLOCK-ID ALLOCATION, and allocation is persistent and required by
    // CJ-2 to follow authored order. Sorting keyed ops ahead of keyless keeps every allocation
    // in authored order even when an unorderable intent sits in the same queue.
    if (a.authoredKey) return -1
    if (b.authoredKey) return 1
    return a.seq - b.seq
}

/**
 * Stage a validated management operation. Prune/extract-distill primary targets obey
 * per-target last-write-wins; staged compress ranges are deliberately not primary targets.
 */
export function stageOperation(
    state: SessionState,
    draft: StagedOperationDraft,
): StageOperationResult {
    if (state.ordinaryCounterEpoch === null) {
        throw new Error("Ordinary counter epoch is not established")
    }
    const normalized = normalizeDraft(draft)
    const epoch = state.ordinaryCounterEpoch
    // CP-ctx-058 L6b — THE STAGE-TIME LEGACY-BASIS CHECK IS GONE. It compared a draft's
    // `legacyBasis.bodyCounterId` against the initialized registry's legacy counter and its
    // `representation` against `"staged-placeholder"`, throwing "Staged legacy valuation basis does
    // not match the initialized registry". Both operands are retired: `legacyBasis` left
    // `StagedOperationBase` and the twin it identified no longer runs. The ordinary basis is
    // carried by `counterEpoch` below, which every consumer already reads.
    //
    // Validate and restate before supersession: a failed counter packet mutates no queue.
    const valued = stagedDeltasOf(normalized)
    const restated = { ...normalized, plannedDelta: valued } as StagedOperationDraft
    if (isExplicitQueueApplicationInFlight(state)) {
        throw new QueueApplicationInFlightError()
    }
    const superseded: SupersededTarget[] = []
    const seq = nextSeq(state)

    for (const callID of primaryTargetsFor(restated)) {
        superseded.push(...removeSupersededTarget(state, callID))
    }
    // CP-040 §3.5.2 — the sibling key domain's half of last-write-wins. Two loops rather than
    // one because the two domains are keyed differently and each comparison is total within its
    // own domain; a single loop over "targets" would need one string set holding both kinds,
    // which is the shape that makes a collision creatable and undetectable.
    for (const target of regionTargetsOf(restated)) {
        superseded.push(...removeSupersededRegion(state, target.regionKey))
    }

    rebuildStagedPrimaryTargets(state)
    const operation = {
        ...restated,
        seq,
        counterEpoch: epoch,
    } as StagedOperation
    state.stagedOps.push(operation)
    for (const callID of primaryTargetsFor(operation)) {
        state.stagedPrimaryTargets.add(callID)
    }
    state.executeCompletedPendingExit = false
    state.managementActivityGeneration++

    return {
        operation,
        superseded,
        ...stagedTotals(state),
    }
}

/**
 * Clear the whole staged queue, or only one tool's staged operations, then rebuild target gates.
 *
 * When the clear empties the queue this ALSO rests the plan, which single-homes most of §6.1's
 * totality rule: clear-all, scoped clear that removed the last operation, `icm-cmd reset`'s
 * pre-reset clear, and `installStagedQueue`'s post-apply clear all reach the empty state
 * through here. A scoped clear that leaves a remainder cannot be resolved here — the surviving
 * plan must be RECOMPILED against raw messages this function does not have — so its caller
 * owns that recompose (`recomposeStagedPlan`).
 */
export function clearStagedOps(state: SessionState, tool?: StagedManagementTool): void {
    if (tool === undefined) {
        state.stagedOps = []
    } else {
        state.stagedOps = state.stagedOps.filter((op) => op.tool !== tool)
    }
    rebuildStagedPrimaryTargets(state)
    if (state.stagedOps.length === 0) {
        restComposedPlan(state)
    }
}

/**
 * Everything one queue application will change, computed OFF live state.
 *
 * This is deliberately NOT §6.1's `BoundCommitCandidate`. It carries no commit boundary,
 * no authored-key sort, no output-revision or compression-journal records, no bound
 * fingerprint, and no recomputed dual-currency effects — those arrive with bind (§15
 * steps 5-6) and this type must not be mistaken for them. What it does deliver is the
 * property those depend on and DD-61's `required` half names: computation completes
 * before any live mutation, so a throw leaves live state untouched.
 */
/**
 * The accounting an operation class contributes, held separable from the candidate totals so a
 * route that cannot honestly apply that class can withhold it whole. One shape for both
 * withholdable classes (block removals, region applications) rather than two that must be kept
 * in agreement: `withheldStagedEffectsOf` sums them and `applyStagedQueue` subtracts the sum
 * once, so adding a third class cannot half-land.
 */
export interface WithheldStagedEffects {
    seqs: number[]
    totalDelta: number
    preAnchorDelta: number
    postAnchorDelta: number
    creditedTokens: number
}

/**
 * Sum the withholdable classes into the one aggregate `applyStagedQueue` subtracts. Summing
 * rather than subtracting each in turn keeps the arithmetic single-pass and, more importantly,
 * keeps `seqs` a single list — the `perOpSummaries` filter and the `opCount` reduction both read
 * it, so two lists would be two chances to filter one and not the other.
 *
 * The classes are disjoint by construction: `computeQueueApplication` accumulates into exactly
 * one branch per operation, so no `seq` can appear twice and no delta is double-subtracted.
 */
/**
 * Gate C re-audit 3 — §6.2's subsumption rule for the REGION domain, derived at compile from the
 * surviving effective set.
 *
 * A region whose callback message a same-batch compress removes can never render its refinement:
 * the message leaves the request whole. Its saving is therefore already inside that compress's
 * removed mass — which, since re-audit 3, is the COMMITTED representation of everything the
 * compress removes — so counting the region's delta as well counts the same bytes twice.
 *
 * PER TARGET, NOT PER OPERATION, and the granularity is a correctness requirement rather than a
 * refinement. `intentDispositions`' `subsumed` verdict makes `compileQueue` `continue` before it
 * drafts any record, which is right for a synchronous target that leaves with its parent. A
 * region PRUNE can carry several targets across several callbacks, so a compress covering only
 * some of them would, under a per-operation verdict, silently drop the SURVIVING targets'
 * refinements — a representation change smuggled in by an accounting rule. Returning a signed
 * portion instead keeps record drafting untouched and zeroes exactly the covered part: an op
 * whose targets are all covered contributes nothing, and a mixed op contributes only its
 * survivors. That closes the partial case by construction rather than by refusing it.
 *
 * Derived from THIS BATCH's surviving operations every time it is asked, never captured at
 * staging. That is the whole point of re-audit 3: late insertion, last-write-wins replacement and
 * partial supersession change the answer, and an answer computed here always reflects the change.
 */
/**
 * Gate C re-audit 4 — THE SINGLE AUTHORITATIVE CONTRIBUTION DERIVATION.
 *
 * Every consumer of "what does this operation actually contribute" reads this one producer:
 * `compileQueue`'s bound V1/V3 effects and its record drafting, `computeQueueApplication`'s
 * candidate V2 aggregates and credit — and therefore, transitively, overflow's tier-zero
 * application (the v2 floor, `host/v2/floor.ts`, built on `prepareStagedQueue`; v1's
 * `applyQueueOnOverflowPreflight` consumed the returned V2 arm directly until it was removed from
 * the 3.x line) and the detached persistence projection (which runs the same install). Re-audit 4's two blockers were both consequences of separate arithmetic homes:
 * synchronous subsumption reached the compiled effects and a late degraded wrapper, but not the
 * candidate aggregates that overflow and durable credit read, and a multi-target prune was
 * classified by `targetsOf(op)[0]` alone.
 *
 * PER TARGET, FOR BOTH DOMAINS. A prune may carry several call IDs that straddle a compress
 * boundary. The covered ones leave with their parent and must contribute nothing; the surviving
 * ones keep BOTH their delta and their representation — an operation-level verdict silently
 * dropped the survivor's stub on the exact route while still reporting the prune as applied, which
 * is a representation defect rather than an accounting one. `survivingCallIds` is what the drafting
 * loop iterates for exactly that reason.
 *
 * CONSERVATIVE WHERE THE SPLIT IS UNAVAILABLE. A multi-target prune carries `targetDeltas`, and
 * production staging populates it. If a mixed operation ever reached here without it, the covered
 * portion cannot be separated, so the whole operation's delta is withheld while its surviving
 * targets still draft. That under-credits, which over-projects — the direction the model input
 * limit can absorb — and it never drops a refinement.
 */
export interface CountedContribution {
    /** Counted signed ordinary delta, net of every subsumed target. */
    ordinary: number
    /** Nonnegative lifetime credit for the counted part only. */
    credit: number
    /** Synchronous targets that must still be drafted and rendered. */
    survivingCallIds: readonly string[]
    /** True when nothing of this operation is counted — its line reports subsumed. */
    fullySubsumed: boolean
}

/**
 * Gate C re-audit 4 — the ONE test for "does a same-batch compress swallow this synchronous
 * target", shared by the arithmetic producer and the agent-facing verdict so the two cannot
 * disagree about what subsumed means.
 *
 * TWO SIGNALS, DELIBERATELY. `manageableToolIds` is the compress's own enumeration of the outputs
 * it swallows and is the incumbent authority — it is present even where no raw index is (unit
 * fixtures, and any caller that legitimately has no transcript). Parent-message membership catches
 * a target the compress removes by taking its whole message without listing the call ID. Requiring
 * BOTH would silently un-subsume whichever case the other signal misses; requiring EITHER is what
 * makes the rule total.
 *
 * `preserveCallIds` overrides both: a compound-preserved target's parent is retained, so its stub
 * really is visible in the compressed view and it keeps its own delta and credit.
 */
function coveredSynchronousTargets(
    ops: readonly StagedOperation[],
    messages: readonly WithParts[],
): (callId: string) => boolean {
    const swallowedCallIds = new Set<string>()
    const preservedCallIds = new Set<string>()
    const removedMessageIds = new Set<string>()
    for (const op of ops) {
        if (op.tool !== "compress") continue
        for (const callID of op.manageableToolIds) swallowedCallIds.add(callID)
        for (const callID of op.preserveCallIds) preservedCallIds.add(callID)
        for (const messageId of op.manageableMessageIds) removedMessageIds.add(messageId)
    }
    let raw: RawMessageIndex | undefined
    return (callId: string): boolean => {
        if (preservedCallIds.has(callId)) return false
        if (swallowedCallIds.has(callId)) return true
        if (removedMessageIds.size === 0 || messages.length === 0) return false
        raw ??= buildRawMessageIndex(messages as WithParts[])
        const parent = raw.toolsByCallId.get(callId)?.parentMessageId
        return parent !== undefined && removedMessageIds.has(parent)
    }
}

export function countedContributions(
    ops: readonly StagedOperation[],
    messages: readonly WithParts[],
): Map<number, CountedContribution> {
    const removedMessageIds = new Set<string>()
    for (const op of ops) {
        if (op.tool !== "compress") continue
        for (const messageId of op.manageableMessageIds) removedMessageIds.add(messageId)
    }
    const regionPortions = regionSubsumedPortion(ops)
    const contributions = new Map<number, CountedContribution>()
    const coversCallId = coveredSynchronousTargets(ops, messages)

    for (const op of ops) {
        const staged = stagedDeltasOf(op)
        const regionPortion = regionPortions.get(op.seq)
        let ordinary = staged - (regionPortion ?? 0)
        let surviving = targetsOf(op)
        let fullySubsumed = false

        // Not gated on `removedMessageIds`: a compress can swallow a listed call ID while
        // preserving parents, so the message-set can be empty while coverage is real.
        if (!isBlockPrune(op) && op.tool !== "compress") {
            const targets = targetsOf(op)
            if (targets.length > 0) {
                const covered = targets.filter(coversCallId)
                surviving = targets.filter((callId) => !covered.includes(callId))
                if (covered.length === targets.length) {
                    ordinary = 0
                    fullySubsumed = true
                } else if (covered.length > 0) {
                    const perTarget = (op as { targetDeltas?: Readonly<Record<string, number>> })
                        .targetDeltas
                    if (perTarget) {
                        for (const callId of covered) {
                            ordinary -= perTarget[callId] ?? 0
                        }
                    } else {
                        // Split unavailable — withhold the whole counted delta, keep the drafts.
                        ordinary = 0
                    }
                }
            }
        }

        contributions.set(op.seq, {
            ordinary,
            credit: Math.max(0, ordinary),
            survivingCallIds: surviving,
            fullySubsumed,
        })
    }
    return contributions
}

export function regionSubsumedPortion(ops: readonly StagedOperation[]): Map<number, number> {
    const removedMessageIds = new Set<string>()
    for (const op of ops) {
        if (op.tool !== "compress") continue
        for (const messageId of op.manageableMessageIds) removedMessageIds.add(messageId)
    }

    const portions = new Map<number, number>()
    if (removedMessageIds.size === 0) return portions
    for (const op of ops) {
        let ordinary = 0
        for (const target of regionTargetsOf(op)) {
            if (!removedMessageIds.has(target.parentMessageId)) continue
            ordinary += target.beforeTokens - target.afterTokens
        }
        if (ordinary !== 0) portions.set(op.seq, ordinary)
    }
    return portions
}

function withheldStagedEffectsOf(...classes: WithheldStagedEffects[]): WithheldStagedEffects {
    const total: WithheldStagedEffects = {
        seqs: [],
        totalDelta: 0,
        preAnchorDelta: 0,
        postAnchorDelta: 0,
        creditedTokens: 0,
    }
    for (const part of classes) {
        total.seqs.push(...part.seqs)
        total.totalDelta += part.totalDelta
        total.preAnchorDelta += part.preAnchorDelta
        total.postAnchorDelta += part.postAnchorDelta
        total.creditedTokens += part.creditedTokens
    }
    return total
}

export interface QueueApplicationCandidate {
    perOpSummaries: AppliedStagedOperationSummary[]
    totalDelta: number
    preAnchorDelta: number
    postAnchorDelta: number
    /** Off-live queue scratch: certified starting blocks plus this batch's new stored bytes.
     * Bind/degrade read the newly allocated entries; this array never certifies public reach. */
    compressSummaries: CompressSummary[]
    /** CJ-2 high-water AFTER this batch's allocations. Only ever moves forward. */
    nextCompressBlockId: number
    /**
     * CP-033 §4.5 — seq → the block ID this batch allocated for that block-prune's REMOVAL
     * record.
     *
     * Its own channel, NOT `perOpSummaries[].blockId`. That field is the agent-visible *"this
     * operation created block bN"* — `formatGroupedExecutionLines` renders it as `(block b7)` —
     * and a removal creates nothing, so putting an allocated ID there would tell the agent a
     * block exists that it can neither see nor address. Bind reads the allocation back from
     * here for the same reason it reads compress allocations back from `perOpSummaries`: real
     * IDs are allocated exactly once, by the CJ-2 preflight, and two allocators over one
     * counter is the drift §2.15's "established inversion" is made of.
     */
    removalBlockIdBySeq: Map<number, number>
    /**
     * CP-033 B-1 — every effect a block prune contributes, held SEPARABLE from the totals.
     *
     * Block removal requires an exact consumption record; CB3 has no honest unanchored removal
     * form. Withhold its accounting and visible result as well as its graph effect when no bound
     * commit exists. Addressing and rendering both derive from that graph, never queue scratch.
     */
    blockRemovals: WithheldStagedEffects & { blockIds: number[] }
    /**
     * Gate C re-audit R3 — every effect a REGION operation contributes, held separable for the
     * same reason and by the same rule as `blockRemovals` above.
     *
     * A region's canonical text is written by the sibling materializer from the region journal,
     * and ONLY `installBoundCommit` installs that journal (`regionRevisions`/`regionEvidence`).
     * `buildDegradedCommitCandidate` has no region arm and cannot honestly grow one: CB-3 carries
     * no commit boundary, and a region revision needs the re-derived witness a bound commit
     * verifies. So on the unbound route the replacement is never installed and the callback stays
     * byte-identical to raw — while the candidate still reported the operation applied, credited
     * its full saving in both currencies, counted it, cleared the queue and armed a baseline. A
     * phantom saving, durable across restart because persistence faithfully records it.
     *
     * Withholding is the disposition already chosen for an operation that cannot honestly apply.
     * Fabricating unanchored region evidence is the alternative and is refused: it would invent a
     * survival claim no commit backs.
     */
    regionApplications: WithheldStagedEffects & { regionKeys: string[] }
    // `regionDependencyAdjustment` was REMOVED by Gate C re-audit 3. It reversed, at application,
    // what a compress had absorbed from a staged region at STAGING — correct only while the two
    // queues matched. Late insertion (`a₀ = 0`), last-write-wins replacement (`a₀ ≠ a₁`) and
    // partial supersession each falsify that, and the absorbed value cannot be recovered from the
    // surviving array. The dependency is now removed at its source instead: a compress prices the
    // committed representation, and a covered region is subsumed per target
    // (`regionSubsumedPortion`), so there is nothing left to reverse.
    extractDistillReplacements: Array<[string, string]>
    manageToolIds: string[]
    manageMessageIds: string[]
    origins: Array<[string, ManageOrigin]>
    /** Sum of nonnegative planned deltas, folded into stats on install. */
    creditedTokens: number
    // Gate C re-audit 5 (C5-B1) — the SURVIVOR decision, carried for the degraded writer.
    // `countedContributions` already answers "does this direct target survive its same-batch
    // compress?" per target, and the bound compiler drafts from it (`survivingCallIds`). The CB-3
    // writer could not: it received only `candidate`, so it re-derived coverage from removed
    // parents alone and appended a CB-3 revision for a target whose parent merely SURVIVED —
    // rendering a replacement the accounting had already subsumed to zero. Carrying the decision
    // here is the same discipline `manageMessageIds` already serves (see `directIds`): one
    // derivation, read by both writers, rather than a second loop free to diverge.
    survivingDirectCallIds: string[]
    /**
     * CP-ctx-058 §5.3 step 5 — seq → which side of the MANAGEMENT ANCHOR this intent fell on.
     *
     * Carried for the same reason `survivingDirectCallIds` is: bind needs a decision this
     * function has already made, and a second derivation is free to diverge from the first.
     * Bind applies the real-summary correction per intent, so it must place each correction on
     * the anchor side that intent's delta was counted into — and `isPreAnchorOperation` is the
     * ONE home for that question (it resolves block prunes by their anchor message and regions
     * by their callback parent, neither of which a naive call-ID scan finds). Re-deriving it in
     * bind would mean a second classifier over a different message array, which is exactly the
     * drift this codebase keeps having to correct.
     *
     * TOTAL over the ops this candidate was computed from: the loop below records every entry,
     * and bind reads it only for seqs present in its own per-intent map, which is built from the
     * same `effectiveOps`. A corrected seq missing from here is a producer inconsistency, and
     * bind fails closed on it rather than silently choosing a side — the direction of a
     * misplaced correction changes the reported request size on the transport floor.
     */
    preAnchorBySeq: Map<number, boolean>
    /**
     * CP-ctx-058 §5.3 step 4 — seq → the COUNTED contribution this candidate's totals were built
     * from, carried for the same reason `preAnchorBySeq` is.
     *
     * The DEGRADED route has to credit under the same per-intent rule the bound route does, and
     * that rule is `max(0, before − committedAfter)` PER INTENT — not an aggregate correction
     * applied to a total, because `max(0, …)` does not distribute over a sum. Without the
     * per-intent contributions here, the unbound install could only subtract in aggregate and
     * would credit a different number than the bound install for the same queue. Bind reads the
     * equivalent from its own `plan.ordinaryEffects.perIntent`; this is the unbound twin of that
     * map, taken from the ONE producer (`countedContributions`) both arms already read.
     */
    contributionsBySeq: Map<number, CountedContribution>
}

/**
 * A prepared, not-yet-installed queue application.
 *
 * `ops` is retained alongside the candidate because obligation 2 is gated on the attempt
 * having been NONEMPTY, and after `clearStagedOps` the queue can no longer answer that.
 *
 * `effectiveOps` is what this application will ACTUALLY perform (CP-037 B-1F). The two differ
 * only when apply-time current-turn exclusion rewrites or drops an operation; see
 * `deriveEffectiveOps`. The distinction is load-bearing in both directions: the ATTEMPT
 * governs settlement (an attempt was made, so it must settle and the queue must clear), while
 * the EFFECT governs every representation and every currency (what applied, what it cost, and
 * what may be credited for it).
 */
export interface PreparedQueueApplication {
    raw: RawMessageIndex
    ops: StagedOperation[]
    effectiveOps: StagedOperation[]
    candidate: QueueApplicationCandidate
    /**
     * Throw-checked CB-3 floor+record candidate. `prepareStagedQueue` initializes this to null;
     * `prepareDegradedCommitCandidate` fills it only AFTER bind has established that no exact
     * commit exists. The later projection and live install then consume the SAME sealed bytes
     * and remain no-throw.
     */
    degradedCommitCandidate: DegradedCommitCandidate | null
}

// Compile-time proof that the bound-vs-degraded decision has been made. The symbol is private:
// callers cannot fabricate readiness and must pass through `prepareDegradedCommitCandidate`.
const COMMIT_READY_QUEUE: unique symbol = Symbol("icm.commit-ready-queue")
export interface CommitReadyQueueApplication extends PreparedQueueApplication {
    readonly [COMMIT_READY_QUEUE]: true
}

/**
 * What one message costs in the ordinary counter, supplied by the caller.
 *
 * CALLER-SUPPLIED for the same recorded reason `bindPreparedQueue` takes `countSummaryTokens`:
 * `token-utils` imports the `./state` barrel and the barrel re-exports THIS module, so any
 * route from here to a tokenizer closes a runtime cycle. (`state/post-management-baseline.ts`
 * imports `token-utils` safely precisely because the barrel does not re-export it.)
 *
 * `measureMessageTokensFor` in `tools/compress.ts` is the ONE production implementation, and
 * it is `sumRemovedMessages` over a single message — deliberately the very function whose sum
 * produced `liveRemoved` at stage time, so the subtraction below is dimensionally identical to
 * the addition it reverses rather than a second opinion about what a message weighs.
 *
 * CP-ctx-058 L6b — the return type was `number | BodyCountPair`, the union that let a caller
 * supply either one currency or the twin's pair. One currency remains, so the union collapses.
 */
export type MeasureMessageTokens = (message: WithParts) => number

/**
 * Derive an intent's delta from the surviving primitive populations, never aggregate coincidence.
 *
 * ⚠ CP-ctx-058 L6b — WAS `BodyCountPair`, AND EVERY GUARD HERE WAS A LEGACY GUARD. Each arm tested
 * the presence of the TWIN's witness — `target.legacyTokens !== undefined`, `op.region.legacyTokens`,
 * `op.legacyTokens` — even though the ordinary terms it derived beside them (`beforeTokens`,
 * `afterTokens`, `originalTokens`, `replacementTokens`, `liveRemoved`, `newSummaryTokens`) are
 * REQUIRED fields that are always present. So the ordinary derivations are now unconditional, and
 * that is a widening rather than a loosening: an operation whose legacy witness happened to be
 * absent used to fall through to the aggregate `plannedDelta` even though its per-target ordinary
 * populations were right there.
 *
 * THE FAIL-CLOSED THROW RETIRES WITH THE PAIR. "Modern ordinary operation lacks paired per-target
 * legacy valuation" fired when a MODERN epoch could not produce a legacy counterpart for a
 * `plannedDelta` denominated in modern arithmetic. There is one currency now, and `plannedDelta` is
 * already in it at every stage site, so the aggregate fallback is simply correct rather than a
 * mismatched pair — and the `epoch` parameter it tested goes with it.
 *
 * The per-target derivation still leads, because the two genuinely differ after partial
 * supersession: `plannedDelta` was computed over the target set as it stood at staging, while the
 * per-target populations are what actually survived.
 */
function stagedDeltasOf(op: StagedOperation | StagedOperationDraft): number {
    if (isBlockPrune(op) && op.blocks.every((target) => target.tokens !== undefined)) {
        return op.blocks.reduce((sum, target) => sum + target.tokens!, 0)
    }
    if (isRegionPrune(op)) {
        return op.regions.reduce(
            (sum, target) => sum + target.beforeTokens - target.afterTokens,
            0,
        )
    }
    if (isRegionExtractDistill(op)) {
        return op.region.beforeTokens - op.region.afterTokens
    }
    if (
        !isBlockPrune(op) &&
        !isRegionPrune(op) &&
        op.tool === "prune" &&
        op.targetDeltas &&
        op.callIDs.every((id) => op.targetDeltas![id] !== undefined)
    ) {
        return op.callIDs.reduce((sum, id) => sum + op.targetDeltas![id], 0)
    }
    if (!isRegionExtractDistill(op) && op.tool === "extract-distill") {
        return op.originalTokens - op.replacementTokens
    }
    if (op.tool === "compress") {
        return op.liveRemoved === null ? 0 : op.liveRemoved - op.newSummaryTokens
    }
    return op.plannedDelta
}

/**
 * CP-037 B-1F — derive the ONE effective apply-time operation set.
 *
 * B-1 established the property: a compress staged while message A was safe must not remove A
 * once A has BECOME the instruction being executed (OpenCode revert cleanup removes the
 * then-current message without invoking compaction, so neither grant nor queue is cleared; an
 * attachment-only all-synthetic next prompt carries no authored part, so `getInstructionBeing-
 * Executed` walks past it and A is the live instruction again).
 *
 * CP-040 §4.1 rewrote the witness's second clause from a PROXY into a definition. It used to
 * read "skipped by `getLastUserMessage`, exposing A as current by ICM's own proxy" — true, but
 * true by coincidence, and CP-040 ends the coincidence by delivering async task returns into
 * that same position. Selecting by authorship makes A's re-exposure the selector's stated
 * behaviour rather than a side effect of one, and it extends the witness: a delivered async
 * callback re-exposes A exactly as an attachment-only prompt does.
 *
 * B-1's first implementation filtered only `candidate.manageMessageIds` — the candidate's
 * direct omission list — and that was only one of CP-038's two representations of a
 * compression. Bind recompiles from
 * the staged operation, `compressDraftFor` copies `op.manageableMessageIds` into
 * `removable`/`omitted`, and the resulting exact record is the one replay reads: the journal,
 * not the candidate list, is render authority. So the excluded message came straight back on both
 * production paths, and the committed witness could not see it because it drove
 * `applyStagedQueue`, the no-journal wrapper with no production caller.
 *
 * The repair is to exclude ONCE, here, and let the rewritten operation feed every downstream
 * consumer — `computeQueueApplication`'s candidate, `compileQueue`/`compressDraftFor`'s drafts
 * and the bound exact record, both currencies' per-intent and total effects, the stats credit,
 * and the baseline/reset qualification that reads them. One derivation, so a representation
 * added later inherits the exclusion instead of having to remember it.
 *
 * TWO CURRENCIES, both recomputed rather than inherited. Excluding a message without restating
 * its value leaves the operation claiming savings it no longer produces, which over-credits
 * stats, arms the sticky baseline too low, and lets overflow report a post-apply count reduced
 * by bytes that are still there — the one error direction the transport floor cannot absorb.
 * `liveRemoved` therefore loses the withheld message's measured weight and `plannedDelta` is
 * restated from it; every total (`totalDelta`, the pre/post-anchor split, `creditedTokens`,
 * `finalSignedDelta`, `nonnegativeManagedCredit`) is a sum over these fields and so corrects
 * itself, and `targetCount` falls out of the rewritten set.
 *
 * WITHOUT A MEASURER the operation takes the ESTABLISHED DD-5 degradation rung instead:
 * `liveRemoved = null`, `plannedDelta = 0` — claim nothing rather than claim wrong. This is
 * the same disposition `compress.ts` already applies when its stage-time estimate cannot be
 * computed, and it errs by UNDER-crediting, which leaves the post-apply estimate high and
 * overflow conservative. A `() => 0` default was rejected for failing in the opposite
 * direction, silently.
 */
export function deriveEffectiveOps(
    ops: readonly StagedOperation[],
    messages: WithParts[],
    logger: Logger,
    measureMessageTokens?: MeasureMessageTokens,
): StagedOperation[] {
    // Resolved at most once per application, and only if some operation actually carries the
    // guard regime — under `protectedUserMessages: false` nothing here may fire at all (A-7).
    //
    // CP-040 §4.1 — RE-SELECTS on authorship. It does not gate an already-selected message: an
    // interim shape did exactly that (a `!isUserAuthoredMessage(live)` conjunct below), and a
    // conjunct can only decline to exclude. It cannot find the message the guard is FOR. With a
    // delivered async task return sitting last, gating leaves the real instruction unselected
    // and therefore unprotected — the fail-open half of the defect. Re-selection closes both
    // halves with one question.
    let instruction: WithParts | null | undefined
    const resolveInstructionBeingExecuted = (): WithParts | null => {
        if (instruction === undefined) {
            instruction = getInstructionBeingExecuted(messages)
        }
        return instruction
    }

    const effective: StagedOperation[] = []
    /**
     * CP-033 §4.7's APPLY-TIME half — the authoritative one.
     *
     * Routed through every admission rather than only the rewritten path, deliberately: §4.7
     * requires the guard where the view is authoritative, and a check that ran only on the
     * branch that happens to rewrite would be one more thing to remember. On an unrewritten
     * operation it is a no-op, because the stage-time conjunction already rejected the
     * degenerate case.
     *
     * THE CROSS-CP INTERACTION THIS EXISTS FOR: the exclusion performed just below is CP-037's,
     * and it can strip a compress's raw-message relief while leaving the block anchor and the
     * block set untouched. A compress that legitimately staged — one carried block PLUS real
     * conversation to consolidate — then arrives here as exactly the identity-only re-wrap §4.7
     * forbids, allocating a successor ID and consuming the predecessor's identity while
     * removing nothing. Neither CP could see this alone: CP-033 reasons about the block set,
     * CP-037 about user-message protection, and the interaction is that one CP's exclusion
     * falsifies the other's precondition.
     *
     * DROPPED rather than thrown, matching the sibling disposition immediately below: the queue
     * still clears, so a dropped operation cannot re-drop forever.
     */
    const admit = (candidate: StagedOperation): void => {
        if (candidate.tool === "compress" && degeneratesToIdentityRewrap(candidate)) {
            logger.debug("Staged compress dropped at application — identity-only re-wrap", {
                seq: candidate.seq,
                carriedBlockIds: candidate.consumedBlockIds,
            })
            return
        }
        effective.push(candidate)
    }
    for (const op of ops) {
        if (op.tool !== "compress" || !op.guardCurrentTurn) {
            admit(op)
            continue
        }
        const live = resolveInstructionBeingExecuted()
        // The exclusion applies to the message `protectedUserMessages` actually governs, which
        // is the class the STAGE-TIME sibling tests (`compress.ts`: `protectedUserMessages &&
        // isUserAuthoredMessage(msg) && …`). Both halves now ask ONE question of ONE selector,
        // rather than two questions that merely coincided.
        //
        // THE INTERIM CONJUNCT IS GONE, and its removal is not a relaxation. It read
        // `!isUserAuthoredMessage(live)` over a message `getLastUserMessage` had already
        // chosen; every message this selector returns satisfies that predicate by
        // construction, so keeping it would be dead code asserting a property of the selector
        // at its consumer. What the conjunct could never do is find the instruction when the
        // positional selector had walked past it — a delivered async callback sitting last left
        // the real instruction unselected, and a conjunct on the wrong message cannot protect
        // the right one.
        //
        // A `!promoted` conjunct was CONSIDERED AND REJECTED, and that rejection still stands.
        // B-1 exists precisely because a PROMOTED message can become current again (`types.ts`
        // `guardCurrentTurn`: "an earlier promoted message becomes current by ICM's own
        // proxy"), so stripping a promoted live message is the guard's purpose, not a defect in
        // it. Keying on authorship keeps B-1 whole — an ICM-generated or host-synthetic
        // submission still leaves the earlier authored message live, and it is still stripped.
        if (!live || !op.manageableMessageIds.includes(live.info.id)) {
            admit(op)
            continue
        }

        const surviving = op.manageableMessageIds.filter((id) => id !== live.info.id)

        // The apply-time counterpart of the stage-time empty-removal guard in `compress.ts`.
        // With nothing left to remove, applying this operation would allocate a block and
        // inject a summary against no removal at all — net context GROWTH, the exact inverse of
        // what it was staged to do. It is dropped rather than applied; the queue still clears,
        // so a dropped operation cannot re-drop forever.
        if (surviving.length === 0 && op.manageableToolIds.length === 0) {
            logger.debug("Staged compress dropped at application — no target survives", {
                seq: op.seq,
                withheldMessageId: live.info.id,
            })
            continue
        }

        let liveRemoved = op.liveRemoved
        if (liveRemoved !== null) {
            if (measureMessageTokens) {
                liveRemoved = Math.max(0, liveRemoved - measureMessageTokens(live))
            } else {
                liveRemoved = null
            }
        }
        // Signed, exactly as `compress.ts` computes it at stage time: growth must stay visible.
        const plannedDelta = liveRemoved === null ? 0 : liveRemoved - op.newSummaryTokens

        const removedByMessage = op.removedByMessage ? new Map(op.removedByMessage) : undefined
        removedByMessage?.delete(live.info.id)
        let removedComponents = op.removedComponents
        if (removedComponents && op.liveRemoved !== null && liveRemoved !== null) {
            const excluded = op.liveRemoved - liveRemoved
            const framing = Math.max(0, removedComponents.framing - excluded)
            removedComponents = {
                reasoning: removedComponents.reasoning,
                framing,
                ordinary: Math.max(
                    0,
                    removedComponents.ordinary - Math.max(0, excluded - removedComponents.framing),
                ),
            }
        }

        logger.debug("Current-turn message withheld from queue application", {
            seq: op.seq,
            messageId: live.info.id,
            targetCount: surviving.length,
            plannedDelta,
            valued: measureMessageTokens !== undefined,
        })

        admit({
            ...op,
            manageableMessageIds: surviving,
            removedComponents,
            removedByMessage,
            liveRemoved,
            plannedDelta,
        })
    }
    return effective
}

/**
 * CP-033 §4.7 — has this compress degenerated into a pure re-wrap of one carried block?
 *
 * The same conjunction the stage-time guard applies, re-asked against the operation as it will
 * ACTUALLY apply. The three stage-time-static terms travel on `semanticGuard`; the two that can
 * change between staging and application — the manageable tool and message sets — are read from
 * the operation itself, which is the whole point.
 *
 * DELIBERATELY NOT A TOKEN TEST, exactly as at stage time. ICM optimizes capability, not token
 * reduction: a stale 2,000-token block replaced by a sharper 2,100-token synthesis is a GOOD
 * operation. What is rejected is the operation that removes nothing and merely re-wraps a
 * block's own bytes under a new ID.
 *
 * Absent evidence ⇒ false: the guard does not fire, which is the incumbent behavior and the
 * conservative direction (DD-5's "claim nothing" rung).
 */
function degeneratesToIdentityRewrap(op: StagedCompressOperation): boolean {
    const evidence = op.semanticGuard
    if (evidence === undefined) return false
    if (
        evidence.inRangeBlockCount !== 1 ||
        evidence.carriedBlockCount !== 1 ||
        evidence.replacedAny ||
        !evidence.authoredBodyEmpty
    ) {
        return false
    }
    // Any tool relief at all means real content leaves; not an identity re-wrap.
    if (op.manageableToolIds.length > 0) return false
    // Raw relief is the selected messages MINUS the in-range block anchors. `every` over an
    // empty set is true, which is correct: nothing selected is nothing removed.
    const anchors = new Set(evidence.inRangeBlockAnchors)
    return op.manageableMessageIds.every((messageId) => anchors.has(messageId))
}

/**
 * Build the candidate. Touches no live state: every read is a copy and every write lands
 * in the returned value. Fallible work (block-ID allocation, summary upsert, origin
 * lookup) happens HERE so that installation cannot fail partway.
 */
function computeQueueApplication(
    state: SessionState,
    ops: StagedOperation[],
    messages: WithParts[],
    logger: Logger,
    activeBlocks: ReadonlyMap<number, CompressSummary>,
): QueueApplicationCandidate {
    const anchorIndex = findLastTokenizedAssistantIndex(messages)
    const perOpSummaries: AppliedStagedOperationSummary[] = []
    const extractDistillReplacements: Array<[string, string]> = []
    const manageToolIds: string[] = []
    const manageMessageIds: string[] = []
    const origins: Array<[string, ManageOrigin]> = []
    const removalBlockIdBySeq = new Map<number, number>()
    const blockRemovals: QueueApplicationCandidate["blockRemovals"] = {
        seqs: [],
        blockIds: [],
        totalDelta: 0,
        preAnchorDelta: 0,
        postAnchorDelta: 0,
        creditedTokens: 0,
    }
    const regionApplications: QueueApplicationCandidate["regionApplications"] = {
        seqs: [],
        regionKeys: [],
        totalDelta: 0,
        preAnchorDelta: 0,
        postAnchorDelta: 0,
        creditedTokens: 0,
    }

    /**
     * One accumulation rule for both withholdable classes, so they cannot drift apart.
     *
     * Takes the COUNTED deltas explicitly rather than reading `op.plannedDelta`: since re-audit 3
     * a region operation's counted delta is its staged delta less any subsumed portion, and a
     * withheld class that re-derived the raw staged figure here would withhold more than the
     * totals ever contained.
     */
    const accumulateWithholdable = (
        into: WithheldStagedEffects,
        seq: number,
        ordinaryDelta: number,
        preAnchor: boolean,
    ): void => {
        into.seqs.push(seq)
        into.totalDelta += ordinaryDelta
        if (preAnchor) {
            into.preAnchorDelta += ordinaryDelta
        } else {
            into.postAnchorDelta += ordinaryDelta
        }
        into.creditedTokens += Math.max(0, ordinaryDelta)
    }
    let compressSummaries = [...activeBlocks.values()]

    // CJ-2 whole-batch preflight. The high-water is a validated integer in
    // [1, Number.MAX_SAFE_INTEGER]; if the WHOLE batch would not fit, the bind fails closed
    // here — before any allocation — so no queue, counter, or ID is consumed. Partial
    // allocation followed by a mid-batch failure is exactly what the transactional model
    // exists to prevent.
    // CP-033 §4.5 — a block prune ALLOCATES too, so it counts here. The removal record takes a
    // real `createdBlockId` from this same monotonic high-water (see `BlockRemovalRecord`), and
    // a preflight that counted only compressions would let a batch pass the ceiling check and
    // then exceed MAX_SAFE_INTEGER mid-allocation — the exact partial-allocation failure this
    // whole-batch guard exists to prevent.
    const allocatingCount = ops.reduce(
        (n, op) => n + (op.tool === "compress" || isBlockPrune(op) ? 1 : 0),
        0,
    )
    const highWater = state.outputAuthority.nextCompressBlockId
    if (!Number.isSafeInteger(highWater) || highWater < 1) {
        throw new Error(
            `Compression block high-water is not a safe integer >= 1 (got ${highWater}); ` +
                `refusing to allocate block IDs (CJ-2).`,
        )
    }
    // Namespace ownership is durable even when a record dies or its block is suppressed.
    // Retain the anti-collision floor, but derive it from ALL recorded identities, never a
    // summary scratch array or merely the visible population. One pass for the whole batch.
    let nextBlockId = state.outputAuthority.records.reduce(
        (next, record) => Math.max(next, (record.kind === "recorded-v6-exact-compress"
            ? record.record.createdBlockId : record.createdBlockId) + 1), highWater,
    )
    // Compared by SUBTRACTION, never by addition. `nextBlockId + compressCount - 1 >
    // MAX_SAFE_INTEGER` looks equivalent and is not: at the ceiling, `MAX + 2` is not
    // representable and rounds DOWN to `MAX + 1`, so `- 1` returns `MAX` and the guard reads
    // `MAX > MAX` — false. The overflow check was defeated by the overflow it exists to
    // catch. Subtraction keeps both operands inside the safe range.
    if (allocatingCount > 0 && allocatingCount - 1 > Number.MAX_SAFE_INTEGER - nextBlockId) {
        throw new Error(
            `Allocating ${allocatingCount} compression block ID(s) from ${nextBlockId} would ` +
                `exceed Number.MAX_SAFE_INTEGER; the whole batch is rejected (CJ-2).`,
        )
    }

    let totalDelta = 0
    let preAnchorDelta = 0
    let postAnchorDelta = 0
    let creditedTokens = 0
    // CP-ctx-058 §5.3 step 5 — the anchor decision, recorded as it is made so bind can place
    // each real-summary correction on the side that intent's delta was counted into. See the
    // field's own note on `QueueApplicationCandidate` for why bind must not re-derive it.
    const preAnchorBySeq = new Map<number, boolean>()

    const recordOrigin = (callID: string, origin: ManageOrigin | undefined): void => {
        if (origin) {
            origins.push([callID, origin])
        }
    }

    // Gate C re-audit 4 — §6.2 subsumption for BOTH domains, from the one authoritative producer.
    // These candidate aggregates are not a private estimate: v1's overflow tier zero consumed the
    // returned V2 arm directly (`applyQueueOnOverflowPreflight`, since removed from the 3.x line),
    // `installQueueApplication` credits from them when
    // unbound, and the detached persistence projection records the result. Deriving them from
    // anything but the counted contribution is what let a covered synchronous prune be counted
    // twice in overflow's pre-anchor deltas and persisted twice as lifetime credit.
    const contributions = countedContributions(ops, messages)
    // Derived from the SAME producer the numeric aggregates above use, so the bytes a degraded
    // batch writes and the tokens every consumer counts cannot disagree. A fully subsumed
    // operation contributes an empty list and therefore drafts nothing; a partially subsumed one
    // contributes exactly its surviving targets. Union order follows `ops`, keeping the array
    // deterministic for the persisted candidate.
    //
    // THE GUARD IS LOAD-BEARING, and it is the producer's own (`:677`). `survivingCallIds` means
    // "surviving DIRECT target" only for a synchronous operation; the producer never runs coverage
    // for a compress, so a compress's entry still carries `targetsOf(op)` — its own
    // `manageableToolIds` enumeration, i.e. precisely the targets it SWALLOWS. Unioning across all
    // contributions therefore re-admits from the compress exactly the target the direct
    // operation's own entry had correctly subsumed, and the CB-3 replacement renders after all.
    // The bound compiler never met this because it reads the field only inside its synchronous
    // drafting branch. Two fields of the same name, two meanings — filter by op class, not by name.
    const survivingDirectCallIds = [
        ...new Set(
            ops
                .filter((op) => !isBlockPrune(op) && op.tool !== "compress")
                .flatMap((op) => [...(contributions.get(op.seq)?.survivingCallIds ?? [])]),
        ),
    ]

    for (const op of ops) {
        // Hoisted so the block-removal branch can record its OWN share of the split without
        // asking the same question twice and risking two different answers.
        const preAnchor = isPreAnchorOperation(op, messages, anchorIndex)
        // Recorded at the point of decision, for the same reason it is hoisted: bind asks this
        // same question about the same intent, and a second derivation there could answer
        // differently (CP-ctx-058 §5.3 step 5).
        preAnchorBySeq.set(op.seq, preAnchor)
        const contribution = contributions.get(op.seq)!
        const ordinaryDelta = contribution.ordinary
        totalDelta += ordinaryDelta
        if (preAnchor) {
            preAnchorDelta += ordinaryDelta
        } else {
            postAnchorDelta += ordinaryDelta
        }

        if (isBlockPrune(op)) {
            // A removal record owns a durable ID but creates no summary. Allocation advances
            // the already-computed namespace floor; removing a visible block cannot lower it.
            const blockId = nextBlockId
            nextBlockId = blockId + 1
            removalBlockIdBySeq.set(op.seq, blockId)

            // B-1 — only a bound removal record changes block reach. A degraded batch writes
            // no such record and withholds the removal's accounting below. This scratch array
            // therefore keeps the predecessor; the exact install's write-only queue result
            // drops it, while every actual address/render consumer independently reads the graph.
            //
            // NOTHING ELSE is touched when it does land: no stub, no tombstone, and no raw
            // message, `manage.toolIds` or extract-distill overlay,
            // because a block is a synthetic user message under no tool_call/tool_result
            // pairing constraint — it simply goes.
            for (const block of op.blocks) blockRemovals.blockIds.push(block.blockId)
            accumulateWithholdable(blockRemovals, op.seq, ordinaryDelta, preAnchor)
            perOpSummaries.push({
                seq: op.seq,
                tool: op.tool,
                plannedDelta: op.plannedDelta,
                targetCount: op.blocks.length,
                beforeTokens: Math.max(0, op.plannedDelta),
                afterTokens: 0,
            })
        } else if (isRegionPrune(op) || isRegionExtractDistill(op)) {
            // CP-040 §3.5.2 — a region contributes NO `manageToolIds` and NO extract-distill
            // overlay entry. Both of those collections are call-ID-keyed and drive the flat
            // tool-output mark/replacement path; a region's canonical text is written instead by
            // the sibling materializer through `applyManagement` (lane B5), from the region
            // journal a bound commit installs (lane B3). Contributing nothing here is therefore
            // CORRECT — but it is correct only while the record still reaches those lanes, which
            // is exactly what `compileQueue` refuses to let happen silently today.
            //
            // Origins are likewise skipped: `ManageOrigin` is keyed by callID and a region has
            // none. Empty rather than fabricated, matching the block prune's own ruling.
            //
            // Gate C re-audit R3 — the effects are also recorded SEPARABLY, because only a bound
            // commit installs the region journal this operation's rendering depends on. On the
            // unbound route `applyStagedQueue` withholds them whole rather than crediting a
            // replacement that was never written. See `regionApplications`' own docblock.
            for (const target of regionTargetsOf(op)) regionApplications.regionKeys.push(target.regionKey)
            // The COUNTED delta, so a fully subsumed region withholds nothing: it already
            // contributes nothing to the totals, and withholding it again would subtract a
            // saving the batch never claimed.
            accumulateWithholdable(regionApplications, op.seq, ordinaryDelta, preAnchor)
            perOpSummaries.push({
                seq: op.seq,
                tool: op.tool,
                plannedDelta: op.plannedDelta,
                targetCount: regionTargetsOf(op).length,
                // COMPLETE-PART valuation, not the tool-output rule. `Math.max(0, plannedDelta)`
                // / `0` encodes "the body went away"; a region prune is envelope-preserving, so
                // the part still costs `afterTokens` afterwards (§4.5). Summing the carried pair
                // is what keeps the execute result's before → after line truthful.
                beforeTokens: sumRegionTokens(op, "beforeTokens"),
                afterTokens: sumRegionTokens(op, "afterTokens"),
            })
        } else if (op.tool === "prune") {
            for (const callID of op.callIDs) {
                manageToolIds.push(callID)
                recordOrigin(callID, op.origins.get(callID))
            }
            // Gate C re-audit 5 (C5-S1) — the row reports what APPLIED, from the same producer
            // as the credit. Reading `op.plannedDelta`/`op.callIDs.length` reported the staged
            // plan, so a prune spanning a same-batch compress printed its covered target's
            // contribution too (`~704 → ~0` where 592 was counted and only `tailZZ` survived), and
            // a fully subsumed prune printed `~112 → ~0` while applying nothing. This is the same
            // applied-versus-staged distinction that closed C3-S1 for compress. No arithmetic is
            // reversed here: `ordinaryDelta` IS the counted contribution, and every non-display
            // consumer of this row (`bind.ts`, `buildDegradedRecords`) filters to compress rows and
            // reads only `seq`/`blockId`.
            perOpSummaries.push({
                seq: op.seq,
                tool: op.tool,
                plannedDelta: ordinaryDelta,
                targetCount: contribution.survivingCallIds.length,
                beforeTokens: Math.max(0, ordinaryDelta),
                afterTokens: 0,
            })
        } else if (op.tool === "extract-distill") {
            extractDistillReplacements.push([op.callID, op.replacementText])
            manageToolIds.push(op.callID)
            recordOrigin(op.callID, op.origins.get(op.callID))
            // C5-S1, same rule for the single-target tool. A subsumed distill installs no
            // revision (C5-B1) and contributes no delta, so reporting `originalTokens →
            // replacementTokens` advertised a replacement that never landed — the `~122 → ~25K`
            // line the C5-B1 trace showed beside a body that had correctly become the induced
            // stub. When it survives, its own before/after remain the truthful pair, including
            // the growth case where `replacementTokens` exceeds `originalTokens`.
            const distillApplied = !contribution.fullySubsumed
            perOpSummaries.push({
                seq: op.seq,
                tool: op.tool,
                plannedDelta: ordinaryDelta,
                targetCount: distillApplied ? 1 : 0,
                beforeTokens: distillApplied ? op.originalTokens : 0,
                afterTokens: distillApplied ? op.replacementTokens : 0,
            })
        } else {
            // CJ-2: allocate from the session high-water, NEVER `max(active)+1`. §2.15's
            // "established inversion" names the latter as a defect — a consumed or undone
            // block's ID becomes allocatable again, so a later block can reuse an ID that
            // an existing journal record already refers to. The counter only ever moves
            // forward, so within a session an ID is never reused after undo, GC, native
            // compaction, full compaction, or ordinary reset.
            //
            // G-10 — "restart" now BELONGS in that list. §15 step 8 shipped:
            // the sidecar carries the high-water from v4 onward, so restore
            // rebuilds the counter as `max(persisted high-water, max(active) + 1)` with a
            // real persisted term. An ID whose block was undone before the restart therefore
            // sits below that floor and is NOT allocatable again afterwards.
            //
            // The wording here is deliberately the inverse of what it once was: this site
            // used to withhold the word because the guarantee had not landed, having earlier
            // claimed it as though it had. Both states are now history — the guarantee holds,
            // and the counter only ever moves forward across every entry in the list.
            // Re-taken per allocation, because the threaded array grows as each compress in
            // this batch upserts: successive compresses must see their predecessors, exactly
            // as the pre-CJ-2 live path produced.
            const blockId = nextBlockId
            nextBlockId = blockId + 1
            const storedSummary = addCompressedBlockHeader(blockId, op.expandedSummary)
            compressSummaries = upsertCompressedSummary(
                compressSummaries,
                blockId,
                op.anchorMessageId,
                storedSummary,
                op.consumedBlockIds,
            )
            for (const callID of op.manageableToolIds) {
                manageToolIds.push(callID)
            }
            // CP-037 B-1F — the current-turn exclusion is NOT performed here.
            //
            // B-1 originally filtered this loop, which reaches only the legacy FLAT cache. Bind
            // recompiles the operation into the exact compression record that replay treats as
            // authority, so an exclusion applied here alone was undone on both production
            // paths. `deriveEffectiveOps` now performs it ONCE, upstream in
            // `prepareStagedQueue`, so `op` has already lost the withheld message and carries
            // the restated valuation — and every representation compiled from `op`, this one
            // included, inherits both. Filtering again here would be a second home for one
            // rule, which is how the two representations diverged in the first place.
            for (const messageId of op.manageableMessageIds) {
                manageMessageIds.push(messageId)
            }
            perOpSummaries.push({
                seq: op.seq,
                tool: op.tool,
                plannedDelta: op.plannedDelta,
                targetCount: op.manageableMessageIds.length,
                beforeTokens: op.liveRemoved,
                afterTokens: op.newSummaryTokens,
                blockId,
            })
        }

        // The COUNTED delta, so a subsumed region earns no credit — the same rule
        // `compileQueue` applies to a subsumed synchronous intent.
        creditedTokens += Math.max(0, ordinaryDelta)
    }

    return {
        perOpSummaries,
        totalDelta,
        preAnchorDelta,
        postAnchorDelta,
        compressSummaries,
        nextCompressBlockId: nextBlockId,
        removalBlockIdBySeq,
        blockRemovals,
        regionApplications,
        extractDistillReplacements,
        manageToolIds,
        manageMessageIds,
        origins,
        creditedTokens,
        survivingDirectCallIds,
        preAnchorBySeq,
        contributionsBySeq: contributions,
    }
}

/**
 * ML-3's single live-state application. The epoch assertion is the first statement, so no partial
 * live-state write can precede it. Production staging refuses a null epoch and staged operations
 * are not persisted, making null currency unreachable there; direct internal callers can still
 * violate that precondition and receive the assertion before any live mutation.
 */
function installQueueApplication(
    state: SessionState,
    candidate: QueueApplicationCandidate,
    applied: AppliedEffectsRecord,
    /**
     * Still needed, and for a reason unrelated to valuation: the consumed-block edges below are a
     * property of the COMMIT, not of the applied effects. Keeping it separate is what stops the
     * record from growing a field it has no other use for.
     */
    bound: BoundCommit | null | undefined,
): void {
    // Gate C B2b / CP-053 line 776 — "every application path records stats from bound
    // modern/fallback ordinary credit". Both application paths now record it from the ONE
    // valued-once record the caller built, so the credit and the reported deltas are the same
    // arithmetic rather than two arithmetics that used to agree only on the bound route.
    //
    // ⚠ TWO CORRECTED CLAIMS, both of which were acted on before they were measured.
    //
    // (1) This note used to end: "The pre-bind estimate remains correct for the degrade path,
    // which has no bound effects and whose candidate figures are the truthful account of what it
    // applied." That is the SAME false premise L5b-i(b1) retired from three other homes. A
    // degraded batch stores the REAL summary, so its candidate figures were the truthful account
    // of nothing.
    //
    // (2) THE "TWO RULES" CLAIM WAS ALSO FALSE, and it is the more dangerous of the two because
    // it made parity look like a semantic decision rather than a plumbing one. It read: "the two
    // sides credit under different RULES — `nonnegativeManagedCredit` applies the compiler's
    // zero-credit rule to a subsumed intent, `creditedTokens` is the raw sum of every staged
    // `max(0, plannedDelta)` and counts that intent in full." Source says otherwise and so does
    // measurement. `computeQueueApplication` accumulates `creditedTokens` as
    // `Math.max(0, ordinaryDelta)` where `ordinaryDelta` is the COUNTED contribution from
    // `countedContributions` — the very producer `compileQueue` reads for
    // `nonnegativeManagedCredit`, which zeroes a fully-subsumed intent at source. Driven through
    // a real covered prune: staged saving 307, counted contribution 0, on BOTH sides. There has
    // only ever been ONE rule. What actually diverged is that the bound route rebuilt a compress
    // intent's `after` from committed bytes and the degraded route did not — so parity is one
    // record read by both, not a rule change.
    const credit = applied.credit
    // FIRST statement, per this function's docblock: `prepareStatsForPositiveCredit` throws on a
    // null epoch before any of its own writes, so keeping it ahead of the scratch assignment below
    // is what preserves "no partial live-state write can precede the epoch assertion".
    prepareStatsForPositiveCredit(state, credit, applied.acceptedStatsEpoch)
    // Write-only compatibility scratch, never an input to address, valuation, allocation or
    // graph construction. Keep the last queue result coherent without deriving authority here.
    //
    // CP-ctx-053's flat installs (`manage.toolIds`, `manage.origins`,
    // `extractDistillReplacements`, `nextCompressBlockId`) are deliberately absent: under v7 the
    // bound commit installs those effects into the output-authority graph, and the fields it wrote
    // to no longer exist on SessionState.
    const removed = new Set(bound?.removalRecords.flatMap((record) => record.consumedBlocks.map((edge) => edge.blockId)))
    state.compressSummaries = candidate.compressSummaries.filter((summary) => !removed.has(summary.blockId))
    // Block identity/high-water lives in the installed graph, independently of this token credit.
    state.stats.manageTokenCounter += credit
}

/**
 * §15 steps 5+6 — the journal writers: the ONE place a bound commit becomes history.
 *
 * Both journals are appended IMMUTABLY — a fresh array per revision key, a fresh journal
 * array — never pushed into in place. That is precisely what makes
 * `projectPostInstallState`'s shallow clone sufficient: install ASSIGNS new arrays onto the
 * clone, so the live objects it was cloned from are never touched. A `push` here would
 * mutate arrays the projection shares with live state, and the throwaway run that exists
 * only to produce persistable bytes would silently corrupt the session it is modelling.
 *
 */
/**
 * F-1 — the records the CB-3 degrade path owes the graph.
 *
 * A degraded commit has no bound candidate, so no exact records are written. That is right
 * for the batch itself: with no commit boundary, an exact record would carry a `commit` no
 * survival check could ever evaluate. But without a graded consumption record a predecessor
 * holding its own exact record would survive in graph history with
 * nothing recording that it was consumed, and the next replay would re-add it — rendering it
 * alongside its own transclusion, or colliding on a shared anchor and failing the request
 * closed. The recorded CB-3 asymmetry reasons about the batch it declines to journal; this is
 * the batch it ALREADY journaled.
 *
 * So the degrade writes one `legacy-compress` record per block it created, carrying that
 * block's consumed edges. Legacy grade is honest here — no commit proof, always surviving,
 * never exact-undoable, no omission set of its own — while the consumption it records is real.
 *
 * CP-033 B-1 — WHY A BLOCK PRUNE GETS NOTHING HERE, and a correction to the reasoning that
 * originally accompanied that fact.
 *
 * A `legacy-compress` record cannot express a REMOVAL: it always survives and it creates a
 * block. There is therefore no honest degraded analogue to write, and that half of the original
 * reasoning stands. What did NOT stand was the conclusion drawn from it — that letting the flat
 * cache change anyway was "the same direction as every undo here (skip the record, the block
 * returns) and loses nothing". Both clauses were wrong:
 *
 *   · DIRECTION IS NOT THE PROPERTY AT ISSUE. An undo is an EXTERNAL rewind of the authoring
 *     turn — `commitSurvives` goes false because the authoring message or part left raw — and
 *     the agent's operation did take effect when it was authored. A degrade is NON-APPLICATION
 *     AT THE MOMENT OF EXECUTION, with no external cause and no agent-visible signal. "Same
 *     direction" answers a data-safety question; the question here is whether the agent's
 *     authored operation happened at all.
 *   · IT DID LOSE SOMETHING: ADDRESSABILITY. In the former cache-addressed implementation,
 *     deleting scratch without a consumption record left a rendered but unreachable block.
 *     Current public surfaces instead share certifying graph replay with the renderer.
 *
 * The repair is not a record but a WITHHOLDING: with no bound commit the block prune applies
 * nothing at all (`installStagedQueue`), including its accounting and reported effects.
 */
function buildDegradedRecords(
    state: SessionState,
    prepared: Pick<PreparedQueueApplication, "effectiveOps" | "candidate">,
): LegacyCompressRecord[] {
    // CP-037 B-1F — `effectiveOps`, so a dropped operation contributes no degraded record and
    // a rewritten one is looked up in the form that actually applied. The candidate's
    // `perOpSummaries` are already derived from the same set, so the two cannot disagree about
    // which blocks this batch created.
    const { effectiveOps, candidate } = prepared
    const opBySeq = new Map(effectiveOps.map((op) => [op.seq, op]))
    const summaryByBlockId = new Map(
        candidate.compressSummaries.map((summary) => [summary.blockId, summary.summary]),
    )

    const created: Array<{
        blockId: number
        anchorMessageId: string
        storedSummary: string
        consumedBlockIds: readonly number[]
    }> = []
    for (const summary of candidate.perOpSummaries) {
        if (summary.tool !== "compress" || summary.blockId === undefined) continue
        const op = opBySeq.get(summary.seq)
        const storedSummary = summaryByBlockId.get(summary.blockId)
        if (op?.tool !== "compress" || storedSummary === undefined) continue
        created.push({
            blockId: summary.blockId,
            anchorMessageId: op.anchorMessageId,
            storedSummary,
            consumedBlockIds: op.consumedBlockIds,
        })
    }
    if (created.length === 0) return []

    return degradedCompressRecords({
        journal: composeCompressionJournal(state),
        created,
    })
}

interface DegradedCommitCandidate {
    graph: OutputAuthorityCandidateGraph
}

/**
 * CP-ctx-051 §6.1 / DD-5 / DD-6 — the complete CB-3 candidate, before any live mutation.
 *
 * Direct omissions come from the effective operations that actually applied. An exact block a
 * degraded record consumes contributes its transitively-complete omission array through the one
 * ancestry walk; a legacy predecessor contributes nothing new because its authority already
 * rides in the durable floor. Record skeletons are built against the pre-install graph and are
 * sealed only after the candidate floor contains both terms.
 *
 * Every failure occurs before `installQueueApplication`: an unresolved producer or invalid
 * prospective graph is a commit failure, never a fabricated floor entry or partial application.
 */
function buildDegradedCommitCandidate(
    state: SessionState,
    prepared: Pick<PreparedQueueApplication, "effectiveOps" | "candidate" | "raw">,
): DegradedCommitCandidate | null {
    const records = buildDegradedRecords(state, prepared)

    // `computeQueueApplication` is the ONE derivation from `effectiveOps`: only compress
    // operations contribute message IDs, after current-turn exclusion has rewritten them.
    // Reading its stable array avoids a second loop that could silently diverge from the flat
    // cache when that upstream rule changes.
    const directIds = prepared.candidate.manageMessageIds

    // Use the records' REQUESTED start edges, not only the evidence `degradedCompressRecords`
    // could resolve. The latter necessarily omits an unresolvable producer because it cannot
    // fabricate `ConsumedBlockEvidence`; checking only those emitted edges would therefore make
    // the missing-producer branch unreachable and silently drop exactly the edge it must refuse.
    const startEdgeBlockIds = prepared.effectiveOps.flatMap((op) =>
        op.tool === "compress" ? op.consumedBlockIds : [],
    )
    const preInstallJournal = composeCompressionJournal(state)
    const ancestry = collectExactAncestryOmissions(preInstallJournal, startEdgeBlockIds)
    if (ancestry.missingBlockIds.length > 0) {
        throw new CompressionGraphError(
            `degraded compression consumes blocks with no resolvable producer: ${ancestry.missingBlockIds
                .map((blockId) => `b${blockId}`)
                .join(", ")}`,
        )
    }

    const legacyCompressedMessageIds = [
        ...new Set([
            // Start from the sole durable legacy authority. Never seed this union from a
            // replay-derived omission set: that would turn ordinary exact-record omissions into
            // permanent legacy authority and defeat DD-12.
            ...state.outputAuthority.legacyCompressedMessageIds,
            ...directIds,
            ...ancestry.ids,
        ]),
    ]
    // DD-6: seal against the POST-UNION floor the atomic candidate will adopt, never the
    // pre-application floor. Every legacy record this candidate adopts shares that commit-unit
    // evidence, including a bridge that would otherwise vanish when its summary is consumed.
    // Every predecessor is already in current graph history; only migration bridges old bytes.
    const sealed = records.map((record) =>
        sealLegacyRecord(record, legacyCompressedMessageIds),
    )

    // Validate the prospective persisted graph, not only the record skeletons. A consumed edge
    // that resolved solely through a transient bridge but would have no producer after install
    // therefore fails here rather than producing a sidecar the loader must refuse on restart.
    // The fuller bind context is exact-record-specific except active-anchor survival, which
    // requires the real commit-survival predicate. A CB-3 candidate has no commit proof from
    // which to construct that predicate (`() => true` would wrongly reactivate undone exact
    // records); render suppression is the existing disposition for any later active-anchor
    // collision. The record/topology and high-water invariants available here are nevertheless
    // validated before adoption.
    const graph = structuredClone(state.outputAuthority)
    graph.records.push(...sealed)
    graph.legacyCompressedMessageIds = legacyCompressedMessageIds
    graph.nextCompressBlockId = prepared.candidate.nextCompressBlockId
    const append = (callId: string, revision: ToolRevision): void => {
        const stream = graph.outputs.revisions[callId]
        if (stream) stream.revisions.push(revision)
        else graph.outputs.revisions[callId] = { renderFrom: 0, revisions: [revision] }
    }
    const removedParents = new Set(legacyCompressedMessageIds)
    // Gate C re-audit 5 (C5-B1) — the survivor decision is READ, never re-derived here.
    // A direct target covered by a same-batch compress is subsumed to zero credit and zero count
    // effect. While this writer filtered on removed parents alone, a target whose parent merely
    // SURVIVED (listed in `manageableToolIds`, its parent retained by a compound preserve) still
    // received its CB-3 revision — so the degraded route RENDERED a replacement the accounting had
    // already excluded (90,037 characters where the bound route installs the 49-character induced
    // stub), leaving that growth uncharged through persistence and cold restore.
    //
    // Skipping a subsumed target here leaves exactly the disposition the exact route produces: the
    // compress arm's induced prune revision when the parent is retained, nothing when the parent is
    // removed. No target can then receive two same-batch revisions. `removedParents` remains the
    // whole-message guard for the compress arm above; a removed parent's targets are necessarily
    // non-surviving, so the two predicates cannot disagree.
    const survivingDirect = new Set(prepared.candidate.survivingDirectCallIds)
    for (const op of prepared.effectiveOps) {
        if (op.tool === "compress") {
            const result = deriveOutputAuthorityCandidate(prepared.raw, op)
            if (!result.valid) throw new Error(result.error.message)
            const surviving = result.topology.outputEffects.filter((effect) => !removedParents.has(effect.parentMessageId))
            for (const [callId, revision] of buildCompressInducedRevisionCandidates(surviving)) {
                append(callId, revision)
            }
        } else if (op.tool === "extract-distill" && "callID" in op) {
            const parent = prepared.raw.toolsByCallId.get(op.callID)?.parentMessageId
            if (parent && survivingDirect.has(op.callID)) append(op.callID, buildDirectCB3RevisionCandidate({
                callId: op.callID, tool: "extract-distill", representation: { kind: "extract-distill", text: op.replacementText }, origin: op.origins.get(op.callID),
            }))
        } else if (op.tool === "prune" && "callIDs" in op) {
            for (const callId of op.callIDs) {
                const parent = prepared.raw.toolsByCallId.get(callId)?.parentMessageId
                if (parent && survivingDirect.has(callId)) append(callId, buildDirectCB3RevisionCandidate({ callId, tool: "prune", representation: { kind: "prune" }, origin: op.origins.get(callId) }))
            }
        }
    }
    validateOutputAuthorityCandidateGraph(graph, prepared.raw, {
        rawMode: "historical", requireRenderableBlockIds: new Set(records.map((record) => record.createdBlockId)),
    })
    return { graph }
}

function installBoundCommit(state: SessionState, bound: BoundCommit): void {
    state.outputAuthority = bound.outputAuthority
    // Block disappearance and public reach now follow this same graph, not a second cache.
    // CP-040 §3.5.2 — the sibling journal, written in the SAME authored order bind produced and
    // by the same immutable append. Immutability is not decoration here: `projectPostInstallState`
    // shallow-clones these stores and `buildStagedEstimateState` clones them again for speculative
    // valuation, and both rely on install assigning a fresh array rather than pushing into the one
    // they copied. A `push` would write through every clone.
    for (const { key, revision } of bound.regionRevisions) {
        const existing = state.manage.regionRevisions[key]
        state.manage.regionRevisions[key] = existing ? [...existing, revision] : [revision]
    }
    // Durable target evidence is UPSERT, not append: a region has one identity, re-derived from
    // fresh raw at every commit that touches it. Overwriting with the value bind just verified is
    // what keeps the store current with the bytes the latest commit actually bound against —
    // whereas keeping the first-ever copy would let a stale witness outlive the raw that produced
    // it, which is the failure §3.5.1's re-derivation rule exists to prevent.
    for (const { key, evidence } of bound.regionEvidence) {
        state.manage.regionEvidence[key] = evidence
    }
}

/**
 * Commit the staged queue to the existing management record stores. The messages array is used
 * only to compute the overflow preflight's pre/post-anchor split via
 * findLastTokenizedAssistantIndex; baseline arming is intentionally NOT performed here.
 *
 * TRANSACTIONAL (CP-038 §4.7 obligation 3, superseding CP-042's per-operation model).
 * The whole application is computed before any live mutation, so a failure applies
 * NOTHING: there is no completed prefix, no ambiguous current operation, and no suffix to
 * retain — the queue is simply unchanged and the caller may retry it whole. CP-042's P-5
 * anticipated exactly this replacement. Its suffix-retention machinery and statistics fold
 * are deliberately NOT imported; persist-before-swap removes the conditions they existed
 * to handle.
 *
 * What survives from CP-042 and is NOT optional (§4.7's three obligations):
 *   1. The management-activity generation advances once per NONEMPTY attempt, BEFORE
 *      replay and before any mutation — covering both callers (explicit execute and
 *      overflow preflight). It binds evidence, not partial effects, so a terminal signal
 *      stamped before the attempt cannot close the phase over work since applied.
 *   2. Success settles `phaseHadManagementTool = true` and resolves retry.
 *   3. Failure still marks retry, still leaves `phaseHadManagementTool` at its prior value
 *      (here by construction — compute never touches it), still routes through the shared
 *      `stayOpenManagementPhase` transition rather than hand-coding a subset, and still
 *      rethrows the original error unchanged under both callers.
 */
/**
 * ⚠ COMMITS NO BOUND/EXACT JOURNAL RECORDS — and as of §15 steps 5+6 it has NO production
 * caller.
 *
 * This is the pre-bind wrapper: prepare → install, with no commit boundary resolved and so
 * no `BoundCommit` to pass on. Both production commit paths now bind first and call
 * `installStagedQueue` — `execute.ts` with CB-3 inside the mutation lane, and the v2 overflow
 * floor (`host/v2/floor.ts`) through `projectPostInstallState`. (v1's tier zero,
 * `applyQueueOnOverflowPreflight`, bound with CB-4 on §6.1's local-swap branch until it was
 * removed from the 3.x line.)
 *
 * It is retained because a large body of tests exercises queue application without caring
 * about exact journals. Do NOT reach for it in production code: a batch applied through here
 * has no commit boundary, so it writes no `manage.revisions` or exact compression records.
 * CP-ctx-051 does prepare the same durable floor and `legacy-compress` records the production
 * CB-3 path needs, but those are always-surviving and never exact-undoable. That capability
 * loss is invisible at the call site, which is exactly why this warning is here rather than in
 * a commit message.
 */
export function applyStagedQueue(
    state: SessionState,
    messages: WithParts[],
    logger: Logger,
    measureMessageTokens?: MeasureMessageTokens,
): ApplyStagedQueueResult {
    const prepared = prepareStagedQueue(state, messages, logger, measureMessageTokens)
    let commitPrepared: CommitReadyQueueApplication
    try {
        commitPrepared = prepareDegradedCommitCandidate(state, prepared, null)
    } catch (error) {
        settleFailedManagementAttempt(state, logger, { stage: "commit", error })
        throw error
    }
    const result = installStagedQueue(state, commitPrepared)
    logQueueExecuted(logger, result)
    return result
}

/**
 * The `Queue executed` batch-queue lifecycle signature (project AGENTS.md).
 *
 * Emitted by the CALLER rather than by `installStagedQueue`, because the persist-before-
 * install path installs twice — once over a throwaway projection to produce the bytes it
 * persists, once for real — and an emission inside install would log both, making one
 * execution look like two to any agent tracing this signature by field.
 */
/**
 * CP-ctx-058 §5.3 step 4 — the ONE home mapping an applied arm to the field vocabulary the
 * field-test corpus analysis keys on. `V2`/`V3` are retained exactly as the corpus already reads
 * them; the third value is added rather than the vocabulary changed.
 */
const LEGACY_PATH_LABEL: Record<StagedApplicationEffects["representation"], string> = {
    "staged-placeholder": "V2-staged-placeholder",
    "bound-real": "V3-bound-real",
    "degraded-real-summary": "V3-degraded-real-summary",
}

export function logQueueExecuted(logger: Logger, result: ApplyStagedQueueResult): void {
    // DERIVED, not passed. The `legacyPath` parameter this replaced defaulted to
    // `V2-staged-placeholder`, so `applyStagedQueue` — which never passed one — reported the
    // staged plan for every application including bound ones, and each caller that DID pass one
    // computed it from `bound ? … : …`, a proxy that can no longer answer the question (an
    // unbound application now reports committed bytes when its valuation succeeds). Reading the
    // label off the result makes a stale label unrepresentable.
    // CP-ctx-058 L6b — `legacyPlannedTokens`, `legacyPreAnchorDelta` and `legacyPostAnchorDelta`
    // are RETIRED from this record (§5.5 row 6). `ordinaryPath` and the planned/pre/post figures
    // are preserved: they are the ordinary and bound-real distinctions the field-test corpus
    // analysis discriminates the application paths by. `legacyPath` survives as the
    // REPRESENTATION discriminator — V2 staged-placeholder vs V3 bound-real — which is a statement
    // about which arithmetic was applied, not about the Claude-2 counter.
    const legacyPath = LEGACY_PATH_LABEL[result.representation]
    logger.debug("Queue executed", {
        count: result.opCount,
        plannedTokens: result.totalDelta,
        preAnchorDelta: result.preAnchorDelta,
        postAnchorDelta: result.postAnchorDelta,
        ordinaryPath: "V1-selected",
        legacyPath,
    })
}

/**
 * Everything that can throw, plus CP-042 obligations 1 and 3.
 *
 * Split out of `applyStagedQueue` so ML-3's persist boundary can sit BETWEEN preparation
 * and installation: `prepare → persist → install`. The division is not cosmetic — each
 * §4.7 obligation belongs on a specific side of that boundary, and putting one on the wrong
 * side changes behaviour that CP-042's tests pin:
 *
 *   · Obligation 1 (generation advance, once per NONEMPTY attempt, before replay) belongs
 *     HERE. It binds evidence, not effects: a terminal signal stamped before the attempt
 *     must not close the phase over work since applied. Deferring it to install would let a
 *     persist failure leave the attempt unstamped.
 *   · Obligation 3 (failure settlement) belongs HERE, because this is where failure can
 *     occur. Nothing is applied, so there is no partial effect to fold, drop or retain.
 *   · Obligation 2 (success settlement) belongs in `installStagedQueue` — it may only fire
 *     once the application actually lands.
 */
export function prepareStagedQueue(
    state: SessionState,
    messages: WithParts[],
    logger: Logger,
    /**
     * CP-037 B-1F — see `MeasureMessageTokens`. Optional so the ~45 test sites that exercise
     * queue application without caring about current-turn valuation stay untouched; ABSENT is
     * the DD-5 rung (claim nothing), never a silent zero. Both production callers supply it.
     */
    measureMessageTokens?: MeasureMessageTokens,
    /** fu1 F1: explicit execute's certified snapshot of this same graph and `messages` array; the
     * overflow path supplies none and derives here as before. */
    current?: CurrentCompressionSnapshot,
): PreparedQueueApplication {
    const ops = [...state.stagedOps].sort(compareStagedOps)
    if (ops.length > 0) {
        // Obligation 1 — once per nonempty attempt, before replay and before any mutation.
        // Gated on the ATTEMPT, not on the effect: an attempt whose every operation is dropped
        // by current-turn exclusion still happened, and a terminal signal stamped before it
        // must not close the phase over work since applied.
        state.managementActivityGeneration++
    }

    try {
        // CP-037 B-1F — the ONE exclusion, computed before either representation is built, so
        // the candidate below and the drafts bind compiles from `effectiveOps` cannot disagree
        // about which messages this application removes or what it may claim for them.
        const effectiveOps = deriveEffectiveOps(ops, messages, logger, measureMessageTokens)

        // CP-ctx-054 Addendum 1 Rev3, Lane 3 §3.2/§3.7.1 — the preserve-parent application
        // precondition, ahead of compute/apply and ahead of exact/CB-3 branching (which happens
        // later, at bind). A staged compress's `preserveCallIds` were last resolved against
        // whatever raw existed at ITS stage time; an intervening operation may since have
        // removed the target message, so this re-resolves against a FRESH raw index built from
        // the CURRENT `messages` this very application is about to compute against. Only
        // COUNTED compresses are checked — `effectiveOps`, not the raw `ops` list — so an
        // operation this same application would exclude for an unrelated reason (e.g. CP-037's
        // current-turn exclusion) is not spuriously failed for a target it was never going to
        // apply preserve evidence for.
        const raw = buildRawMessageIndex(messages)
        // CP-ctx-061 §3.3 — the compression snapshot is derived BEFORE the preserve
        // preconditions, because those preconditions now ask a CURRENT-VIEW question and not
        // merely a raw-membership one. A parent can survive in raw history while an intervening
        // compression or a native compaction has taken it out of the model's view; honoring an
        // affirmative retention commitment against a message the model can no longer see is the
        // same raw-membership hole the stage-time gate closes, and a queued operation must not
        // reach application through it. BOTH populations are checked on the same footing: a
        // stale whole-message preserve is no more honorable than a stale output.
        //
        // This sits on the SHARED preparation path deliberately. Explicit `execute-management`
        // and autonomous overflow both converge here, so neither can be protected while the
        // other is not.
        const compression = isPolicyReadSnapshot(current, state, messages)
            ? current
            : deriveCurrentCompressionSnapshot(state, raw)
        const preservedParentIsCurrent = (messageId: string): boolean => {
            const index = raw.messageIndexById.get(messageId)
            const message = index === undefined ? undefined : messages[index]
            if (!message) return false
            return !isMessageOutsideModelView(state, message, compression.view.omittedMessageIds)
        }
        // CP-ctx-101 (fourth review, B1): a message-level keep of a refused row (`compress.ts` `refusedKeepGate`) stays
        // current while the row is neither omitted nor natively compacted; it reaches nothing hidden. A compound
        // preserve's parent keeps the full check above.
        const keptMessageIsCurrent = (messageId: string): boolean => {
            const index = raw.messageIndexById.get(messageId)
            const message = index === undefined ? undefined : messages[index]
            if (!message || !isReplayExcluded(message)) return preservedParentIsCurrent(messageId)
            return !isNativelyCompacted(state, message) && !compression.view.omittedMessageIds.has(messageId)
        }
        for (const op of effectiveOps) {
            if (op.tool !== "compress") continue
            const resolution = resolvePreserveParents(raw, op.preserveCallIds)
            if (!resolution.resolved) {
                throw new PreserveApplicationError(
                    refOrCallIdForApplicationFailure(state, op, resolution.unresolvedCallIds[0]),
                )
            }
            for (const pair of resolution.pairs) {
                if (!preservedParentIsCurrent(pair.parentMessageId)) {
                    throw new PreserveApplicationError(
                        refOrCallIdForApplicationFailure(state, op, pair.callId),
                    )
                }
            }
            for (const messageId of op.outputAuthorityEvidence.messagePreserveIds) {
                if (!keptMessageIsCurrent(messageId)) {
                    // §3.4 — the message domain keeps the stable reverse map; no second label.
                    throw new PreserveApplicationError(
                        state.messageRefs.byRawId.get(messageId) ?? messageId,
                    )
                }
            }
        }
        const recordedBlockIds = new Set(state.outputAuthority.records.map((record) =>
            record.kind === "recorded-v6-exact-compress" ? record.record.createdBlockId : record.createdBlockId))
        // Revalidate block reach once per application, before exact/degraded branching. A
        // source cleanup since staging may kill or suppress the block while leaving its record.
        for (const op of effectiveOps) {
            const targets = isBlockPrune(op) ? op.blocks.map((block) => block.blockId)
                : op.tool === "compress" ? op.consumedBlockIds : []
            for (const blockId of targets) {
                // Missing producers retain the existing exact/CB3 structural refusal and
                // error class. This guard closes the distinct, previously valid-but-now-dead
                // (or consumed/suppressed) producer path without replacing those diagnostics.
                if (recordedBlockIds.has(blockId) && !compression.view.activeBlocks.has(blockId)) {
                    throw new Error(`Queued operation targets inactive compressed block b${blockId}; nothing applied.`)
                }
            }
        }
        const candidate = computeQueueApplication(state, effectiveOps, messages, logger, compression.view.activeBlocks)
        return {
            raw,
            ops,
            effectiveOps,
            candidate,
            // A bound-vs-degraded decision does not exist yet. The CB-3 candidate is resolved
            // after bind by `prepareDegradedCommitCandidate`, so an exact path keeps bind's own
            // CJ-4.4 refusal and never performs throw-capable work whose result it discards.
            degradedCommitCandidate: null,
        }
    } catch (error) {
        settleFailedManagementAttempt(state, logger, {
            stage: "prepare",
            error,
            attempted: ops.map((entry) => entry.seq),
        })
        throw error
    }
}

/**
 * CP-ctx-051 §6.1 / §6.1.1 — prepare the legacy-floor candidate only for the CB-3 branch.
 *
 * This boundary sits AFTER bind and BEFORE persistence or live mutation on both production
 * paths. That ordering keeps three promises simultaneously: a bound exact batch owns its CJ-4
 * checks and never extends the legacy floor; a genuinely unbound batch fails on unresolved
 * ancestry before application; and `installStagedQueue` remains pure no-throw data movement.
 * Returning a new prepared object also gives projection and live install one immutable payload
 * rather than asking two calls to reproduce the same fingerprints.
 */
export function prepareDegradedCommitCandidate(
    state: SessionState,
    prepared: PreparedQueueApplication,
    bound: BoundCommit | null,
): CommitReadyQueueApplication {
    if (bound) {
        return {
            ...prepared,
            degradedCommitCandidate: null,
            [COMMIT_READY_QUEUE]: true,
        }
    }
    return {
        ...prepared,
        degradedCommitCandidate: buildDegradedCommitCandidate(state, prepared),
        [COMMIT_READY_QUEUE]: true,
    }
}

/**
 * CP-ctx-057 C4 — the cause, carried as a primitive so it survives serialization.
 *
 * The settlement event below already logged `error`, and that field is why the cause was
 * lost rather than how it is recovered: `Logger.formatData` sends an object through
 * `JSON.stringify`, and a standard `Error`'s `message` is NON-ENUMERABLE, so
 * `CompressionGraphError("duplicate block id", 3)` serialized to
 * `{"blockId":3,"name":"CompressionGraphError"}` — the two own assignments, never the
 * sentence naming what failed. The same formatter drops an object whose JSON runs to 50
 * characters or more ENTIRELY, with no truncation and no marker, so a richer error object
 * makes the loss total rather than partial.
 *
 * A primitive string takes `formatData`'s other branch, which has no length gate. That is
 * the whole mechanism: this is a serialization fix, not a new diagnostic channel.
 *
 * LOCAL ON PURPOSE. Teaching the global logger to serialize `Error` would change every log
 * site in the plugin, could surface stacks, and is a far wider blast radius than the one
 * event that needs this. The cap bounds VOLUME if a future message embeds large content; it
 * is not a redactor, and the current graph predicates name topology and IDs rather than
 * callback or summary bodies.
 */
const QUEUE_FAILURE_ERROR_MESSAGE_LIMIT = 1024
const QUEUE_FAILURE_ERROR_MESSAGE_TRUNCATED = "…[truncated]"

function queueFailureErrorMessage(error: unknown): string {
    let message: string
    try {
        // CP-ctx-058 L10e — THE DIAGNOSIS FIRST; `message` is now only the fallback.
        //
        // L10d split `CertifiedClosurePresentationError` so the agent reads a plain instruction
        // while the operator keeps the exact diagnosis — but it rehomed that diagnosis at ONE of
        // the six sites that settle a failed attempt (`execute.ts`'s commit catch). Every other
        // site reaches the operator only through this function, which read `message` — now the
        // AGENT's text — so `errorMessage=` published the instruction and the diagnosis reached
        // nobody. Measured on the overflow-preflight path, which has no bespoke warn beside it:
        // the operator got `opCount=N` and nothing about why.
        //
        // The `error` field beside this one cannot cover the gap either, and the reason is the
        // same serialization fact the docblock above records: `detail` is an own ENUMERABLE
        // property, so adding it pushed `JSON.stringify(error)` past `formatData`'s
        // 50-character gate (measured 44 → 204) and the key is now dropped ENTIRELY, with no
        // truncation and no marker. Restoring the primitive is therefore the whole remedy.
        //
        // Read STRUCTURALLY, exactly as `execute.ts` reads it at its own boundary: any error
        // carrying a non-empty string `detail` is one that has separated its operator text from
        // its agent text, so a later guard adopting the same split needs no edit here.
        const detail = (error as { detail?: unknown } | null | undefined)?.detail
        message =
            typeof detail === "string" && detail.length > 0
                ? detail
                : error instanceof Error
                  ? String(error.message)
                  : String(error)
    } catch {
        // A thrown value whose own string conversion throws must not add a second failure
        // to settlement. Settlement is the recovery path; it does not get to fail here.
        return "Unprintable thrown value"
    }
    // ESCAPE THE LINE BREAKS, AND DO IT BEFORE THE CAP. Both halves are load-bearing.
    //
    // WHY AT ALL: `formatData` pushes a primitive as a bare `key=value` with no escaping, and
    // `Logger.write` is newline-delimited. A raw CR or LF inside the message therefore ENDS
    // the record: `new Error("first\nsecond")` emits `errorMessage=first` followed by an orphan
    // line that no longer belongs to any event, and a message that merely STARTS with a newline
    // emits an empty `errorMessage=`. Either outcome defeats the point of carrying the message
    // at all, which is that a queue failure has to be greppable in a line-oriented log.
    //
    // WHY BEFORE THE CAP: escaping EXPANDS length (one code unit becomes two). Capping first
    // would bound a string that is not the one serialized, so the 1,024-unit limit would
    // under-measure the record it exists to bound — by up to a factor of two for a message that
    // is mostly line breaks. Cap the serialized form, not its shorter pre-image.
    //
    // Narrow on purpose: CR and LF are the two characters that break the record. Tabs and other
    // control characters do not, and escaping them would damage readability for no gain.
    message = message.replace(/\r/g, "\\r").replace(/\n/g, "\\n")
    if (message.length <= QUEUE_FAILURE_ERROR_MESSAGE_LIMIT) return message
    return (
        message.slice(
            0,
            QUEUE_FAILURE_ERROR_MESSAGE_LIMIT - QUEUE_FAILURE_ERROR_MESSAGE_TRUNCATED.length,
        ) + QUEUE_FAILURE_ERROR_MESSAGE_TRUNCATED
    )
}

/**
 * §4.7 obligation 3, single-homed — *"routes through the shared `stayOpenManagementPhase`
 * transition rather than hand-coding a subset"*.
 *
 * The obligation names five acts, and the word that matters is SUBSET: it is not enough
 * that each failure site does something reasonable, because a site that does four of the
 * five leaves the phase machinery in a state no caller can reason about. That is what had
 * happened — `prepareStagedQueue`'s catch performed all five while `execute.ts`'s outer
 * catch performed two, so a throw from `resolveAuthoredKey`, `bindPreparedQueue`, the
 * projection or (since G-02) `validateCompressionGraph` left `cooldownPending`,
 * `lastExitTier`, `stepsSinceManagement` and the turn boundary unreset. The phase could
 * then close on Tier 2 or Tier 3 with the queue still staged, and a queue discarded at
 * phase close is discarded whole.
 *
 * Making it a function rather than a rule to follow is the fix: a subset is no longer
 * expressible at a call site. The failing STAGE travels as a field, matching
 * `COMMIT_BOUNDARY_UNRESOLVED`'s `path` idiom, so the log signature stays single-homed and
 * greppable across every caller.
 *
 * Idempotent by construction — every act is an assignment to a fixed value — so a site
 * that settles after `prepareStagedQueue` already settled costs nothing and needs no
 * did-I-already guard.
 */
export function settleFailedManagementAttempt(
    state: SessionState,
    logger: Logger,
    detail: {
        stage: "prepare" | "commit" | "persist" | "overflow-commit"
        error: unknown
        attempted?: readonly number[]
    },
): void {
    // No partial effects exist to settle at any of these sites — the queue is applied by
    // `installStagedQueue`, which is no-throw by construction — so there is nothing to
    // fold, drop or retain, only the stay-open/retry state the phase machinery consumes.
    state.lastManagementSucceeded = false
    state.turnHasUnresolvedManagementRetry = true
    stayOpenManagementPhase(state)
    markPersistPending(state, "staged-queue-application-failed")

    logger.error("Queue execution failed — nothing applied, queue retained whole", {
        stage: detail.stage,
        attempted: detail.attempted ?? state.stagedOps.map((entry) => entry.seq),
        retained: state.stagedOps.map((entry) => entry.seq),
        generation: state.managementActivityGeneration,
        error: detail.error,
        errorMessage: queueFailureErrorMessage(detail.error),
    })
}

/**
 * CP-ctx-058 §5.3 step 4 — the valuations the DEGRADED (unbound) route needs to describe itself
 * truthfully. Deliberately the same functions `bindPreparedQueue` takes, under the same
 * names, so the two application paths visibly share one contract rather than growing two.
 *
 * `valueCertifiedSiblings` closes the second term. It is ONE valuer per queue application, shared
 * by every intent, so two intents in one batch cannot price the same occurrence against different
 * views — and shared by both ROUTES, so parity is a property of the contract rather than of two
 * implementations that happen to agree.
 */
export interface RealSummaryValuation {
    countSummaryTokens: (storedSummary: string) => number
    /**
     * CP-ctx-058 L6b — `countLegacySummaryTokens` IS GONE. It valued the stored summary a second
     * time in the Claude-2 counter so the degraded route could report a legacy correction beside
     * its ordinary one. One currency remains, so `countSummaryTokens` is the whole contract.
     */
    valueCertifiedSiblings: CertifiedSiblingValuer
}

/**
 * CP-ctx-058 §5.3 step 4 — denominate a DEGRADED application in what it actually committed.
 *
 * THE CLAIM THIS REPLACES was that a degraded batch "has no real summary to be denominated
 * against, so the placeholder figures are what it actually applied". It is false in both terms.
 *
 *  · SUMMARY. `buildDegradedRecords` stores `candidate.compressSummaries`, which
 *    `computeQueueApplication` built by `addCompressedBlockHeader(blockId, …)` with the REAL
 *    allocated ID — not the staged `PLACEHOLDER_BLOCK_ID_FOR_STAGED_TOKEN_ESTIMATE`. So the
 *    degraded route commits `s` bytes while crediting `r - p`, exactly the discrepancy the bound
 *    route corrects. What degraded mode lacks is a bound COMMIT, not a real summary.
 * ⚠ THE SECOND TERM IS STILL OPEN HERE, exactly as it is at bind, and "no induced revisions ⇒
 *   nothing to value" is false. A compress that preserves one output by compound ref leaves its
 *   parent standing and prunes that parent's OTHER outputs — on BOTH routes, through ONE
 *   certifier. `computeQueueApplication` passes `removableToolIds: op.manageableToolIds` into
 *   `deriveOutputAuthorityCandidate` (`exact-candidate-topology.ts:222`), which decides each
 *   output's disposition; bind reads that decision directly (`bind.ts`) and writes CI-1's journal
 *   revisions, while THIS route reads the candidate's already-derived
 *   `survivingDirectCallIds` — the `const survivingDirect = new Set(prepared.candidate.…)` read,
 *   whose own comment says "READ, never re-derived here" — and writes its induced-prune revisions
 *   into `graph.outputs.revisions`. Neither route values them, so both carry the summary cost
 *   alone, and this arm's label says only what it actually corrected.
 *   (Cited by SYMBOL, not by line: an earlier draft of this note carried `:1803`, a number read
 *   from the working tree before later edits in this same file shifted it to `:1825`. A
 *   cross-reference inside the file it points into drifts on every edit above it.)
 *
 *   ⚠ DO NOT re-derive this from the flat `manageToolIds` assembled above. That trio is WRITTEN
 *   and never READ in `lib/` — CP-ctx-054 retired the flat render path (`bind.ts:270`,
 *   `overflow-protection.ts:1761`, `types.ts:1707`); the surviving `state.manage.toolIds` readers
 *   are fork/migration/persistence validation only. An earlier draft of this very docblock named
 *   it as the live mechanism and said "the renderer stubs by `state.manage.toolIds`", which sent
 *   one implementation attempt looking for a flat-marks-versus-certifier reconciliation that does
 *   not exist. The certified candidate is the single authority; there is nothing to reconcile it
 *   against.
 *
 * FAILURE IS ALL-OR-NOTHING, and that is §5.4 rather than convenience: a half-corrected arm would
 * report a number denominated one way for one term and another way for the rest, which is
 * precisely "a number from X reported solely as Y". Any failure — an uncountable summary, a
 * missing anchor side — returns the staged plan under its own honest label and records why. The
 * queue still applies: this is an accounting arm, not a gate, and declining to apply a queue that
 * already committed its bytes would be a worse answer than reporting the plan.
 */
function degradedApplicationEffects(
    prepared: PreparedQueueApplication,
    candidate: QueueApplicationCandidate,
    valuation: RealSummaryValuation | undefined,
    logger?: Logger,
): AppliedEffectsRecord {
    const staged: AppliedEffectsRecord = {
        representation: "staged-placeholder",
        totalDelta: candidate.totalDelta,
        preAnchorDelta: candidate.preAnchorDelta,
        postAnchorDelta: candidate.postAnchorDelta,
        // §5.4 all-or-nothing: an uncorrected arm keeps the plan's own credit, so the deltas and
        // the credit stay denominated the same way. Before b2 these disagreed on this route.
        credit: candidate.creditedTokens,
        perIntentSummaryAfter: new Map(),
        // EMPTY, never a zero per intent. A row with no entry is left exactly as staged by the
        // line-item builder, which is the honest rendering of "nothing was corrected"; a zero
        // would claim the closure was valued and found to be worth nothing.
        perIntentSiblingDelta: new Map(),
    }
    if (!valuation) return staged
    try {
        // The SAME filter `buildDegradedRecords` applies, so the blocks this arm denominates and
        // the blocks that route actually writes cannot disagree about membership.
        const opBySeq = new Map(prepared.effectiveOps.map((op) => [op.seq, op]))
        const summaryByBlockId = new Map(
            candidate.compressSummaries.map((summary) => [summary.blockId, summary.summary]),
        )
        let preCorrection = 0
        let postCorrection = 0
        // CP-ctx-058 §5.3 step 4 — THE CERTIFIED-CLOSURE SIBLING TERM, kept in its own
        // accumulators rather than folded into the summary correction above. They move the same
        // numbers in OPPOSITE directions — a summary correction is subtracted from the deltas, a
        // sibling saving is added — so one net accumulator would make each term unobservable in
        // the other's presence, and the suite could not assert either alone.
        let preSibling = 0
        let postSibling = 0
        /** seq -> this intent's signed ordinary sibling delta, for the agent-visible line items. */
        const perIntentSiblingDelta = new Map<number, number>()
        // CP-ctx-058 §5.3 step 4 — the CREDIT arm, closing b1's recorded residual.
        //
        // Expressed as a correction to `candidate.creditedTokens` rather than as a fresh sum over
        // every intent, and that is a correctness choice rather than a shortcut:
        // `max(0, …)` does NOT distribute over a sum, so an aggregate subtraction from the total
        // would give a different answer than the bound route's per-intent rebuild whenever one
        // intent is growth-heavy. Re-deriving the whole sum instead would have to reproduce the
        // withholding subtraction this candidate already carries (`creditedTokens` arrives net of
        // `withheld.creditedTokens`) — a second home for a rule that is not this arm's to own.
        // Adjusting only the compress terms is exact BECAUSE the withheld classes are block
        // prunes and regions: a compress is never withheld, so every term touched below is
        // present in the post-withholding candidate. That premise is asserted, not assumed.
        let creditCorrection = 0
        const perIntentSummaryAfter = new Map<number, number>()
        const withheldSeqs = new Set([
            ...candidate.blockRemovals.seqs,
            ...candidate.regionApplications.seqs,
        ])
        for (const row of candidate.perOpSummaries) {
            if (row.tool !== "compress" || row.blockId === undefined) continue
            const op = opBySeq.get(row.seq)
            const storedSummary = summaryByBlockId.get(row.blockId)
            if (op?.tool !== "compress" || storedSummary === undefined) continue
            const preAnchor = candidate.preAnchorBySeq.get(row.seq)
            if (preAnchor === undefined) {
                throw new Error(`staged compress (seq ${row.seq}) has no recorded anchor side`)
            }
            if (withheldSeqs.has(row.seq)) {
                throw new Error(
                    `staged compress (seq ${row.seq}) is in a withheld class; the credit ` +
                        `correction below assumes compress intents are never withheld`,
                )
            }
            const committed = valuation.countSummaryTokens(storedSummary)
            perIntentSummaryAfter.set(row.seq, committed)
            const correction = committed - (op.newSummaryTokens ?? 0)
            // The SAME rule bind applies when it rebuilds per-intent credit from committed bytes:
            // `max(0, before − committedAfter)`. Since this intent's counted contribution is
            // `before − placeholderAfter`, subtracting `correction` yields `before − committedAfter`
            // exactly, and the two routes are then provably equal rather than nearly so.
            const contribution = candidate.contributionsBySeq.get(row.seq)
            if (contribution === undefined) {
                throw new Error(
                    `staged compress (seq ${row.seq}) has no recorded counted contribution`,
                )
            }
            // CP-ctx-058 §5.3 step 4 — the certified closure, through the SAME certifier the
            // degraded writer authors its induced-prune revisions with a few lines away
            // (`prepareDegradedCommitCandidate`). Derived from `prepared.raw` and this op exactly
            // as that writer derives it, so the set this arm VALUES and the set that route PRUNES
            // are one decision rather than two that must be kept in step.
            const derived = deriveOutputAuthorityCandidate(prepared.raw, op)
            if (!derived.valid) throw new Error(derived.error.message)
            const sibling = valuation.valueCertifiedSiblings(derived.topology.outputEffects)
            perIntentSiblingDelta.set(row.seq, sibling)
            // The SAME expression bind evaluates: `max(0, before + sibling − committedAfter)`.
            // `contribution.ordinary` is `before − placeholderAfter`, so subtracting `correction`
            // gives `before − committedAfter`; adding the signed sibling term then reaches the
            // identical value bind reaches by rebuilding `before`. Parity is therefore arithmetic,
            // not agreement.
            creditCorrection +=
                Math.max(0, contribution.ordinary - correction + sibling) -
                Math.max(0, contribution.ordinary)
            if (preAnchor) {
                preCorrection += correction
                preSibling += sibling
            } else {
                postCorrection += correction
                postSibling += sibling
            }
        }

        // Both terms land on the anchor side their own intent was counted into, and they carry
        // OPPOSITE signs by construction: a committed summary larger than its placeholder costs
        // the batch (subtract), a pruned sibling body recovers (add, or costs when its induced
        // stub exceeds the body it replaces).
        return {
            representation: "degraded-real-summary",
            totalDelta:
                candidate.totalDelta -
                (preCorrection + postCorrection) +
                (preSibling + postSibling),
            preAnchorDelta: candidate.preAnchorDelta - preCorrection + preSibling,
            postAnchorDelta: candidate.postAnchorDelta - postCorrection + postSibling,
            credit: candidate.creditedTokens + creditCorrection,
            perIntentSummaryAfter,
            perIntentSiblingDelta,
        }
    } catch (error) {
        if (error instanceof OrdinaryAccountingError) throw error
        logger?.warn(
            "Degraded queue application could not be denominated in committed bytes — reporting the staged plan",
            { error, representation: staged.representation },
        )
        return staged
    }
}

/**
 * The post-withholding candidate an application actually applies, resolved in ONE place.
 *
 * `installStagedQueue` and `valueQueueApplication` both need it, and they must not answer it
 * separately: the record is built before the install and the install then reports it, so a second
 * withholding rule would let the valued batch and the applied batch differ by exactly the
 * operations CP-033 B-1 and Gate C re-audit R3 withhold. Pure and side-effect-free, so calling it
 * twice is a repetition of arithmetic rather than a second evaluation of a counter — the
 * distinction that makes this shareable where a `RealSummaryValuation` was not.
 */
/**
 * CP-ctx-058 R-C7 — EXPORTED so a caller can ask THE INSTALL'S OWN TRUTH about withholding.
 *
 * ⚠ Exported rather than re-derived, and the distinction is the whole point. The projection
 * valuation must fail closed when a staged operation would not be expressed in the install it
 * prices ("never credit zero by absence"), and the only sound way to ask that question is to ask
 * the function that ANSWERS it for the install itself. A second predicate spelling the same rule
 * is the two-descriptions drift class this CP has closed at four addresses — and it would be
 * invisible here, because both copies would agree until the day the rule changed.
 *
 * `withheldSeqs` is additive: `withheldSeqCount` is retained for `installStagedQueue`'s
 * `opCount` arithmetic, and the seqs let a refusal NAME what it refused rather than count it.
 */
export function resolveAppliedCandidate(
    prepared: Pick<PreparedQueueApplication, "candidate">,
    bound: BoundCommit | null | undefined,
): {
    candidate: QueueApplicationCandidate
    withheldSeqCount: number
    withheldSeqs: readonly number[]
} {
    const computed = prepared.candidate
    const withheld = bound
        ? null
        : withheldStagedEffectsOf(computed.blockRemovals, computed.regionApplications)
    if (withheld === null || withheld.seqs.length === 0) {
        return { candidate: computed, withheldSeqCount: 0, withheldSeqs: [] }
    }
    return {
        withheldSeqCount: withheld.seqs.length,
        withheldSeqs: withheld.seqs,
        candidate: {
            ...computed,
            totalDelta: computed.totalDelta - withheld.totalDelta,
            preAnchorDelta: computed.preAnchorDelta - withheld.preAnchorDelta,
            postAnchorDelta: computed.postAnchorDelta - withheld.postAnchorDelta,
            creditedTokens: computed.creditedTokens - withheld.creditedTokens,
            perOpSummaries: computed.perOpSummaries.filter(
                (summary) => !withheld.seqs.includes(summary.seq),
            ),
        },
    }
}

/**
 * CP-ctx-058 §5.3 step 4 — value ONE queue application, ONCE, before anything installs it.
 *
 * Every consumer reads the returned record: the live install, the projected install whose bytes
 * `persist` writes, the credit, the reported deltas and the agent-visible line items. See
 * `AppliedEffectsRecord` for why a shared callback was not sufficient and a shared RESULT is.
 *
 * THE BOUND ARM IS A READ-THROUGH, deliberately. Bind already valued every committed summary and
 * already rebuilt its per-intent credit from those bytes (§7.26's landed arm); re-deriving either
 * here would be a second authority over numbers that are already sealed into the bound
 * fingerprint. This function's job on that route is to present them under one shape, not to
 * recompute them.
 */
export function valueQueueApplication(
    prepared: PreparedQueueApplication,
    bound?: BoundCommit | null,
    valuation?: RealSummaryValuation,
    logger?: Logger,
): AppliedEffectsRecord {
    const { candidate } = resolveAppliedCandidate(prepared, bound)
    if (!bound) return degradedApplicationEffects(prepared, candidate, valuation, logger)
    const perIntentSummaryAfter = new Map<number, number>()
    const perIntentSiblingDelta = new Map<number, number>()
    for (const row of candidate.perOpSummaries) {
        if (row.tool !== "compress") continue
        const entry = bound.ordinaryEffects.perIntent[String(row.seq)]
        // Only a compress intent's `after` was rebuilt from committed bytes; every other intent
        // passes through, which is what preserves the compiler's subsumed zero-credit rule.
        if (entry) perIntentSummaryAfter.set(row.seq, entry.after)
        // CP-ctx-058 §5.3 step 4 — READ THROUGH, exactly as the arms above are. Bind already
        // valued this closure and already folded it into `perIntent.before` and the sealed
        // `stagedApplicationEffects`; re-deriving it here would be a second authority over a
        // number the bound fingerprint's inputs already depend on.
        const sibling = bound.siblingDeltasBySeq.get(row.seq)
        if (sibling !== undefined) perIntentSiblingDelta.set(row.seq, sibling)
    }
    return {
        ...bound.stagedApplicationEffects,
        credit: bound.ordinaryEffects.nonnegativeManagedCredit,
        perIntentSummaryAfter,
        perIntentSiblingDelta,
    }
}

/**
 * The no-throw live-state application, plus CP-042 obligation 2.
 *
 * Pure data movement by construction — every value was computed and validated by
 * `prepareStagedQueue`, bind, and `prepareDegradedCommitCandidate`. Under
 * `runDurableMutation` this runs only after the candidate has been durably persisted, which is
 * what makes "did not persist ⇒ did not apply" true.
 *
 * The overload pair below sits here rather than above `degradedApplicationEffects` for a
 * mechanical reason worth stating so it is not "tidied" back: TypeScript requires overload
 * declarations to be immediately followed by their implementation, so nothing — not even a
 * helper this function alone calls — may be placed between them.
 */
export function installStagedQueue(
    state: SessionState,
    prepared: CommitReadyQueueApplication,
    bound?: BoundCommit | null,
    effects?: AppliedEffectsRecord,
    logger?: Logger,
): ApplyStagedQueueResult
// eslint-disable-next-line no-redeclare -- TypeScript overload declaration.
export function installStagedQueue(
    state: SessionState,
    prepared: PreparedQueueApplication,
    bound: BoundCommit,
    effects?: AppliedEffectsRecord,
    logger?: Logger,
): ApplyStagedQueueResult
// eslint-disable-next-line no-redeclare -- TypeScript overload implementation.
export function installStagedQueue(
    state: SessionState,
    prepared: PreparedQueueApplication | CommitReadyQueueApplication,
    /**
     * §15 steps 5+6 — the journal writers' payload.
     *
     * OPTIONAL, and the optionality is a real distinction rather than convenience: a caller
     * with no bound candidate is one that never resolved a commit boundary, and CB-2 makes
     * the boundary the thing every revision in a commit shares. Committing records without
     * one would produce revisions that no survival check could ever evaluate (RJ-2 selects
     * "the latest revision whose commit survives"), which is strictly worse than committing
     * none. Tests that exercise ML-3 ordering or object identity pass nothing here on
     * purpose; production callers always bind first.
     */
    bound?: BoundCommit | null,
    /**
     * CP-ctx-058 §5.3 step 4 — the applied effects, VALUED ONCE BY THE CALLER.
     *
     * This used to be a `RealSummaryValuation`, and the change is the landing's point. Explicit
     * execute calls this function TWICE for one queue — once over the shallow-cloned `projected`
     * state whose bytes `persist` writes, once over live state — so while the valuation arrived
     * here, each call evaluated it again and the persisted and live denominations agreed only
     * because the counter happened to be deterministic. A counter failing on exactly one of the
     * two invocations was measured producing a persisted legacy base of 19,485 against a live
     * 19,486. Taking the RESULT instead makes that agreement structural: there is no counter here
     * to invoke a second time.
     *
     * Optional so the many direct-install tests exercising ML-3 ordering, object identity or
     * withholding keep their existing (staged-placeholder) disposition unchanged — when absent,
     * one valuation-free record is built below, which is exactly what those callers had before.
     */
    effects?: AppliedEffectsRecord,
    logger?: Logger,
): ApplyStagedQueueResult {
    const { ops, effectiveOps } = prepared

    // CP-ctx-047 §4.3 — THE APPLICATION SIGNAL, advanced here and nowhere else.
    //
    // THIS FUNCTION IS THE POINT BOTH APPLICATION PATHS SHARE: `execute.ts:371` (explicit) and
    // overflow's `hooks.ts:460`. That shared-ness is the entire reason the counter lives here
    // rather than at either caller — §4.3 names BOTH paths, and `postManagementBaseline` was
    // unusable for this precisely because it is armed by execute only.
    //
    // UNCONDITIONAL, and deliberately so. An install that withholds every effect (a block prune
    // with no bound commit, below) still consumed the queue and still changed what a retained
    // `enumerate` scope describes, so it is an application by the only test §4.3 applies. Gating
    // this on "did anything actually land" would reintroduce the silent-miss class the field
    // exists to close.
    //
    // Safe on the projection path. `execute.ts:664` runs this same function over a shallow-cloned
    // `projected` state for 6.1's candidate bytes; a number is copied by value, so the throwaway
    // run advances the clone and cannot touch live state — which is exactly what `execute.ts:595`
    // records about this field's process-local neighbours.
    state.queueApplicationGeneration++

    // CP-033 B-1 — with no bound commit there is no removal record, so a block prune must be a
    // TRUE NO-OP rather than a silent non-effect. Every effect it contributed is withheld here:
    // it adds no removal record to the graph, contributes no applied line item, and earns no
    // token credit. The block's current renderability and address are the same graph-derived fact.
    //
    // This is the disposition CP-037 already chose for an operation that cannot honestly apply
    // — `deriveEffectiveOps` DROPS a compress with no surviving target rather than half-applying
    // it — and the disposition Wave 1's discipline requires: an operation that cannot apply is
    // refused or disclosed, never silently voided.
    //
    // RETENTION IS DELIBERATELY NOT ADDED. Under this fix the block stays addressable, so the
    // agent can simply re-issue the prune; retention machinery would be scope the defect does
    // not need.
    //
    // Gate C re-audit R3 — REGION operations join it, on identical reasoning and with identical
    // consequences. `installBoundCommit` is the only installer of the region journal the sibling
    // materializer renders from, so an unbound region operation changes no byte while its
    // candidate still claimed the saving. Both classes are withheld through ONE subtraction, so
    // `opCount`, both currencies' anchor split, credit and the applied line items stay consistent
    // with each other by construction rather than by two parallel edits agreeing.
    // Gate C re-audit 3 — the dependency reversal that used to join this sum is gone with the
    // staging-time model that needed it. `regionApplications` now carries each region's COUNTED
    // delta, which is already net of anything a same-batch compress subsumes, so withholding it
    // on the unbound route removes exactly what the totals contained and nothing more.
    // ONE home for the withholding rule, shared with `valueQueueApplication` so the batch that
    // was valued and the batch that applies cannot differ by the withheld classes.
    const { candidate, withheldSeqCount } = resolveAppliedCandidate(prepared, bound)
    // CP-ctx-058 §5.3 step 4 — the applied effects, valued ONCE. Supplied by every production
    // caller; built here, valuation-free, only for the direct-install tests that pass none.
    const applied = effects ?? valueQueueApplication(prepared, bound, undefined, logger)
    // F-1 / CP-ctx-051 §6.1 — the degrade path still has to close the graph, and its complete
    // floor+record candidate must be resolved
    // BEFORE `installQueueApplication` runs. Post-bind preparation already ran every
    // throw-capable ancestry/validation step over the graph, not a summary scratch array,
    // so the projection and live install consume one byte-identical, no-throw candidate. The
    // durable floor — not the candidate's direct omission list — is the authority this candidate extends.
    const degraded = bound ? null : prepared.degradedCommitCandidate

    installQueueApplication(state, candidate, applied, bound)
    if (applied.acceptedProducts) {
        state.outputAuthority = applied.acceptedProducts.outputAuthority
        state.manage = applied.acceptedProducts.manage
        state.accumulationAnchor = applied.acceptedProducts.accumulationAnchor
        if (applied.acceptedProducts.withholding) {
            const withheld = applied.acceptedProducts.withholding
            state.overflowWithheldCallIds = withheld.calls
            state.overflowWithheldOutputs = withheld.outputs
            state.overflowWithheldRegionKeys = withheld.keys
            state.overflowWithheldRegions = withheld.regions
        }
    } else if (bound) installBoundCommit(state, bound)
    else if (degraded) {
        state.outputAuthority = degraded.graph
    }

    if (ops.length > 0) {
        // Obligation 2, gated on the ATTEMPT rather than the effect, deliberately (CP-037
        // B-1F). An application whose every operation was dropped by current-turn exclusion
        // still SUCCEEDED — it ran to completion and `clearStagedOps` below consumes the
        // queue — so there is nothing left to retry, and leaving
        // `turnHasUnresolvedManagementRetry` set would advertise a retry against a queue that
        // no longer exists. `phaseHadManagementTool` likewise records that management ran this
        // phase, which it did.
        state.stats.totalManageTokens += state.stats.manageTokenCounter
        state.stats.manageTokenCounter = 0
        state.phaseHadManagementTool = true
        state.turnHasUnresolvedManagementRetry = false
    }

    // CP-ctx-065: only an actual application owes a new figure/map, not staging or an
    // all-dropped attempt. A primitive keeps candidate-before-persist notification private.
    if (effectiveOps.length - withheldSeqCount > 0) state.managementAppliedSinceNotice = true

    clearStagedOps(state)

    // Gate C B2a — when a commit exists, the aggregates this application REPORTS are read back
    // off the sealed arm rather than off the candidate. The two carry the same numbers today
    // (`prepareDegradedCommitCandidate` spreads `prepared` unchanged when bound, so bind built
    // this arm from the very object `candidate` aliases), and reading the bound one is what
    // keeps that an invariant instead of a coincidence: overflow preflight applies
    // `preAnchorDelta` directly, so a future edit that let the two diverge would apply
    // arithmetic no digest covered.
    //
    // ⚠ CORRECTED CLAIM (CP-ctx-058 §5.3 step 4). This used to read: "The degraded path keeps the
    // candidate's own figures deliberately. They are the truthful account of what it applied."
    // They are not. A degraded batch stores the REAL summary and prunes the retained siblings the
    // compress marked, then credited the staged plan for both — see `degradedApplicationEffects`
    // for the two mechanisms and the evidence. What remains true, and is preserved, is that the
    // degraded figures are the ones carrying the block-removal and region WITHHOLDING subtracted
    // just above, which no bound arm describes because a degraded batch never bound one: the
    // correction is applied to the post-withholding `candidate`, so both survive together.
    // ⚠ NOTHING IS VALUED HERE ANY MORE, and that is the b2 change. This site used to select
    // between the bound arm and a freshly-computed degraded arm, which meant the SECOND install
    // of a two-install explicit execute re-ran the valuation. `applied` was resolved once, above,
    // from the caller's record.
    return {
        // The EFFECT, not the attempt (CP-037 B-1F). Every consumer of `opCount` asks what
        // this application actually did: `qualifiesForCapacityEvidence` and
        // `qualifiesForResetCompletion` both refuse at `opCount <= 0`, overflow's
        // `isResetApply` gates on `> 0`, and the execute result reports it to the agent. CP-036
        // already specifies this reading — `qualifiesForCapacityEvidence`'s own contract names
        // "a zero-applied result" among the non-events that "reach here with `opCount === 0`"
        // — so an all-dropped application must present zero here or it would record capacity
        // evidence, complete a reset, and arm a baseline for work it did not do.
        //
        // Inert on every pre-existing path: both production callers refuse an empty queue
        // before preparing, and without exclusion `effectiveOps` is `ops`.
        // CP-033 B-1 — a withheld block prune is not applied, so it is not counted. This is
        // load-bearing rather than cosmetic: `qualifiesForCapacityEvidence`, reset completion
        // and `isResetApply` all gate on `opCount > 0`, so a degraded batch of nothing but block
        // prunes must present ZERO here or it would record capacity evidence, complete a reset
        // and arm a baseline for work it did not do.
        opCount: effectiveOps.length - withheldSeqCount,
        // CP-ctx-058 §5.3 step 4 — read off the record the deltas below came from, in the same
        // object literal, so the label and the numbers cannot be sourced differently.
        representation: applied.representation,
        removalGuard: applied.removalGuard,
        ...(applied.creditedRelief === undefined ? {} : { creditedRelief: applied.creditedRelief }),
        totalDelta: applied.totalDelta,
        preAnchorDelta: applied.preAnchorDelta,
        postAnchorDelta: applied.postAnchorDelta,
        // CP-ctx-058 §5.3 step 4 — the AGENT-VISIBLE line items, corrected on BOTH routes.
        //
        // `withBoundEffects` used to do this for the bound route only, which is why a degraded
        // execute reported a compress as `(~114→~41)` — the placeholder it carried — while
        // actually committing 44. Doing it here, off the one record, makes the two routes report
        // the same shape for the same queue and leaves that function with only the totals to
        // substitute. Compress-only, exactly as before: for a compress `before − after` IS
        // `plannedDelta`'s own definition, whereas a prune's `before` is `max(0, plannedDelta)`
        // and the same arithmetic would discard a growth-heavy operation's sign.
        perOpSummaries: candidate.perOpSummaries.map((summary) => {
            const after = applied.perIntentSummaryAfter.get(summary.seq)
            // A null `beforeTokens` is `computeLiveRemoved`'s DD-5 degradation rung — the compress
            // staged without a live-removed estimate at all. There is no transition to express, so
            // the row is left exactly as staged rather than given a committed `after` beside a
            // `plannedDelta` derived from something else.
            if (summary.tool !== "compress" || after === undefined) return summary
            if (summary.beforeTokens === null) return summary
            // CP-ctx-058 §5.3 step 4 — the certified closure rides in `beforeTokens`, exactly as
            // it does in `perIntent.before`, so ONE rule holds at every surface: a row's
            // `before − after` IS its `plannedDelta`, and the rows still sum to the reported
            // total. Reporting a corrected grand total over closure-blind rows would be the
            // internal inconsistency b2-i's line-item work exists to prevent, one term later.
            // Absent entry, not zero: a route that valued no closure leaves the row as staged.
            const before = (applied.perIntentBefore?.get(summary.seq) ?? summary.beforeTokens) + (applied.perIntentSiblingDelta.get(summary.seq) ?? 0)
            return { ...summary, beforeTokens: before, afterTokens: after, plannedDelta: before - after }
        }),
    }
}

/**
 * Identity of the two counters a plan is denominated in (§6.1).
 *
 * DEVIATION, recorded: §6.1's signature passes `config`. The currency identity that config
 * *implies* is resolved by `overflow-protection.ts` (provider/model from the last real user
 * message, `counter.kind` as the tokenizer), so passing the RESOLVED identity keeps the
 * compiler pure and avoids importing overflow machinery into the queue module. The compiler
 * never re-derives it, which is also what makes a plan's counters auditable.
 *
 * CP-ctx-058 L6 fixes — `legacyCounterId: string` IS GONE, as write-only dead code rather than as
 * part of §5.5's twin retirement. It had exactly one writer (`resolveQueueCurrencyIdentity`) and no
 * reader anywhere in `lib/`: every other member of this interface is consumed where the plan
 * records its ordinary and overflow currencies, and that one was not. It is also absent from the
 * bound fingerprint's hashed payload — `computeBoundFingerprint` names its inputs explicitly and
 * this interface is not among them — so removing it moves no digest and no persisted byte. The
 * L6b twin removal left it standing because it names the retained Claude-2 fallback rather than
 * the retired twin; what retires it is that nothing reads it.
 */
export interface QueueCurrencyIdentity {
    ordinaryCounterId: string
    ordinaryCounterEpoch: string | null
    reading: ProviderReadingIdentity
    overflowCounterId: string
    provider: string
    model: string
    tokenizer: string
}

/**
 * §6.1 — compile the staged queue into an UNBOUND plan.
 *
 * "Unbound" is enforced by the types, not by discipline: `BoundaryFreeCompressDraft` has no
 * `blockId` field and `BoundaryFreeCommitDraft` has no commit boundary, so a valid plan
 * cannot carry either even by mistake. Real IDs and the shared commit arrive only at bind.
 *
 * Total by construction (§6.1): any internal throw becomes `{valid:false, errors,
 * displaySummaries}` rather than propagating, so a malformed intent disables execution
 * without destroying the queue.
 */
export function compileQueue(
    rawMessages: readonly WithParts[],
    activeView: ActiveRepresentationTable,
    stagedIntents: readonly StagedOperation[],
    currency: QueueCurrencyIdentity,
): QueueCompileResult {
    // CQ-10, and it is TOTAL: empty resulting intents ⇒ empty-valid, whatever the cause
    // (init, clear-all, scoped clear of the last op, successful execution, phase close,
    // reset, compaction, restart, orphan reconciliation). The variant carries no reading,
    // no effects and no draft, so no consumer can read stale authority from a closed phase.
    if (stagedIntents.length === 0) {
        return { valid: true, empty: true, displaySummaries: [] }
    }

    const errors: PlanError[] = []
    const displaySummaries: string[] = []

    try {
        // F-12 — ONE batch, TWO orderings, recorded rather than aligned.
        //
        // `prepareStagedQueue` sorts by authored key (CJ-2 allocates block IDs in that order,
        // and CJ-1 takes a record's replay position from it). This re-sorts the same intents
        // by arrival `seq`. Correctness is unaffected: the per-intent maps are seq-keyed, the
        // sums are order-independent, and bind re-sorts drafts by authored key before writing
        // anything. What DOES differ is presentation — `displaySummaries` is emitted in this
        // seq order, while the execute result's line items derive from `perOpSummaries` in
        // authored order. The two agree in ordinary operation (a tool call staged earlier in
        // the same message has the lower part index) and diverge only under the concurrency
        // DD-61's unresolved half addresses. Documented, not aligned, because seq order is the
        // right choice for a plan preview: it is the order the agent staged them in.
        const ops = [...stagedIntents].sort((a, b) => a.seq - b.seq)
        if (currency.ordinaryCounterEpoch === null) {
            return {
                valid: false,
                errors: [
                    {
                        code: "ordinary-counter-epoch-unestablished",
                        message: "Ordinary counter epoch is not established",
                    },
                ],
                displaySummaries,
            }
        }
        const stale = ops.find((op) => op.counterEpoch !== currency.ordinaryCounterEpoch)
        if (stale) {
            return {
                valid: false,
                errors: [
                    {
                        seq: stale.seq,
                        code: "stale-counter-epoch",
                        message: "Staged operation belongs to a stale ordinary counter epoch",
                    },
                ],
                displaySummaries,
            }
        }
        // §2.13 AM-1: `absent` exposes no address at all, and `external-bodyless` carries one
        // only when the target still resolves. An unresolvable target therefore yields no
        // parent rather than a fabricated one — which is what keeps a preserve entry from
        // silently claiming a parent that is not in the selected set.
        const parentOf = (callID: string): string | undefined => {
            const active = activeView.get(callID)
            if (active === undefined || active.kind === "absent") {
                return undefined
            }
            return active.address?.parentMessageId
        }

        // §6.2 dispositions, from the ONE definition the degrade path also reads (F-25).
        const dispositions = intentDispositions(ops, rawMessages)
        // Gate C re-audit 4 — the ONE contribution derivation `computeQueueApplication` also
        // reads, so the bound effects and the candidate aggregates cannot disagree about what a
        // covered target contributes.
        const contributions = countedContributions(ops, rawMessages)

        const intents: IntentDisposition[] = []
        const outputRevisionDrafts: BoundaryFreeCommitDraft["outputRevisionDrafts"] = []
        const compressBlockDrafts: BoundaryFreeCompressDraft[] = []
        const blockRemovalDrafts: BoundaryFreeBlockRemovalDraft[] = []
        const regionRevisionDrafts: BoundaryFreeRegionRevisionDraft[] = []
        const ordinaryPerIntent: OrdinaryCurrencyEffects["perIntent"] = {}
        const overflowPerIntent: OverflowCurrencyEffects["perIntent"] = {}

        let finalSignedDelta = 0
        let nonnegativeManagedCredit = 0
        // §9.3 Lane 3 item 1 — built lazily, at most once per `compileQueue` call, matching
        // `buildRawMessageIndex`'s own "one fresh index per reconcile/request" contract (never
        // per-target). `undefined` until the first counted compress is reached; most calls to
        // `compileQueue` stage no compress at all, so most calls never build it.
        let rawIndexForCandidates: RawMessageIndex | undefined

        for (const op of ops) {
            const targets = targetsOf(op)
            const disposition: IntentDisposition["disposition"] =
                dispositions.get(op.seq) ?? "visible"

            intents.push({ seq: op.seq, tool: op.tool, disposition, targets })

            // Gate C re-audit 4 — `counted` is now "anything of this operation survives", not a
            // first-target verdict. A partly covered prune is counted, contributes only its
            // surviving targets' deltas, and drafts only those targets below.
            const contribution = contributions.get(op.seq)!
            const counted = !contribution.fullySubsumed
            const ordinaryDelta = contribution.ordinary
            const credit = counted ? Math.max(0, ordinaryDelta) : 0
            if (counted) {
                finalSignedDelta += ordinaryDelta
                nonnegativeManagedCredit += credit
            }

            ordinaryPerIntent[String(op.seq)] = {
                before: beforeTokensOf(op),
                after: afterTokensOf(op),
                credit,
                removed:
                    op.tool === "compress"
                        ? (op.removedComponents ?? {
                              ordinary: op.liveRemoved ?? 0,
                              reasoning: 0,
                              framing: 0,
                          })
                        : isRegionPrune(op) || isRegionExtractDistill(op)
                          ? {
                                ordinary: (isRegionPrune(op) ? op.regions : [op.region])
                                    .filter(
                                        (target) =>
                                            !stagedIntents.some(
                                                (parent) =>
                                                    parent.tool === "compress" &&
                                                    parent.manageableMessageIds.includes(
                                                        target.parentMessageId,
                                                    ),
                                            ),
                                    )
                                    .reduce((sum, target) => sum + target.beforeTokens, 0),
                                reasoning: 0,
                                framing: 0,
                            }
                          : op.tool === "prune" && !isBlockPrune(op) && op.targetMasses
                            ? (contribution?.survivingCallIds ?? op.callIDs).reduce(
                                  (sum, id) => ({
                                      ordinary:
                                          sum.ordinary + (op.targetMasses![id]?.ordinary ?? 0),
                                      reasoning: 0,
                                      framing: sum.framing + (op.targetMasses![id]?.framing ?? 0),
                                  }),
                                  { ordinary: 0, reasoning: 0, framing: 0 },
                              )
                            : { ordinary: beforeTokensOf(op), reasoning: 0, framing: 0 },
            }
            // Pre/post-reading attribution is a BIND-time property: it depends on the exact
            // provider reading the bound candidate anchors to, which an unbound plan has no
            // commit for. The plan carries the per-intent totals; bind recomputes the split.
            overflowPerIntent[String(op.seq)] = {
                preReading: 0,
                postReading: counted ? op.plannedDelta : 0,
                provenCredit: credit,
            }

            if (!counted) {
                continue
            }

            // §2.14 fail-closed, and it must gate EVERY counted/record-producing tool kind.
            // Bind sorts drafts by authored key and CJ-1 uses that key as both replay position
            // and record identity, so a compress record without one is exactly as unorderable
            // as an output revision. Subsumed operations continue above because they emit no
            // record; reaching this gate without a key disables the plan.
            const authoredKey = op.authoredKey
            if (!authoredKey) {
                errors.push({
                    seq: op.seq,
                    code: "missing-authored-key",
                    message:
                        `Staged ${op.tool} (seq ${op.seq}) has no §2.14 authored key, so its ` +
                        `record could not be ordered or identified at commit.`,
                })
                continue
            }

            if (isRegionPrune(op) || isRegionExtractDistill(op)) {
                // CP-040 §3.5.2 — the sibling domain's drafts.
                //
                // A LANE BOUNDARY STOOD HERE and refused to compile any region operation. Both
                // halves of its deletion condition are now met — B4 persists the v6 region graph
                // with resume reconciliation, and lane B5's
                // `apply-management.ts#writeCanonicalAsyncRegions` renders the complete canonical
                // callback part on every transform — so the refusal is replaced by real drafting.
                //
                // `regionRevisionDraftsFor` THROWS on an unmintable target rather than skipping,
                // and `compileQueue` is a total compiler that converts a throw into
                // `{valid:false}`. That is deliberate and is the same guarantee the refusal gave:
                // a region operation contributing no draft while `finalSignedDelta` still counts
                // its `plannedDelta` is the phantom-saving defect by a quieter route.
                //
                // ────────── HISTORICAL, retained because the reasoning still governs ──────────
                // The account below is why the boundary existed. It is kept verbatim rather than
                // deleted: it is the clearest statement of what goes wrong if a region operation
                // is ever allowed to commit without a writer behind it, and a future lane that
                // adds a THIRD occurrence class will face the identical trap. Read its
                // present-tense claims as describing the pre-B5 build.
                //
                // ⚠ ITS PRECONDITION MOVED IN B3, SO READ THIS BEFORE DELETING IT. B2 wrote
                // "delete this arm in lane B3, which adds `regionRevisionDrafts`…". B3 added them:
                // the draft type, `regionRevisionDraftsFor`, bind ordering, the fingerprint
                // projection, install, and the state stores are all landed and tested. Deleting
                // the arm on the strength of that sentence is now the WRONG edit, and leaving the
                // sentence would have been a docblock instructing toward a model its own lane
                // falsified — the SF-2 defect class this wave already paid for once.
                //
                // WHAT ACTUALLY REMAINS. `applyManagement` mutates ONLY `part.type === "tool"`
                // parts: all five mutators guard on it and the only writes are `part.state.output`
                // (`apply-management.ts:352-362`, `:375-393`). A region lives in the TEXT part of a
                // synthetic user message, so no committed region revision can change one byte of
                // the outgoing request until lane B5's canonical writer lands. Executing before
                // then would credit `plannedDelta` into `finalSignedDelta` → `baselineDelta` → the
                // sticky baseline over an unchanged request: the same phantom saving the paragraph
                // below describes, merely produced by a different mechanism and no longer caught
                // by any type. CP-040 §11's own closing gate agrees — "Tier B may not reach a
                // mutating tool until B1's sibling authority, B3's shared boundary, and B4's
                // strict durable graph are in place."
                //
                // SO THE DELETION CONDITION IS: B4 persists the region graph AND B5 writes the
                // canonical part. Both, not either — B5 alone renders correctly but resurrects the
                // body on restart, because §3.5.2's stores are process-local until B4.
                //
                // WHY AN ERROR AND NOT SILENCE — B2's original finding, unchanged, and still the
                // reason this refuses loudly rather than skipping. Without this arm a region op
                // falls into the `else` below and loops over `targetsOf(op)`, which is `[]` for a
                // region by design — so it would produce no draft at all: bind writes no record,
                // replay never applies the revision, and the agent is told the operation was queued.
                // That is the exact defect the block-prune arm below was written to repair,
                // reproduced in a new domain, and NO TYPE CHECKS IT: `targetsOf` legitimately
                // returns `string[]`, so an empty one is indistinguishable from a real one.
                //
                // The queue is retained EXECUTION-DISABLED, which is `compileQueue`'s own
                // designed state for "a complete payload cannot be built" (§6.1 total compiler)
                // — the same mechanism `missing-authored-key` uses. The agent keeps its staged
                // decisions and can `icm-cmd queue-clear` them; nothing is applied and nothing
                // is lost. An intermediate that refuses loudly is the honest shape for a lane
                // boundary; one that drops the work quietly is not.
                regionRevisionDrafts.push(...regionRevisionDraftsFor(op, authoredKey))
            } else if (op.tool === "compress") {
                const draft = compressDraftFor(op, authoredKey, parentOf)
                // §9.3 Lane 3 item 1 — inert candidate topology captured from the real staged
                // operation. Attached to the draft for tests only; see the field's own comment in
                // `./types` for the verified non-ingestion proof (`compressDraftFor` above and
                // every bind.ts consumer read only the OTHER fields on this draft).
                //
                // WRAPPED IN ITS OWN try/catch, deliberately separate from `compileQueue`'s
                // outer one: a staged op built before this Addendum landed (or any other
                // construction that omits the now-required `outputAuthorityEvidence`, whether
                // by an intentionally loose test cast or an unforeseen caller) would otherwise
                // THROW inside the derivation, and the outer catch would convert that into a
                // `compile-threw` PlanError for the WHOLE compile — silently failing every
                // OTHER counted operation's real compilation over a field this lane promises
                // is inert. A local boundary keeps the failure contained to this one draft's
                // candidate, exactly as the field's non-gating contract requires.
                rawIndexForCandidates ??= buildRawMessageIndex(rawMessages)
                try {
                    draft.outputAuthorityCandidate = deriveOutputAuthorityCandidate(rawIndexForCandidates, op)
                } catch (candidateError: any) {
                    draft.outputAuthorityCandidate = {
                        valid: false,
                        error: {
                            seq: op.seq,
                            code: "candidate-derivation-threw",
                            message: `Inert candidate derivation failed: ${candidateError?.message ?? String(candidateError)}`,
                        },
                    }
                }
                compressBlockDrafts.push(draft)
            } else if (isBlockPrune(op)) {
                // CP-033 §4.5 — a block prune drafts a REMOVAL, never an output revision.
                //
                // This branch is the reason the staged shape discriminates by payload presence.
                // Without it a block prune fell into the `else` below, whose loop runs over
                // `targetsOf(op)` — empty for a block, since a block carries no callID — so the
                // operation produced NO draft at all: bind wrote no record, replay never
                // retired the block, and the agent was told the prune was queued. A green suite
                // and a silently dropped destructive operation. `targetsOf` returning `[]` is
                // correct; falling through on it was not.
                blockRemovalDrafts.push({
                    authoredKey,
                    blockIds: op.blocks.map((block) => block.blockId),
                })
            } else {
                // §6.1 (corrected at f542a92): every output draft is TARGET-BEARING and
                // carries its authored key. Both are load-bearing and neither is recoverable
                // from position — bind sorts drafts by authored key, §2.3's journal is keyed
                // by callID, and one key can yield several target revisions.
                // Gate C re-audit 4 (C4-B2) — SURVIVING targets, not every target. A prune whose
                // call IDs straddle a compress boundary must still install the outside target's
                // stub; the covered ones need no revision because their parent message leaves the
                // request whole. Drafting all of them was harmless, but drafting NONE of them —
                // which is what the old first-target `continue` did when the first target was
                // inside — dropped an authored refinement while still reporting the prune applied.
                for (const callID of contribution.survivingCallIds) {
                    outputRevisionDrafts.push({
                        callID,
                        authoredKey,
                        representation: representationFor(op),
                        source: op.tool,
                    })
                }
            }

            // CP-033 §4.5 — a block prune's targets are blocks, which `targetsOf` (the callID
            // domain) correctly reports as none. Counting them here rather than falling back to
            // the `|| 1` default keeps a `prune b1 b2` from previewing as "1 targets" — and the
            // fallback's own singular/plural disagreement is why it must not be reached.
            // CP-040 §3.5.2 — a region's targets are regions, which `targetsOf` (the callID
            // domain) correctly reports as none. Counted here for the same reason blocks are:
            // falling back to `|| 1` would preview a three-region prune as "1 target".
            //
            // CORRECTED 2026-08-27 (wave-end audit F-2). This carried two present-tense claims
            // that were both false: that "the region arm above returns before reaching this
            // line", and that B3 would delete that arm. The arm at the head of this chain is an
            // `if` in an `if / else if / else`, so it does NOT return and this line is reached on
            // every branch; and it was **B5c** that opened the arm, replacing refusal with
            // `regionRevisionDraftsFor`, not B3 that deleted it. The region ternary below is
            // live and correct. Left uncorrected the claim was worse than ordinary staleness:
            // it sits directly beneath a block explicitly fenced HISTORICAL, so a reader who
            // correctly discounts the fenced text would have trusted this unfenced line.
            const targetCount = isBlockPrune(op)
                ? op.blocks.length
                : isRegionPrune(op) || isRegionExtractDistill(op)
                  ? regionTargetsOf(op).length
                  : targets.length
            displaySummaries.push(
                `#${op.seq} ${op.tool} → ${disposition} (${targetCount || 1} target${
                    targetCount === 1 ? "" : "s"
                }, ${op.plannedDelta >= 0 ? "-" : "+"}${Math.abs(op.plannedDelta)} tokens)`,
            )
        }

        if (errors.length > 0) {
            // The remainder is retained EXECUTION-DISABLED rather than pretending a complete
            // payload exists (§6.1 "total compiler").
            return { valid: false, errors, displaySummaries }
        }

        const plan: UnboundComposedQueuePlan = {
            intents,
            ordinaryEffects: {
                counterId: currency.ordinaryCounterId,
                counterEpoch: currency.ordinaryCounterEpoch,
                reading: currency.reading,
                finalSignedDelta,
                baselineDelta: finalSignedDelta,
                nonnegativeManagedCredit,
                perIntent: ordinaryPerIntent,
            },
            overflowEffects: {
                counterId: currency.overflowCounterId,
                provider: currency.provider,
                model: currency.model,
                tokenizer: currency.tokenizer,
                // NON-commit base — an unbound plan never carries a CommitBoundary (§6.1).
                projectionBase: { kind: "provider-reading", reading: currency.reading },
                preReadingDelta: 0,
                postReadingDelta: finalSignedDelta,
                conservativeGrowthCharge: 0,
                provenRemovalCredit: nonnegativeManagedCredit,
                perIntent: overflowPerIntent,
            },
            displaySummaries,
            commitDraft: {
                outputRevisionDrafts,
                compressBlockDrafts,
                blockRemovalDrafts,
                // CP-040 §3.5.2 — LIVE as of lane B5c. The region arm above now drafts through
                // `regionRevisionDraftsFor`, so this carries real revisions into bind, the
                // fingerprint, and install. The field was landed empty by B3 precisely so those
                // three could be built and tested against the real plan shape rather than being
                // retrofitted onto one here.
                regionRevisionDrafts,
            },
        }

        return { valid: true, empty: false, plan }
    } catch (error: any) {
        return {
            valid: false,
            errors: [
                {
                    code: "compile-threw",
                    message: `Queue compilation failed: ${error?.message ?? String(error)}`,
                },
            ],
            displaySummaries,
        }
    }
}

function targetsOf(op: StagedOperation): string[] {
    // CP-033 §4.5 — the CALLID domain, and a block has none. `[]` is the right answer at all
    // three consumers: no output revision is drafted for a block (it has no `ToolRevision` to
    // draft), it can be subsumed by no compress (subsumption is keyed on `manageableToolIds`),
    // and the plan preview counts blocks separately. A `bN` returned here would be a callID-
    // shaped lie that `intentDispositions` would then look up in a map of call IDs.
    // CP-040 §3.5.2 — same answer, same reason, sibling domain. A region has no call ID, and
    // each of those three consumers is correct on `[]`: no OUTPUT revision is drafted for a
    // region (it drafts a REGION revision, at its own site), `intentDispositions` keys
    // subsumption on `manageableToolIds` which cannot contain one, and the preview counts
    // regions separately. Returning the compound ref here would be the callID-shaped lie this
    // comment's block-domain half already refuses.
    if (isBlockPrune(op) || isRegionPrune(op) || isRegionExtractDistill(op)) return []
    if (op.tool === "prune") return op.callIDs
    if (op.tool === "extract-distill") return [op.callID]
    return op.manageableToolIds
}

/**
 * CP-040 §3.5.2 — the region drafts one staged operation contributes, in its own target order.
 *
 * EXPORTED AND SEPARATE FROM `compileQueue` ON PURPOSE. `compileQueue` calls this producer for every
 * counted region body operation. Keeping the draft construction in one named pure function makes
 * the production compiler and the independent bind/fingerprint/install tests consume the same
 * shape, rather than letting either side hand-build a literal that can drift from the other.
 *
 * THROWS rather than skipping on an unmintable target, and that is the B2 lesson applied one lane
 * on: a region operation that silently contributes no draft is exactly the phantom-saving defect
 * — `finalSignedDelta` still counts its `plannedDelta`, so the agent is credited a saving no
 * record can deliver. `compileQueue` is a total compiler and converts a throw into
 * `{valid:false}`, so failing loudly here retains the queue execution-disabled rather than
 * applying a plan with a hole in it.
 */
export function regionRevisionDraftsFor(
    op: StagedOperation,
    authoredKey: AuthoredMutationKey,
): BoundaryFreeRegionRevisionDraft[] {
    const representation: AsyncRegionRevision["representation"] = isRegionExtractDistill(op)
        ? { kind: "extract-distill", text: op.replacementText }
        : { kind: "prune" }

    return regionTargetsOf(op).map((staged) => {
        const target = asyncRegionTargetFor(staged)
        if (target === null) {
            throw new UnmintableRegionTargetError(
                `Staged ${op.tool} (seq ${op.seq}) names region "${staged.region}", which is not ` +
                    `an exposed async-callback region tag; no durable target can be minted for it.`,
            )
        }
        return {
            target,
            stagedRegionKey: staged.regionKey,
            authoredKey,
            representation,
            source: op.tool === "prune" ? ("prune" as const) : ("extract-distill" as const),
        }
    })
}

/** A staged region target names a tag outside the exposed set, so no durable key exists for it. */
export class UnmintableRegionTargetError extends Error {
    constructor(message: string) {
        super(message)
        this.name = "UnmintableRegionTargetError"
    }
}

/** Total of one carried per-target token field across an operation's region targets. */
function sumRegionTokens(
    op: StagedOperation | StagedOperationDraft,
    field: "beforeTokens" | "afterTokens",
): number {
    let total = 0
    for (const target of regionTargetsOf(op)) total += target[field]
    return total
}

/**
 * §6.2's disposition rule for a whole batch — the ONE definition (F-25).
 *
 * A target swallowed by a compress in the SAME queue is `preserved` when that compress
 * explicitly preserves it (the parent survives, so the stub is visible in it) and `subsumed`
 * otherwise. **Subsumed carries ZERO credit**: the output leaves with its parent, so counting
 * it as well would count the same tokens twice.
 *
 * Extracted because it had exactly one home — `compileQueue` — and the DEGRADE path has no
 * compiled plan to read it from. That path therefore reported `candidate.totalDelta`, which
 * sums every op unconditionally, while the bound path reported `finalSignedDelta`, which
 * excludes subsumed intents. A degraded execute containing a prune swallowed by a compress
 * over-reported its savings in the surface the agent reads. Two definitions of one rule would
 * be the same defect one refactor later, so both callers now read this.
 */
export function intentDispositions(
    ops: readonly StagedOperation[],
    messages: readonly WithParts[] = [],
): Map<number, IntentDisposition["disposition"]> {
    const preservedByCompress = new Set<string>()
    for (const op of ops) {
        if (op.tool !== "compress") continue
        for (const callID of op.preserveCallIds) preservedByCompress.add(callID)
    }
    // The SAME coverage test the arithmetic producer uses, so a target cannot be counted by one
    // and reported by the other with different verdicts.
    const covered = coveredSynchronousTargets(ops, messages)

    const dispositions = new Map<number, IntentDisposition["disposition"]>()
    for (const op of ops) {
        // Gate C re-audit 4 (C4-B2) — EVERY target, not `targets[0]`. A prune whose call IDs
        // straddle a compress boundary is not "the fate of its first argument": it is subsumed
        // only when nothing of it survives, and its surviving targets keep both their delta and
        // their representation. `countedContributions` carries the arithmetic; this carries the
        // agent-facing verdict, and the two read one coverage test so they agree by construction.
        const targets = op.tool === "compress" ? [] : targetsOf(op)
        if (targets.length === 0) {
            dispositions.set(op.seq, "visible")
            continue
        }
        const preserved = targets.filter((target) => preservedByCompress.has(target))
        if (preserved.length === targets.length) {
            dispositions.set(op.seq, "preserved")
            continue
        }
        const swallowed = targets.filter(covered)
        dispositions.set(op.seq, swallowed.length === targets.length ? "subsumed" : "visible")
    }
    return dispositions
}

/**
 * CP-040 §3.5.2 — the region arms come FIRST in both functions, and the order is load-bearing.
 *
 * `op.tool === "extract-distill"` no longer selects one shape: it now covers the call-ID variant
 * and the region variant, and only the former carries `originalTokens`/`replacementTokens`. The
 * region arm must therefore be subtracted before that test, not after it.
 *
 * The VALUES differ too, which is why a region cannot simply borrow the prune fallthrough below.
 * `Math.max(0, plannedDelta)` / `0` encodes "the whole body went away" — true for a tool-output
 * prune, false for an envelope-preserving region prune whose `<task …>` line, both body tags,
 * `</task>` and stub all survive (§4.5). Summing the carried per-target pair reports the complete
 * canonical part's real before and after, so the execute result's `~X → ~Y` line stays truthful
 * instead of claiming a region prune reduced the part to nothing.
 */
function beforeTokensOf(op: StagedOperation): number {
    if (isRegionPrune(op) || isRegionExtractDistill(op)) return sumRegionTokens(op, "beforeTokens")
    if (op.tool === "extract-distill") return op.originalTokens
    if (op.tool === "compress") return op.liveRemoved ?? 0
    return Math.max(0, op.plannedDelta)
}

function afterTokensOf(op: StagedOperation): number {
    if (isRegionPrune(op) || isRegionExtractDistill(op)) return sumRegionTokens(op, "afterTokens")
    if (op.tool === "extract-distill") return op.replacementTokens
    if (op.tool === "compress") return op.newSummaryTokens
    return 0
}

// CP-ctx-058 L6b — `legacyBeforeAfterOf` IS GONE. It mirrored `beforeTokensOf`/`afterTokensOf`
// for the twin, falling back to the ordinary term wherever a `legacyTokens` witness was absent,
// and its sole consumer was `legacyPerIntent` in `compileQueue`. That arm retired with
// `LegacyPathEffects`, leaving this function with no caller; `beforeTokensOf`/`afterTokensOf`
// above are the surviving per-intent rendering, in the one selected currency.

function representationFor(op: StagedOperation): ToolRepresentation {
    return op.tool === "extract-distill"
        ? { kind: "extract-distill", text: op.replacementText }
        : { kind: "prune" }
}

/**
 * Boundary-free compress draft. Deliberately carries NO block ID: CJ-2 allocates every real
 * ID inside the mutation lane at bind, from the persisted high-water, in authored order.
 */
function compressDraftFor(
    op: StagedCompressOperation,
    authoredKey: AuthoredMutationKey,
    parentOf: (callID: string) => string | undefined,
): BoundaryFreeCompressDraft {
    // CURRENCY (CP-ctx-054 v7 cutover, integrated 2026-09-06): bind no longer takes the exact
    // record's `retainedMessageIds` / `preserveEvidence` / `selectedSourceMessageIds` from this
    // draft. It re-derives the exact topology at bind time (`deriveOutputAuthorityCandidate`,
    // `bind.ts` CI-1 block) and reads only `omittedMessageIds`, `consumedBlockIds`,
    // `anchorMessageId`, and `authoredKey` from here. The composition below is therefore kept
    // for the draft's own consistency and its `omittedMessageIds`, not as the CJ-4.3 gate the
    // paragraph below describes; `tests/compress-preserve-commit.test.ts` drives the real path.
    //
    // A preserved output keeps its PARENT from being removed, so that parent is RETAINED rather
    // than removable — without implying that every sibling output survives. Eligible sibling
    // bodies may still receive CI-1 effects. The parent enters the selected domain HERE, from the
    // preserve, not from the staged removal set. `op.manageableMessageIds` is the REMOVAL set:
    // `compress.ts` excludes a parent holding a preserved (or protected) part, so a preserved
    // output's parent is, by construction, never in that array. The former
    // `selected.includes(parent)` filter could therefore admit nothing, `retained` was always
    // empty, and CJ-4.3 — every preserve evidence must name a retained parent — rejected EVERY
    // commit carrying a compound-ref preserve (`preserve evidence names <parent>, which is not
    // retained`; 14 production failures across 6 sessions, 2026-08-31..09-06, two of them
    // overflow auto-applies). The fixture that kept this green placed the parent inside
    // `manageableMessageIds`, a shape the tool never produces;
    // `tests/compress-preserve-commit.test.ts` now drives the real tool.
    //
    // CJ-4.1's partition — selected = removable ⊎ retained — is satisfied by composing the
    // domain from both halves. The `!retainedSet.has` filter on removable is defensive only:
    // the two are disjoint on the production shape, and a caller that did stage a preserved
    // parent for removal must still see it retained, never removed.
    //
    // An unresolvable preserve target (`parentOf` → undefined; §2.13 AM-1) contributes no
    // parent and leaves evidence CJ-4.3 will reject. Deliberate: a preserve the raw can no
    // longer honor fails closed at commit rather than silently dropping the agent's instruction.
    const retained: string[] = []
    const preserveEvidence: BoundaryFreeCompressDraft["preserveEvidence"] = []
    for (const callId of op.preserveCallIds) {
        const parent = parentOf(callId)
        preserveEvidence.push({
            callId,
            parentMessageId: parent ?? "",
            reason: "authored-preserve" as const,
        })
        if (parent !== undefined && !retained.includes(parent)) retained.push(parent)
    }
    const retainedSet = new Set(retained)
    const removable = [...new Set(op.manageableMessageIds)].filter((id) => !retainedSet.has(id))
    const selected = [...removable, ...retained]

    return {
        authoredKey,
        anchorMessageId: op.anchorMessageId,
        expandedSummaryBody: op.expandedSummary,
        consumedBlockIds: [...op.consumedBlockIds],
        selectedSourceMessageIds: selected,
        removableMessageIds: removable,
        // Direct removals only. Omissions INHERITED from consumed blocks are unioned in at
        // bind, where the journal those blocks live in is in scope (CJ-4.2).
        omittedMessageIds: removable,
        retainedMessageIds: retained,
        preserveEvidence,
    }
}

export function stagedTotals(state: SessionState): { opCount: number; plannedTotal: number } {
    return {
        opCount: state.stagedOps.length,
        plannedTotal: state.stagedOps.reduce((sum, op) => sum + op.plannedDelta, 0),
    }
}

function normalizeDraft(draft: StagedOperationDraft): StagedOperationDraft {
    // CP-033 §4.5 — same rule, block domain: deduplicate by ID and refuse an empty operation.
    // Deduplicating on `blockId` rather than on the whole entry is deliberate — two entries for
    // one block cannot legitimately differ, since a block's anchor is fixed at creation, so
    // structural dedup would silently keep a contradictory pair and emit two consumed edges for
    // one block, which CJ-4.4 rejects as a graph defect far from here.
    if (isBlockPrune(draft)) {
        const seen = new Set<number>()
        const blocks = []
        for (const block of draft.blocks) {
            if (seen.has(block.blockId)) continue
            seen.add(block.blockId)
            blocks.push(block)
        }
        if (blocks.length === 0) {
            throw new Error("Cannot stage a prune operation with no blocks")
        }
        return { ...draft, blocks }
    }
    // CP-040 §3.5.2 — same rule, sibling domain: deduplicate by DURABLE KEY and refuse an empty
    // operation. Keyed on `regionKey` and never on `ref`, for the reason `StagedRegionTarget`
    // records: the ref is a session-local rendered label, so two refs that resolved to one
    // region would survive a ref-keyed dedup and stage the same mutation twice.
    //
    // Deduplicating on the key rather than structurally also matters here for the block's exact
    // reason. Two entries for one region CAN legitimately differ — the second call's
    // before/after pair is measured against the first's result — so structural dedup would keep
    // both and double-count the operation's own delta. Keeping the FIRST is correct within one
    // call: a repeat inside a single `prune` is a duplicate ref, not a revision, and revision is
    // supersession's job across calls.
    if (isRegionPrune(draft)) {
        const seen = new Set<string>()
        const regions: StagedRegionTarget[] = []
        for (const target of draft.regions) {
            if (seen.has(target.regionKey)) continue
            seen.add(target.regionKey)
            regions.push(target)
        }
        if (regions.length === 0) {
            throw new Error("Cannot stage a prune operation with no regions")
        }
        return { ...draft, regions }
    }
    if (draft.tool !== "prune") {
        return draft
    }
    const callIDs = [...new Set(draft.callIDs)]
    if (callIDs.length === 0) {
        throw new Error("Cannot stage a prune operation with no call IDs")
    }
    return { ...draft, callIDs }
}

function nextSeq(state: SessionState): number {
    return state.stagedOps.reduce((max, op) => Math.max(max, op.seq), 0) + 1
}

function primaryTargetsFor(op: StagedOperation | StagedOperationDraft): string[] {
    // CP-033 §4.5 — `stagedPrimaryTargets` is a set of CALL IDs, read by
    // `formatCompressCompositionNotes` against call IDs, so a block contributes none. Last-
    // write-wins supersession is therefore unavailable to blocks BY DESIGN, and the gap is
    // closed at the other end: re-targeting a block already named by a staged operation is
    // REJECTED at stage time (§4.2's rejection list) rather than silently superseding. That is
    // the safer half of the trade — supersession on a destructive block operation would let a
    // second call quietly redefine what the first one removes.
    // CP-040 §3.5.2 — a region contributes no CALL ID, so it contributes nothing to this set.
    // Unlike the block domain, supersession is NOT unavailable to regions: it runs on the
    // region's own durable key through `removeSupersededRegion` below, because a body operation
    // on a region is the same revisable decision a body operation on a tool output is. What
    // separates them is the KEY, not the capability — mixing an `AsyncRegionKey` into this
    // call-ID `Set<string>` is the collision shape the wave-end audit found in `regionGrantKey`,
    // and `stagedPrimaryTargets` is read by `formatCompressCompositionNotes` and the list's
    // render filter as call IDs throughout.
    if (isBlockPrune(op) || isRegionPrune(op) || isRegionExtractDistill(op)) {
        return []
    }
    if (op.tool === "prune") {
        return op.callIDs
    }
    if (op.tool === "extract-distill") {
        return [op.callID]
    }
    return []
}

/**
 * CP-040 §3.5.2 — last-write-wins over the SIBLING key domain.
 *
 * The structural mirror of `removeSupersededTarget`, deliberately not an overload of it: that
 * function's parameter is a call ID and every comparison in it is a call-ID comparison. One
 * function taking "a string that is either a callID or a region key" is precisely the ambiguity
 * the sibling domain exists to prevent, and nothing downstream could detect a mismatch.
 *
 * Partial supersession recomputes `plannedDelta` from the SURVIVING targets rather than copying
 * the old aggregate. Phase C now gives call-ID prunes the equivalent per-target paired values and
 * recomputes that sibling domain too; legacy hand-built fixtures without those values retain their
 * historical scalar disposition.
 */
function removeSupersededRegion(state: SessionState, regionKey: string): SupersededTarget[] {
    const superseded: SupersededTarget[] = []
    const remaining: StagedOperation[] = []

    for (const op of state.stagedOps) {
        if (isRegionPrune(op) && op.regions.some((target) => target.regionKey === regionKey)) {
            const nextRegions = op.regions.filter((target) => target.regionKey !== regionKey)
            const removedOperation = nextRegions.length === 0
            const ref = op.regions.find((target) => target.regionKey === regionKey)?.ref ?? regionKey
            superseded.push({ callID: ref, tool: op.tool, seq: op.seq, removedOperation })
            if (!removedOperation) {
                remaining.push({
                    ...op,
                    regions: nextRegions,
                    plannedDelta: nextRegions.reduce(
                        (sum, target) => sum + (target.beforeTokens - target.afterTokens),
                        0,
                    ),
                })
            }
            continue
        }

        if (isRegionExtractDistill(op) && op.region.regionKey === regionKey) {
            superseded.push({
                callID: op.region.ref,
                tool: op.tool,
                seq: op.seq,
                removedOperation: true,
            })
            continue
        }

        remaining.push(op)
    }

    state.stagedOps = remaining
    return superseded
}

/**
 * Which primary tool has already queued THIS CALL ID, or `null`.
 *
 * CO-HOMED WITH ITS REGION SIBLING BELOW, which is where it was always described as living: that
 * helper's docblock calls itself "the sibling of the callID form" while the callID form sat
 * private in `tools/queue-result.ts`, reachable by nothing else. CP-ctx-047 §4.3 needs it for a
 * row's `queued: <op>` field, and the fix is to move the existing one rather than write a second
 * — two implementations of "which tool queued this" would be free to disagree about exactly the
 * subtractions below, which is the disagreement that matters.
 *
 * BOTH PAYLOAD-BEARING VARIANTS ARE SUBTRACTED FIRST, and that is the whole content of the
 * function. A block prune and a region prune both carry a `tool` of `"prune"`, and a region
 * extract-distill carries `"extract-distill"`, but none of them queues a CALL ID — so reading
 * `op.callIDs` / `op.callID` without subtracting them would attribute another domain's operation
 * to this one. The region's own answer is `stagedRegionToolFor`, keyed over its own domain.
 */
export function stagedPrimaryToolFor(
    state: SessionState,
    callID: string,
): "prune" | "extract-distill" | null {
    for (const op of state.stagedOps) {
        if (
            !isBlockPrune(op) &&
            !isRegionPrune(op) &&
            op.tool === "prune" &&
            op.callIDs.includes(callID)
        ) {
            return "prune"
        }
        if (!isRegionExtractDistill(op) && op.tool === "extract-distill" && op.callID === callID) {
            return "extract-distill"
        }
    }
    return null
}

/** Which primary tool has already queued THIS region, or `null`. The sibling of the callID form. */
export function stagedRegionToolFor(
    state: SessionState,
    regionKey: string,
): "prune" | "extract-distill" | null {
    for (const op of state.stagedOps) {
        if (isRegionPrune(op) && op.regions.some((target) => target.regionKey === regionKey)) {
            return "prune"
        }
        if (isRegionExtractDistill(op) && op.region.regionKey === regionKey) {
            return "extract-distill"
        }
    }
    return null
}

function removeSupersededTarget(state: SessionState, callID: string): SupersededTarget[] {
    const superseded: SupersededTarget[] = []
    const remaining: StagedOperation[] = []

    for (const op of state.stagedOps) {
        // CP-033 §4.5 / CP-040 §3.5.2 — subtract BOTH payload-bearing prune variants before
        // reading `op.callIDs`, and the region variant before reading `op.callID` below.
        // Supersession here is keyed on a call ID; neither a block nor a region holds one, so
        // both fall through to `remaining` and are superseded by their own key domains
        // (`primaryTargetsFor`, `removeSupersededRegion`).
        if (
            !isBlockPrune(op) &&
            !isRegionPrune(op) &&
            op.tool === "prune" &&
            op.callIDs.includes(callID)
        ) {
            const nextCallIDs = op.callIDs.filter((id) => id !== callID)
            const removedOperation = nextCallIDs.length === 0
            superseded.push({ callID, tool: op.tool, seq: op.seq, removedOperation })
            if (!removedOperation) {
                const targetDeltas = op.targetDeltas
                    ? Object.freeze(
                          Object.fromEntries(
                              nextCallIDs.map((id) => [id, op.targetDeltas![id]]),
                          ),
                      )
                    : undefined
                const next = { ...op, callIDs: nextCallIDs, targetDeltas }
                remaining.push({
                    ...next,
                    plannedDelta: stagedDeltasOf(next),
                })
            }
            continue
        }

        if (!isRegionExtractDistill(op) && op.tool === "extract-distill" && op.callID === callID) {
            superseded.push({ callID, tool: op.tool, seq: op.seq, removedOperation: true })
            continue
        }

        remaining.push(op)
    }

    state.stagedOps = remaining
    return superseded
}

export function rebuildStagedPrimaryTargets(state: SessionState): void {
    state.stagedPrimaryTargets.clear()
    for (const op of state.stagedOps) {
        for (const callID of primaryTargetsFor(op)) {
            state.stagedPrimaryTargets.add(callID)
        }
    }
}

function isPreAnchorOperation(
    op: StagedOperation,
    messages: WithParts[],
    anchorIndex: number,
): boolean {
    if (anchorIndex < 0) {
        return false
    }
    const positions = targetPositions(op, messages)
    if (positions.length === 0) {
        return false
    }
    return positions.every((position) => {
        if (position.index > anchorIndex) return false
        if (position.index < anchorIndex) return true
        // CP-ctx-058 L9-R1 — ON the anchor message, and that message alone straddles the reading.
        //
        // The reading this partition is denominated against is the anchor message's FINAL step's
        // usage, so "index <= anchorIndex" is too coarse for a target that sits there: a tool part
        // carried in one of that message's earlier steps IS inside the base, while one at its final
        // step was produced after the reading and is not. Subtracting the latter from the base
        // removes a saving the base never held — measured 429 (P) and 112 (P = E) of pure
        // under-projection, plan §7.67 R1. A target positioned by a whole MESSAGE rather than by one
        // of its tool parts keeps the coarse answer: a compress range, a block anchor or a region's
        // callback parent removes both halves at once, and this boolean cannot express that split.
        if (position.part === undefined) return true
        // `null` is the rule DECLINING — the anchor message carries no step boundary, so which side
        // its parts sit on is not adjudicable. This partition's pre-existing answer was "pre-anchor"
        // for every target on the anchor message, and that is what an undecidable message keeps.
        const side = anchorPartSide(messages[anchorIndex]!, position.part)
        return side === null || side === "pre"
    })
}

/**
 * Where one target sits — and, when the operation is positioned BY a tool part, which part it is.
 *
 * `part` is carried rather than re-derived because the only consumer that needs it
 * (`isPreAnchorOperation`'s anchor-message arm) would otherwise have to restate this function's
 * branch structure to learn which call IDs position which kind — a second description of the same
 * rule, which is the drift class this CP has closed at four addresses. One producer answers both
 * "where" and "which part", so the two can never disagree.
 */
interface TargetPosition {
    readonly index: number
    readonly part?: unknown
}

function targetPositions(op: StagedOperation, messages: WithParts[]): TargetPosition[] {
    // CP-033 §4.5 — a block is positioned by its ANCHOR, which is why the staged operation
    // carries one per block. With bare IDs this would find nothing and `isPreAnchorOperation`
    // would report post-anchor for every block prune: conservative, but systematically wrong,
    // since a block stands where old history was and is nearly always pre-anchor.
    if (isBlockPrune(op)) {
        return wholeMessagePositions(
            op.blocks.map((block) => block.anchorMessageId),
            messages,
        )
    }
    // CP-040 §3.5.2 — a region is positioned by its CALLBACK MESSAGE, carried on the target.
    // The call-ID lookups below would find nothing for it (`toolPartPositions` scans for
    // `part.type === "tool"` and a callback part is text), leaving `isPreAnchorOperation` to
    // report post-anchor unconditionally. That happens to be right most of the time — a callback
    // is usually recent — which is exactly what makes it dangerous: it would be right by
    // coincidence and wrong without warning for a callback that has aged behind the anchor.
    // `isAtOrBeforeReading` reads the same field, so both currencies place a region identically.
    if (isRegionPrune(op) || isRegionExtractDistill(op)) {
        return wholeMessagePositions(
            regionTargetsOf(op).map((target) => target.parentMessageId),
            messages,
        )
    }
    if (op.tool === "prune") {
        return toolPartPositions(op.callIDs, messages)
    }
    if (op.tool === "extract-distill") {
        return toolPartPositions([op.callID], messages)
    }

    const messageIds = op.manageableMessageIds.length > 0
        ? op.manageableMessageIds
        : [op.anchorMessageId]
    const positions = wholeMessagePositions(messageIds, messages)
    if (positions.length > 0) {
        return positions
    }
    return toolPartPositions(op.manageableToolIds, messages)
}

/**
 * One position PER MATCHING PART, not per message. A message holding two of the operation's targets
 * yields two positions, which changes nothing for the `every` above (all-or-nothing over the same
 * set) and is what lets the anchor-message arm ask about the specific part rather than the message.
 */
function toolPartPositions(callIDs: string[], messages: WithParts[]): TargetPosition[] {
    const targets = new Set(callIDs)
    const positions: TargetPosition[] = []
    for (let index = 0; index < messages.length; index++) {
        for (const part of messages[index]?.parts ?? []) {
            const p = part as any
            if (p.type === "tool" && targets.has(p.callID)) {
                positions.push({ index, part })
            }
        }
    }
    return positions
}

/** Positioned by the whole message: no part, so the anchor-message arm keeps the coarse answer. */
function wholeMessagePositions(messageIds: string[], messages: WithParts[]): TargetPosition[] {
    const targets = new Set(messageIds)
    const positions: TargetPosition[] = []
    for (let index = 0; index < messages.length; index++) {
        if (targets.has(messages[index]?.info.id)) {
            positions.push({ index })
        }
    }
    return positions
}
