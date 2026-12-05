import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { planWithholdingRecovery, withholdingLocatorDigest, type WithholdingPublicationFence } from "./withholding"
import type { PluginConfig } from "../../config"
import type { Logger } from "../../logger"
import type { SessionState, StagedOperation, WithParts } from "../../state/types"
import type { OverflowTokenCounter } from "../../token-utils"
import { testFreezeActive } from "../../state/test-freeze"
import { activeOrdinaryCounter, memoBodyCount } from "../../state/ordinary-accounting"
import { hasStaleOrdinaryEpochOperation } from "../../state/ordinary-counter-epoch"
import { resolveRequestTailBoundary, bindPreparedQueue } from "../../state/bind"
import { prepareStagedQueue, prepareDegradedCommitCandidate, valueQueueApplication, rebuildStagedPrimaryTargets, settleFailedManagementAttempt } from "../../state/staged-queue"
import { cloneStateForValuation } from "../../tools/projection-queue-valuation"
import { projectPostInstallState } from "../../tools/execute"
import { measureMessageTokensFor } from "../../tools/compress"
import { createCertifiedSiblingValuer } from "../../messages/certified-closure-valuation"
import { capturePreApplyEvidence, qualifiesForCapacityEvidence, qualifiesForResetCompletion, postApplyThresholdPct, type PreApplyEvidenceCapture } from "../../state/reset-eligibility"
import { completeAppliedReset } from "../../state/phase-lifecycle"
import { markPersistPending } from "../../state/persistence"
import { collectCandidates, selectCandidates, buildOverflowReplacementNotice, resolveQueueCurrencyIdentity, enterOverflowPhase, type OverflowCandidate } from "../../messages/overflow-protection"
import { classifyAsyncCallbacks } from "../../messages/async-task-return"
import { resolveManagementActiveOutputs } from "../../messages/target-classification"
import { stableCanonicalJson } from "../../state/fingerprints"
import { restComposedPlan, storeComposedPlan } from "../../state/composed-plan"
import type { IcmV2Accounting } from "./accounting"
import type { AccountingInstallation, AccountingRequestData, ApplicationCountingObservation } from "./accounting-contract"
import { FloorValuationDeferred } from "./accounting-contract"
import type { CountingView } from "./canonical-counting"
import type { OwnerHooks, ContextDomain, Reading, View } from "./owner-contract"
import { ICM_HOOK_BUDGETS } from "./owner-contract"
import { readPolicyView, type PolicyBasis, type RecordsSession } from "./policy-view"
import { lateReadPoint, missedError } from "./row-index"
import { applicationOwnership, planApplicationAppliedCalls, type AppliedCallPlan } from "./applied-calls"
import { compileRecordChange, type FinishedGraph } from "./records/compile"
import type { CoreRecord } from "./records/types"
import { ICM_RECORD_META_VERSION } from "./records/meta"
import { creditAfterReading, decodeAccountingDelta, readingCount, sameAccountingPresentation, sameLifetime, observeStateOnlyAccountingCommit, type AccountingDelta } from "./accounting-facts"
import { markedRestoration } from "./restoration-pricing"
import { IcmV2Superseded } from "./superseded"
import { replyRoomCeiling, servingRouteIdentity } from "../../shared-utils"
import { omitsReasoningCredit, resolveRemovalRoute } from "../../messages/reasoning-credit"
import { applicationPartition, applicationPrice, priceApplicationChange } from "./application-accounting"
import { encodeIcmV2StateForSession, assertIcmReady, awaitIcmApplication, icmApplicationRunning, beginIcmApplication, settleIcmV2Normalization, icmApplication, commitIcmV2StateRebased, ICM_HOOK_WAIT_SHARE, IcmV2ReadinessDeclined } from "./state-commit"
import { ICM_NOT_MANAGING, refuseLifetime, tenureStartOf } from "./handover"
import { decodeIcmV2State, type IcmV2State } from "./state"

type Input = Parameters<OwnerHooks["floor"]>[0]
type Batch = NonNullable<Awaited<ReturnType<OwnerHooks["floor"]>>["commit"]>
type Quote = ApplicationCountingObservation & { counter: OverflowTokenCounter }
interface OfferedBatch {
    name: "commit" | "fallback"
    batch: Batch
    freshRetire: string[]
    installation?: AccountingInstallation
    products?: Pick<FinishedGraph, "graph" | "regions">
    stats: Record<string, number>
    census?: FloorSelectionCensus
    plan?: AppliedCallPlan
    queueApplied?: NonNullable<SessionState["overflowQueueAppliedThisStep"]>
    appliedCount?: number
    evidence?: PreApplyEvidenceCapture
    queuePostTokens?: number | null
    /** Degrades `noteCommitDegraded` counted on the valuation clone; they land with the batch. */
    degraded?: number
    accepted?: number
}
interface Offer {
    mode: Input["mode"]
    base: number
    tail: number
    assistantMessageID: string
    attempt: number
    ops: readonly StagedOperation[]
    batches: OfferedBatch[]
    failure?: { error: string; scope: ReturnType<typeof failureScope>; settled?: boolean }
}
export interface FloorSelectionCensus {
    readonly eligibleCount: number
    readonly selectedCount: number
    readonly withholdingCapped: boolean
}
export interface FloorFacts {
    readonly revisions: readonly number[]
    readonly recordIDs: readonly string[]
    readonly retiredIDs: readonly string[]
    readonly figure?: number
    readonly assistantMessageID?: string
    readonly attempt?: number
    /** Bounded late + prepare receipts, written ONLY after the own-ID/author/delta proof. */
    readonly acceptedReceipts: readonly FloorReceipt[]
}
export interface FloorReceipt {
    readonly mode: Input["mode"]
    readonly assistantMessageID: string
    readonly attempt: number
    readonly revision: number
    readonly recordIDs: readonly string[]
    readonly retiredIDs: readonly string[]
    readonly tier0Applied: boolean
    readonly tier0Failed?: boolean
    readonly queueApplied?: NonNullable<SessionState["overflowQueueAppliedThisStep"]>
    readonly census?: FloorSelectionCensus
}
/** At most late + its new preparation. Own products, receipts and scoped failed-attempt facts only. */
export interface FloorState { offers: Offer[]; facts?: FloorFacts
    /** The row whose own tier-zero failure observe last settled. v1's settlement keeps the phase open
     * and so consumes the row's provisional exit (V `lib/state/staged-queue.ts` settleFailedManagementAttempt). */
    failedRow?: string
    /** The request Core last reported prepared for this session (its row, attempt and revision), as `prepared`
     * received it while current. Only `ownLateFigure` reads it. */
    prepared?: { readonly assistantMessageID: string; readonly attempt: number; readonly revision: number } }
export interface IcmV2Floor extends Pick<OwnerHooks, "floor" | "preRender" | "prepared"> { facts(sessionID: string): FloorFacts | undefined
    failedRow(sessionID: string): string | undefined }
type Accounting = Pick<IcmV2Accounting, "request" | "getFrame" | "quote" | "tokenQuote" | "readBasis" | "valueFloorApplication" | "select" | "applied" | "finishFloor" | "adoptFloor" | "observeCommit" | "revalue">
/** A late round's reprojection may run until this point in the floor's Core budget (ms from the floor's start);
 * the application wait takes at most ICM_HOOK_WAIT_SHARE of it, and planning has the rest (F8). */
export const ICM_FLOOR_REPROJECTION_MS = ICM_HOOK_BUDGETS.floor * 0.75
const positive = (n: number | undefined): n is number => typeof n === "number" && Number.isFinite(n) && n > 0
const failureScope = (state: SessionState) => [state, state.checkpointEpoch, state.phaseReason,
    state.resetCount, state.contextAwareness.managementCycleCount, state.managementActivityGeneration,
    state.queueApplicationGeneration] as const
class FloorQueueDeferred extends Error {}
/** A tier-zero attempt read an unloaded leaf of an indexed queue basis (S2, review F2). */
class FloorBasisMissed extends Error { constructor() { super("ICM floor queue basis read an unloaded body") } }
const equal = (a: unknown, b: unknown) => {
    try { return a === b || (a !== undefined && b !== undefined && stableCanonicalJson(JSON.parse(JSON.stringify(a))) === stableCanonicalJson(JSON.parse(JSON.stringify(b)))) }
    catch { return false }
}

/**
 * The window `floorNeed` targets when Core supplies no native counts: the host input window, or the serving request's
 * reply-room ceiling where that binds (`replyRoomCeiling`, CP-ctx-074 R-118). The prepare floor reaches the same
 * ceiling through the kernel's projection. A route where it does not bind keeps the host window unchanged. When Core
 * does supply native counts, `floorNeed` bounds them by the same ceiling (its `reserved` argument).
 */
export const floorWindow = (live: SessionState): number | undefined => {
    const hostWindow = positive(live.modelInputLimit) ? live.modelInputLimit : live.modelContextLimit ?? undefined
    const ceiling = replyRoomCeiling(live)
    return ceiling !== null && !(positive(hostWindow) && hostWindow < ceiling) ? ceiling : hostWindow
}

/**
 * D28's new late arithmetic, not a v1 late handler or exact provider calibration. `reserved` is the request's
 * reply-room ceiling where it binds (`replyRoomCeiling`), absent on every route where it does not. Core's overflow
 * grammars are not provider-gated (d449 `acf/context/overflow.ts:7-33`; e.g. "`inputs` tokens + `max_new_tokens` must
 * be <= 1000000. Given: 990000 `inputs` tokens"), so any such request can arrive with native counts. Their limit is
 * the provider's whole window, which the output Core will request also comes out of, so the ceiling bounds the native
 * target too: in the provider's tokens, beside the provider's own limit (the stricter wins), and converted to ICM's
 * count by the same p / native.input as before. With the ceiling absent the arithmetic is exactly the previous one.
 */
export function floorNeed(input: Input, config: PluginConfig, window?: number, reserved?: number, excess = 0): number | null {
    const cfg = config.contextAwareness.overflowProtection, h = cfg.safetyMargin + cfg.operationalRoom
    const p = input.projected, counts = input.mode === "late" ? input.counts : undefined
    const native = counts && positive(counts.input) && positive(counts.limit) ? counts : undefined
    const nativeBound = native ? positive(reserved) ? Math.min(native.input, native.limit, reserved) : Math.min(native.input, native.limit) : 0
    if (!positive(p)) return native ? Math.ceil(native.input - Math.max(0, nativeBound - h)) : null
    // `excess` (`lateReasoningExcess`) lowers only the count-less target; the native branch never reads it.
    const target = native ? p * (Math.max(0, nativeBound - h) / native.input) :
        Math.max(0, Math.min(p, positive(window) ? window : p) - h - excess)
    return Math.ceil(Math.max(0, p - target))
}

/** The v1 projection census's under-counted GPT tail (outer 44a472d, lines 26 and 150): the missed growth was a median
 * 1.66 times the reasoning carry BEYOND the 1x ICM's figure already carries (p5 0.44, p95 27.4); ordinary high-carry
 * pairs replay about 1x. A count-less rejection means the request was under-counted, so the tail is the population this
 * serves. A median, not a bound: the round can still withhold too little, and the turn then fails visibly as before. */
export const OPENAI_LATE_REASONING_EXCESS = 1.66

/**
 * What a count-less late round on an OpenAI route also withholds (CP-ctx-074 A2 test 2; director msg5609 and msg5664):
 * 1.66 x the reasoning carry ICM added to the rejected request's own count (`components.reasoningCarry`). The carry is
 * the census's denominator (v1 `overflowReasoningCarry`): after a clean reading it is that reading's reported
 * reasoning; while a post-management baseline is held it also holds reasoning carried from earlier readings, part of
 * the same counted shortfall. With no counts the round otherwise targets ICM's figure less 16K, which a 1.66 x carry
 * under-count defeats when outputs are fine-grained (native walk at the census-median error, 011c). Zero for a prepare
 * round, a round whose rejection carried counts, any route whose serving provider is not `openai`, a frame that is not
 * the rejected request's own (the `ownLateFigure` identity), and a request that carried no reasoning.
 */
export function lateReasoningExcess(input: Input, data: Pick<AccountingRequestData, "assistantMessageID" | "attempt" | "revision" | "projection"> | undefined,
    prepared: FloorState["prepared"], live: SessionState): number {
    if (input.mode !== "late" || input.counts !== undefined) return 0
    if ((servingRouteIdentity(live)?.providerId ?? "").toLowerCase() !== "openai") return 0
    if (!data || !prepared || prepared.assistantMessageID !== data.assistantMessageID || prepared.attempt !== data.attempt || prepared.revision !== data.revision) return 0
    const carry = data.projection?.components.reasoningCarry ?? 0
    return positive(carry) ? Math.ceil(OPENAI_LATE_REASONING_EXCESS * carry) : 0
}
function deferred(plan: AppliedCallPlan): AppliedCallPlan {
    return { ...plan, records: [], supersede: [], deferred: [...plan.deferred, ...plan.records],
        deferredSupersede: [...plan.deferredSupersede ?? [], ...plan.supersede] }
}
function activeInputs(basis: PolicyBasis): CoreRecord[] {
    return basis.view.records.flatMap((entry) => {
        if (entry.retired || entry.masked || (entry.meta as any)?.kind !== "applied-call") return []
        if (!entry.record) throw new Error("ICM floor requires the active input record body")
        return [entry.record]
    })
}
function withInputs(before: readonly CoreRecord[], plan: AppliedCallPlan): CoreRecord[] {
    const removed = new Set([...plan.retire, ...plan.supersede.flatMap((edge) => edge.ids)])
    return [...before.filter((record) => !removed.has(record.id)), ...plan.records]
}
function cloneView(view: CountingView): CountingView { return { ...view, messages: structuredClone(view.messages) } }
const suffixOf = (part: any): string => part.state?.metadata?.icmFloorSuffix ?? part.metadata?.icmFloorSuffix ?? ""
const unlabel = (text: string, suffix: string) => suffix && text.endsWith(suffix) ? text.slice(0, -suffix.length) : text
interface Replacement { candidate: OverflowCandidate; record: CoreRecord; text: string }
function replacement(candidate: OverflowCandidate, view: CountingView, counter: OverflowTokenCounter, state: SessionState): Replacement {
    const part: any = view.messages[candidate.messageIndex].parts[candidate.partIndex]
    const address = view.addresses.get(part.id)!, suffix = suffixOf(part), counted = part.state?.metadata?.icmCounted
    let value: string, text: string
    if (candidate.kind === "async-region") { text = candidate.replacementText; value = unlabel(text, suffix) }
    else {
        const body = counted ? part.state.output : unlabel(part.state.output, suffix)
        candidate = { ...candidate, outputTokens: counter.count(body) }
        const notice = buildOverflowReplacementNotice(candidate.callID, { tool: candidate.tool, tier: candidate.tier, estimatedTokens: candidate.outputTokens })
        text = counted ? notice : notice + suffix
        value = counted ? counted.head + notice + unlabel(counted.tail, suffix) : notice
    }
    const one = { ...view, messages: [{ ...view.messages[candidate.messageIndex], parts: [part] }] }
    const changed = replaceIn(one, [{ candidate: { ...candidate, messageIndex: 0, partIndex: 0 }, text }])
    const mass = (view: CountingView) => { const p = applicationPrice(state, view.messages, counter, applicationPartition(view.messages)); return p.pre + p.post }
    const netSaved = mass(one) - mass(changed)
    if (!Number.isFinite(netSaved) || netSaved <= 0) throw new Error("ICM floor replacement has no countable relief")
    return { candidate: { ...candidate, netSaved }, text, record: { id: `icm_floor_${randomUUID()}`, kind: "replace",
        ...(candidate.kind === "async-region" || counted ? { field: "text" as const, target: { messageID: address.row as any } } :
            { field: "tool.output" as const, target: { messageID: address.row as any, callID: address.callID! } }),
        value, recoverable: true, meta: { v: ICM_RECORD_META_VERSION, kind: "withholding", tier: candidate.tier, withheldTokens: candidate.outputTokens, counter: counter.kind,
            ...(candidate.kind === "async-region" ? { withholdingLocator: withholdingLocatorDigest({ ...candidate.entry,
                parentSessionId: state.sessionId!, parentMessageId: address.row, partId: `${address.row}#0` }) } : {}) } } }
}
function replaceIn(view: CountingView, replacements: readonly Pick<Replacement, "candidate" | "text">[]): CountingView {
    const after = cloneView(view)
    for (const { candidate, text } of replacements) {
        const part: any = after.messages[candidate.messageIndex].parts[candidate.partIndex]
        if (part.type === "text") part.text = text
        else part.state.output = text
    }
    return after
}
/** Cost fix D3 (F2): within one floor invocation a counter prices each counted form once. Every
 * build prices the whole before view and an after view that shares all its unchanged parts, so
 * the same batches repeat exactly. The key is the exact batch, element boundaries included, in
 * the same counter: the same arithmetic, never a joined or summed stand-in. Only a successful,
 * valid count is kept; a throw or an invalid count is asked again, so a failed price is never 0.
 * The memo lives for one floor call; nothing crosses requests. */
export function floorLocalPricing(counter: OverflowTokenCounter): OverflowTokenCounter {
    if (!floorLocalPricingOn) return counter
    const memo = new Map<string, number>(), stats = testFreezeActive() ? pricingStats : undefined
    const keep = (key: string, value: number) => { if (Number.isSafeInteger(value) && value >= 0) memo.set(key, value); return value }
    const priced = (key: string, count: () => number) => {
        floorCountPlant?.()
        const known = memo.get(key)
        if (stats) { if (known === undefined) { stats.misses++; stats.keys.set(`${counter.kind}\u0000${key}`, key.startsWith("c")) } else { stats.hits++; if (key.startsWith("c")) stats.countHits++; stats.hitKeys.set(key, (stats.hitKeys.get(key) ?? 0) + 1) } }
        return known ?? keep(key, count())
    }
    return { kind: counter.kind,
        count: (text) => priced(`c${text.length}:${text}`, () => counter.count(text)),
        countBatch: (texts) => priced(`b${texts.length}:${texts.map((text) => text.length).join(",")}:${texts.join("\u0000")}`,
            () => counter.countBatch(texts)) }
}
let floorLocalPricingOn = true
let floorCountPlant: (() => void) | undefined
/** Test-only (gap study never-await guard): called on every count the floor's local pricing answers, hit or miss. */
export function plantFloorCountForTests(plant?: () => void): void {
    if (!testFreezeActive()) throw new Error("plantFloorCountForTests is test-only")
    floorCountPlant = plant
}
// Each distinct counted form, keyed by counter kind and form, with whether it is a single-text count. The
// form is recorded when it is first seen, so a counter kind containing ":" cannot shift it (gap Phase 2 M1).
const pricingStats = { hits: 0, misses: 0, countHits: 0, keys: new Map<string, boolean>(), hitKeys: new Map<string, number>() }
/** Test-only: the floor's local pricing memo since the last reset (misses, hits, distinct counted forms). */
export function floorPricingStatsForTests(reset = false) {
    if (!testFreezeActive()) throw new Error("floorPricingStatsForTests is test-only")
    const value = { hits: pricingStats.hits, misses: pricingStats.misses, distinct: pricingStats.keys.size,
        countForms: [...pricingStats.keys.values()].filter(Boolean).length, countHits: pricingStats.countHits }
    if (reset) { pricingStats.hits = 0; pricingStats.misses = 0; pricingStats.countHits = 0; pricingStats.keys.clear(); pricingStats.hitKeys.clear() }
    return value
}
/** Test-only: each counted form the floor's memo answered since the last stats reset, with its hit count. */
export function floorPricingHitsForTests(): ReadonlyMap<string, number> {
    if (!testFreezeActive()) throw new Error("floorPricingHitsForTests is test-only")
    return new Map(pricingStats.hitKeys)
}
/** Test-only: price without the floor's local memo (the differential's reference arm). */
export function setFloorLocalPricingForTests(on: boolean): void {
    if (!testFreezeActive()) throw new Error("setFloorLocalPricingForTests is test-only")
    floorLocalPricingOn = on
}
function composition(state: SessionState, before: Quote, valued: Quote, after: CountingView,
    reading: Reading | undefined, base: number | null, initial: AccountingDelta | undefined, retryUnchanged: () => boolean,
    pricer: OverflowTokenCounter = before.counter) {
    const first = initial ?? before.delta
    // R-123: the quotes' restorations are non-strict and this delta is stored, so a failed count's bytes are marked.
    const degraded: string[] = []
    const priced = priceApplicationChange(state, before.view.messages, after.messages, pricer,
        applicationPartition(before.view.messages, reading, after.messages), markedRestoration(valued.restoration, degraded, "floor-composition"), base,
        { restorationBefore: markedRestoration(before.restoration, degraded, "floor-composition")(before.view.messages), retryUnchanged })
    const pre = reading?.revision === undefined ? Math.min(0, priced.delta.pre) : priced.delta.pre
    const delta = { ...priced.delta, pre, post: priced.delta.total - pre }
    return { delta: { ...first, ...delta, counter: before.counter.kind,
        scopes: first.scopes?.map((scope) => ({ ...scope, pre, post: delta.post,
            removal: priced.removal, beforePost: priced.before.post, restoration: delta.restoration })),
        ...(degraded.length ? { degraded } : {}) },
        guard: priced.guard }
}
function unavailable(records: readonly CoreRecord[], basis: PolicyBasis | null, row: string, call?: string): boolean {
    return records.some((record) => {
        if (record.kind === "omit") { const seq = basis?.mapped.rowByID.get(row)?.seq
            return seq !== undefined && record.intervals.some((r) => r.lo <= seq && seq <= r.hi) && !record.keep?.includes(row as any) }
        return (record.kind === "replace" || record.kind === "dropItem") && record.target.messageID === row &&
            (record.kind === "dropItem" || record.field !== "tool.input") && (record.target.callID === undefined || record.target.callID === call)
    })
}

/**
 * A late round's basis when Core holds no figure for the rejected request (`project` timed out, threw or returned
 * none, so `projected` and `target` are 0) and the provider stated no counts: ICM's OWN figure for that same request,
 * or nothing. Same request means the frame this preparation published (its row and attempt from Core's context event,
 * R3/R3.1) is the one Core then reported prepared: equal row, attempt and revision. The figure is that frame's, in its
 * own counter (the floor prices recovery in `data.counter` once the figure is known). In every other case the input
 * is returned unchanged, so the floor behaves exactly as before; it never estimates a figure it does not hold.
 */
export function ownLateFigure(input: Input, data: Pick<AccountingRequestData, "assistantMessageID" | "attempt" | "revision" | "figure" | "counter"> | undefined,
    prepared: FloorState["prepared"]): Input {
    if (input.mode !== "late" || positive(input.projected) || positive(input.target) || input.counts !== undefined) return input
    if (!data?.counter || !positive(data.figure) || !prepared) return input
    if (prepared.assistantMessageID !== data.assistantMessageID || prepared.attempt !== data.attempt || prepared.revision !== data.revision) return input
    return { ...input, projected: data.figure, target: data.figure }
}

/** Cost fix D3 P1: an accepted own batch whose whole effect is withholding (review ff3edd5f section 4): no
 * queue products, no Core normalization, no supersession, and every new record and every retirement target a
 * withholding record. Anything else is not proved harmless to the restore selection. Exported for its isolating
 * test (D3 recheck 74e59741 SH1). */
const withholdingKind = (entry: { readonly meta?: unknown; readonly record?: { readonly meta?: unknown } } | undefined) =>
    ((entry?.meta ?? entry?.record?.meta) as { kind?: unknown } | undefined)?.kind === "withholding"
export function floorBatchWithholdingOnly(
    batch: { readonly products?: unknown; readonly batch: { readonly records: readonly { readonly meta?: unknown }[]; readonly retire?: readonly string[]; readonly supersede?: readonly unknown[] } },
    commit: { readonly normalized?: readonly unknown[] },
    view: { readonly records: readonly { readonly id: string; readonly meta?: unknown; readonly record?: { readonly meta?: unknown } }[] },
): boolean {
    const retire = batch.batch.retire ?? []
    if (batch.products || commit.normalized?.length || batch.batch.supersede?.length) return false
    if (!batch.batch.records.length && !retire.length) return false
    const byID = new Map(view.records.map((entry) => [entry.id, entry]))
    return batch.batch.records.every((record) => withholdingKind(record)) && retire.every((id) => withholdingKind(byID.get(id)))
}
/** CP-ctx-094 C-4: what an accepted correction's queue recovered, or null when that is unknown: the queue-only change
 *  (priced with the revision's new withholding disabled) as its own removal guard credits it (`revalue`'s
 *  `acceptedQueueCredited`). Not its management total, a raw content change, and not the installation's guard, which
 *  covers the whole revision, withholding included. */
export function acceptedQueueRecovered(credited: number | undefined): number | null {
    return typeof credited === "number" && Number.isFinite(credited) ? credited : null
}
/** Core authors record batches. A zero-result attempt may settle its owned state directly. */
export function createIcmV2Floor(options: Accounting & {
    context: ContextDomain; getSlot: (id: string) => RecordsSession; config: PluginConfig; logger: Logger
    state?: (slot: RecordsSession) => FloorState; now?: () => number
    metadata?: (slot: RecordsSession) => View | undefined
    publicationFence?: WithholdingPublicationFence
    reproject?: IcmV2Accounting["reproject"]
    /** Test seam: where reprojection stops (default ICM_FLOOR_REPROJECTION_MS), as a fake's budget differs. */
    reprojectionMs?: number
    /** Cost fix D3 P1: called by observe, just before `applied`, for an accepted own commit that is withholding
     * only (see withholdingOnly), with the receipt view, the commit's own created and retired record IDs and its records (the
     * receipt view carries no record bodies; these are the bodies Core accepted for exactly those IDs). `offer` is the
     * matched offer's request: Core's preparation identity (assistant row and attempt) its frame was built for. */
    ownWithholding?: (sessionID: string, revision: number, view: View,
        own: { readonly created: ReadonlySet<string>; readonly retired: ReadonlySet<string>; readonly records: readonly CoreRecord[] },
        offer: { readonly assistantMessageID: string; readonly attempt: number }) => void
    /** CP-ctx-099: called by observe, beside `applied`, for an accepted batch that applied the staged queue
     * (`batch.products`), with the receipt view and the record bodies Core accepted, so the cache anchor arms only when
     * the commit changed nothing at or before it. Observational: it never throws into the floor. */
    queueApplied?: (sessionID: string, revision: number, view: View, change: {
        readonly records: readonly CoreRecord[]; readonly retire: readonly string[]
        readonly supersede: readonly { readonly by: string; readonly ids: readonly string[] }[]
        readonly closure: readonly string[]; readonly normalized: boolean }) => void
}): IcmV2Floor {
    const { config, logger, getSlot } = options, clock = options.now ?? (() => performance.now())
    const state = options.state ?? ((slot: RecordsSession) => slot.floor ??= { offers: [] })
    const policy = (slot: RecordsSession) => { if (!slot.policy) throw new Error("ICM floor has no policy"); return slot.policy }
    const projectQueue = (source: SessionState, ops: readonly StagedOperation[], messages: WithParts[], owner: IcmV2State,
        select: (local: SessionState) => ReturnType<Accounting["select"]>) => {
        const local = cloneStateForValuation(source); local.stagedOps = [...ops]
        const boundary = resolveRequestTailBoundary(messages)
        if (!boundary) throw new FloorQueueDeferred("ICM floor has no genuine CB4 tail")
        const prepared = prepareStagedQueue(local, messages, logger, measureMessageTokensFor(local, new Set()))
        const selection = select(local)
        const valuation = { countSummaryTokens: (text: string) => selection.counter.count(text), valueCertifiedSiblings: createCertifiedSiblingValuer(local, messages) }
        const bound = bindPreparedQueue({ state: local, messages, prepared, currency: resolveQueueCurrencyIdentity(local, config, messages),
            commitBoundary: boundary, ...valuation, path: "overflow-preflight", logger })
        const degraded = local.pendingDegradeWarnings - source.pendingDegradeWarnings
        const ready = prepareDegradedCommitCandidate(local, prepared, bound), effects = valueQueueApplication(ready, bound, valuation, logger)
        const evidence = capturePreApplyEvidence(local, config.contextAwareness.thresholds.managementPhase, "overflow")
        let count: number | undefined
        const projected = projectPostInstallState(local, ready, bound, Date.now(), evidence, config, messages, effects, (value) => { count = value })
        const finished: FinishedGraph = { graph: projected.outputAuthority, regions: projected.manage.regionRevisions, state: { ...owner,
            stats: { ...projected.stats }, blockLabelHighWater: Math.max(owner.blockLabelHighWater, projected.outputAuthority.nextCompressBlockId - 1) } }
        return { projected, selection, effects, evidence, count, bound, finished, degraded }
    }
    const consumeQueue = (slot: RecordsSession, ops: readonly StagedOperation[], count: number | undefined, revision?: number) => {
        const live = policy(slot)
        slot.queueBasis = null; live.queueApplicationGeneration++
        if ((count ?? 0) > 0) live.managementAppliedSinceNotice = true
        live.phaseHadManagementTool = true; live.turnHasUnresolvedManagementRetry = false
        live.lastManagementSucceeded = false
        const remove = new Set(ops)
        live.stagedOps = live.stagedOps.filter((op) => !remove.has(op)); rebuildStagedPrimaryTargets(live)
        if (!live.stagedOps.length) restComposedPlan(live)
        else storeComposedPlan(live, { valid: false, displaySummaries: [], errors: [{ code: "floor-targets-changed",
            message: "Rebuild the staged plan against current history before applying it." }] })
        logger.info("Overflow queue-execution applied", { opCount: count, revision })
    }
    const floor: OwnerHooks["floor"] = async (input) => {
        if (!config.contextAwareness.overflowProtection.enabled) return {}
        const start = clock(), slot = getSlot(input.sessionID), live = policy(slot)
        // fix4 review S1: a projection declined behind ICM's own application leaves this request no data, so a prepare
        // floor can propose nothing (below). Answer at once: Core has opened its floor window for this call, and waiting
        // inside it would refuse the application's own record commits. A late round keeps its wait (F1, below).
        if (input.mode === "prepare" && !options.request(slot)?.view) return {}
        // An own application a late hook left running is awaited within half of this floor's budget,
        // which planning then shares, so the floor can still withhold on this request.
        if (icmApplicationRunning(options.context, input.sessionID, slot))
            await awaitIcmApplication(options.context, input.sessionID, slot, ICM_HOOK_BUDGETS.floor * ICM_HOOK_WAIT_SHARE - (clock() - start))
        // F1: a late round after a projection that application declined projects the rejected request now,
        // so the floor can still withhold; otherwise it would have no request to plan on. F8: that work shares
        // this floor's budget. Past its share the floor answers nothing, as with no request, rather than run
        // into Core's timeout; the continuation then stops at its next fence (`reproject`).
        if (input.mode === "late" && !options.request(slot)?.view && options.reproject) {
            const deadline = start + (options.reprojectionMs ?? ICM_FLOOR_REPROJECTION_MS)
            // Once this floor has answered, its continuation never projects: a timer may fire just before the
            // clock reaches the deadline, so the deadline alone cannot tell it.
            let timer: ReturnType<typeof setTimeout> | undefined, answered = false
            const reprojected = options.reproject(slot, () => !answered && clock() < deadline).then(() => true, (error) => {
                if (error instanceof IcmV2ReadinessDeclined) throw error
                logger.debug("ICM late floor could not project its declined request", { sessionID: input.sessionID, error: String(error) })
                return true
            })
            const done = await Promise.race([reprojected, new Promise<false>((settle) => {
                timer = setTimeout(() => settle(false), Math.max(0, deadline - clock()))
            })]).finally(() => clearTimeout(timer))
            if (!done) {
                answered = true
                reprojected.catch(() => {})
                logger.debug("ICM late floor's reprojection ran past its share of the floor budget", { sessionID: input.sessionID })
                return {}
            }
        }
        const data = options.request(slot)
        assertIcmReady(options.context, input.sessionID, slot)
        // A late round with no figure from Core and no provider counts takes ICM's own figure for that same request
        // (`ownLateFigure`); otherwise `input` is unchanged. Everything below then reads it as Core's figure.
        const own = ownLateFigure(input, data, state(slot).prepared)
        if (own !== input) logger.debug("ICM late floor uses its own figure for the rejected request", { sessionID: input.sessionID,
            figure: own.projected, assistantMessageID: data?.assistantMessageID, attempt: data?.attempt, revision: data?.revision })
        input = own
        let base = slot.accounting?.expectedRevision ?? input.revision
        let head = Math.max(base, slot.latestViewRevision ?? 0)
        const ops = [...live.stagedOps]
        // v1's tier-zero epoch gate (V `lib/hooks.ts:420-427`), read with the snapshot: a queue staged
        // under another ordinary counter epoch is retained whole and withholding recovers. It is never
        // bound, so its compile-invalid result cannot become a degraded application.
        const staleEpoch = ops.length > 0 && hasStaleOrdinaryEpochOperation(live)
        // Cost fix D3 B4: tier zero only from this frame's own established preparation with its reading
        // selected (the frame's `queueQualified`). Otherwise the queue is retained and the floor withholds,
        // with no wait: an install on an unqualified frame has no removal-guard baseline and would overstate
        // the next figure, and mixing that frame's basis with a later one's is not allowed.
        const unqualified = ops.length > 0 && !staleEpoch && data?.queueQualified === false
        const scope = failureScope(live)
        const phase = () => [live.checkpointEpoch, live.phaseReason, live.contextAwareness.managementPhaseActive,
            live.contextAwareness.managementCycleCount, live.resetCount, live.resetActive,
            live.queueApplicationGeneration, live.ordinaryCounterEpoch]
        const capturedPhase = phase(), capturedStats = structuredClone(live.stats)
        let failure: Offer["failure"]
        let beforeStats = { ...live.stats }
        const remaining = () => Math.max(0, 100 - (clock() - start))
        const window = floorWindow(live), reserved = replyRoomCeiling(live) ?? undefined
        const excess = lateReasoningExcess(input, data, state(slot).prepared, live)
        if (excess > 0) logger.debug("ICM late floor adds the OpenAI reasoning excess", { sessionID: input.sessionID, excess,
            reasoningCarry: data?.projection?.components.reasoningCarry, figure: input.projected })
        // CP-ctx-094 C-1: recovery is sized without the projection's reading-step call-input discount. That discount
        // holds only while nothing before the reading is removed, and a withholding (or a queue) this floor selects can
        // remove exactly that, spending the output the discount relied on; an accepted floor's re-render runs no
        // second floor. Sizing high here can withhold more than needed when the removals all follow the reading.
        const covered = positive(input.projected) ? data?.projection?.anchorInputCovered ?? 0 : 0
        const sizing = covered > 0 ? { ...input, projected: input.projected + covered } : input
        const need = input.mode === "prepare" && data?.projection ? Math.max(0, sizing.projected - data.projection.recoveryTarget) : floorNeed(sizing, config, window, reserved, excess)
        if (need === null || need <= 0 || !data?.view) return {}
        const current = () => { const next = options.request(slot)
            return getSlot(input.sessionID) === slot && Math.max(slot.latestViewRevision ?? 0, slot.accounting?.expectedRevision ?? 0) === head &&
                slot.accounting?.expectedRevision === base && sameAccountingPresentation(slot.accounting, data.revision) &&
                next?.request === data.request && next.sources === data.sources && next.revision === data.revision &&
                next.assistantMessageID === data.assistantMessageID && next.attempt === data.attempt }
        const unknown = !positive(input.projected), token = unknown ? await options.tokenQuote(slot, remaining(), current) : null
        const recovery = token?.counter ?? data.counter
        if (!recovery || (unknown && !token) || !current()) return {}
        const ordinary = activeOrdinaryCounter(live), ordinaryQuote: OverflowTokenCounter = { kind: ordinary.profileId,
            // S3c: the floor values one large new output several times; the count memo answers repeats.
            count: (text) => memoBodyCount(ordinary, text), countBatch: (texts) => memoBodyCount(ordinary, texts) }
        const counters = [...new Map([ordinaryQuote, ...(data.counter ? [data.counter] : []), recovery].map((c) => [c.kind, c])).values()]
        const quotes = new Map<string, Quote>()
        // F2: one local memo per counter, shared by the tier-zero and fallback builds.
        const pricing = new Map(counters.map((counter) => [counter.kind, floorLocalPricing(counter)] as const))
        for (const counter of counters) {
            const q = counter === token?.counter ? { view: token.view, restoration: token.restoration, delta: { total: 0, pre: 0, post: 0, counter: counter.kind } } : await options.quote(slot, counter, remaining(), current)
            if (!q) return {}
            quotes.set(counter.kind, { ...q, counter })
        }
        let basis: PolicyBasis | null = null, projected = cloneStateForValuation(live), finished: FinishedGraph | undefined
        let plan: AppliedCallPlan | undefined, compiled: ReturnType<typeof compileRecordChange> | undefined
        let valued: Awaited<ReturnType<Accounting["valueFloorApplication"]>> | undefined
        let evidence: PreApplyEvidenceCapture | undefined
        let appliedCount: number | undefined
        let attempt: ReturnType<typeof projectQueue> | undefined
        let afterQuotes = quotes
        let publication: (() => Promise<unknown>) | undefined
        if (staleEpoch) logger.warn("Overflow queue auto-apply skipped — stale ordinary counter epoch; withholding instead", {
            disposition: "retained-and-withheld", opCount: ops.length, ordinaryCounterEpoch: live.ordinaryCounterEpoch })
        else if (unqualified) logger.debug("Overflow queue auto-apply deferred - this request's preparation has no qualified reading; withholding instead", {
            disposition: "retained-and-withheld", opCount: ops.length, assistantMessageID: data?.assistantMessageID })
        // S2 (review F2): a retained queue basis can come from an indexed render. The tier-zero attempt
        // built from it publishes nothing (no proposal, no failure) when any of its reads missed; it is
        // discarded and the queue is valued once more on a fresh full-read basis.
        else if (ops.length) for (let pass = 0; pass < 2; pass++) try {
            const reused = pass === 0 ? slot.queueBasis : null
            basis = reused ?? await options.readBasis(slot, remaining(), current)
            if (!current()) return {}
            if (!basis) throw new FloorQueueDeferred("ICM floor cannot admit a fresh queue basis")
            if (basis.indexed) lateReadPoint("floor", basis.mapped.messages)
            const messages = basis.mapped.messages.filter((message) => (basis!.mapped.rowByID.get(message.info.id)?.seq ?? Infinity) <= input.tailSeq)
            beforeStats = { ...live.stats }
            attempt = projectQueue(live, ops, messages, slot.ownerState,
                (local) => options.select(input.sessionID, { kind: "application", projected: local, basis: basis! }))
            const { selection, effects } = attempt
            projected = attempt.projected; evidence = attempt.evidence; appliedCount = attempt.count; finished = attempt.finished
            finished = { ...finished, withholding: planWithholdingRecovery(basis, finished, live, config, logger) }
            publication = options.publicationFence?.(input.sessionID, basis, finished)
            if (finished.withholding!.rawRetire?.length && !publication)
                throw new Error("ICM raw-dependent withholding retirement lacks its publication fence")
            // CP-ctx-090: a floor application is not deliberate, so it admits no new pair (D4); it plans with the calls
            // its ordinary records write (C5 rule 8) so valuation and the commit see the same plan.
            plan = planApplicationAppliedCalls(basis, finished, config, selection.counter, { kind: "preparation" }, selection.suppressed,
                applicationOwnership(basis, finished, { kind: "preparation" }))
            if (clock() - start > 100) plan = deferred(plan)
            const beforeInputs = activeInputs(basis), value = token?.valueApplication ?? options.valueFloorApplication
            const run = async () => {
                const observed = new Map<string, Quote>()
                const result = await value({ basis: basis!, finished: finished!, counter: selection.counter, effects, beforeInputs, afterInputs: withInputs(beforeInputs, plan!) }, (after) => {
                    const counter = counters.find((counter) => counter.kind === after.delta.counter)
                    if (counter) observed.set(counter.kind, { ...after, counter })
                }, current)
                for (const counter of counters) if (!observed.has(counter.kind)) throw new Error("ICM floor application omitted a priced currency")
                afterQuotes = observed; return result
            }
            valued = await run()
            if (plan.records.length && clock() - start > 100) { plan = deferred(plan); valued = await run() }
            finished = { ...finished, state: valued.state, delta: valued.delta }
            compiled = compileRecordChange(basis, finished, { kind: "preparation" }, plan)
            if (!compiled.records.length && !compiled.retire?.length && !compiled.supersede?.length && appliedCount !== 0)
                throw new Error("ICM floor queue has no new presentation effects")
            if (compiled.records.some((record) => record.kind === "omit" && record.intervals.some((r) => r.hi > input.tailSeq))) throw new Error("ICM floor omit exceeds genuine tail")
            if (basis.indexed?.missed()) throw new FloorBasisMissed()
            break
        } catch (error) {
            const missed = !!basis?.indexed && (error instanceof FloorBasisMissed || missedError(error) || basis.indexed.missed())
            valued = undefined; compiled = undefined; finished = undefined; plan = undefined; appliedCount = undefined; afterQuotes = quotes; projected = cloneStateForValuation(live)
            attempt = undefined; publication = undefined
            if (missed && pass === 0) {
                basis!.indexed!.disable("floor queue basis")
                if (slot.queueBasis === basis) slot.queueBasis = null
                logger.debug("ICM floor queue basis missed; valuing the queue again on a full read")
                basis = null
                continue
            }
            if (!(error instanceof FloorQueueDeferred || error instanceof FloorValuationDeferred)) failure = { error: String(error), scope }
            logger.debug("ICM floor tier zero retained", { error: String(error) })
            break
        }
        const frame = options.getFrame(input.sessionID)
        if (!current()) return {}
        const matching = frame?.assistantMessageID === data.assistantMessageID && frame.attempt === data.attempt
        const classifications = matching ? await frame.classify() : classifyAsyncCallbacks(data.view.messages)
        if (!current()) return {}
        const build = (tier0: boolean): OfferedBatch | undefined => {
            const scopes = tier0 ? afterQuotes : quotes, view = scopes.get(recovery.kind)!.view
            const local = tier0 ? projected : live, entries = tier0 ? compiled!.records : []
            // Cost fix D3 (F1): the candidate walk reads the active view by call ID; materialize only those.
            let activeView: ReturnType<typeof resolveManagementActiveOutputs> | undefined
            const active = () => activeView ??= matching ? frame.activeOutputs() : resolveManagementActiveOutputs(local, view.messages,
                view.messages.flatMap((m) => m.parts.flatMap((p) => p.type === "tool" ? [p.callID] : [])), new Set())
            // Gap study G1-A: the candidate walk, the reach floor and each replacement count through the SAME
            // call-local exact memo as composition (F2), so every counted form is counted once per floor call.
            const counted = pricing.get(recovery.kind) ?? recovery
            const candidates = collectCandidates(local, config, view.messages, new Set(), active, () => classifications, counted)
            const replacements = candidates.flatMap((candidate) => {
                const part = view.messages[candidate.messageIndex].parts[candidate.partIndex], address = view.addresses.get(part.id)
                if (!address?.addressable || !data.canWithhold(part.id) || unavailable(entries, basis, address.row, address.callID)) return []
                // CP-ctx-090: a compress result is never withheld. An applied one can carry ICM's note, whose live
                // record a withholding record would collide with (Core refuses the whole batch); the rest are short.
                // Decided by the call's tool, in both branches, whatever records this floor read.
                if (part.type === "tool" && part.tool === "compress") return []
                try { return [replacement(candidate, view, counted, local)] } catch { return [] }
            })
            const initial = tier0 ? decodeAccountingDelta(valued!.delta, recovery.kind)! : undefined
            const afterFigure = scopes.get(recovery.kind)!.figure
            // CP-ctx-084 C-5: with no projection, the counts-only selection spends the recovery counter's observed
            // relief for the first pricing cut: the guard's credited relief where the reasoning-credit policy holds,
            // the raw total elsewhere (both from the same priceApplicationChange call). A policy-on valuation that
            // emits none is a wiring defect, never permission to spend the raw total. Signs are kept as given.
            const countsOnlyRelief = () => {
                const observed = scopes.get(recovery.kind)!.relief
                if (observed !== undefined) return observed
                if (omitsReasoningCredit(resolveRemovalRoute(local, view.messages)))
                    throw new Error("ICM floor valuation emitted no counts-only relief under the reasoning-credit policy")
                return initial?.raw?.total ?? initial?.total ?? 0
            }
            const relief = !tier0 ? 0 : unknown ? countsOnlyRelief() :
                // CP-ctx-094 C-1: from the same undiscounted figure the need was sized on; the after-figure has no discount.
                data.figure !== undefined && afterFigure !== undefined ? data.figure + covered - afterFigure : 0
            // CP-ctx-094 C-4: what the directive reports the queue recovered, as ICM credits it. With a projection, the
            // projected request before less after the queue, on one basis: the relief the floor spends. Counts-only,
            // the removal guard's own credited relief for the same pricing (`credited`), which the floor's inherited
            // counts-only spend is not on routes that credit reasoning: that spends the raw total. Never the raw content
            // change, which counts removals the guard does not credit (removed reasoning on Anthropic-family and
            // unknown routes, CP-ctx-084; any debit a reading contradicts). Unknown where neither figure exists.
            const recovered = !tier0 ? null : unknown ? scopes.get(recovery.kind)!.credited ?? null :
                data.figure !== undefined && afterFigure !== undefined ? data.figure + covered - afterFigure : null
            const selectionNeed = Math.max(0, need - relief)
            const selected = selectCandidates(replacements.map((r) => r.candidate), selectionNeed, config.contextAwareness.overflowProtection)
            // v1's cap predicate over THIS branch's actual selector input/output. Unmet
            // recovery is selected relief < residual need; no new pricing or candidate walk.
            const census: FloorSelectionCensus = { eligibleCount: replacements.length, selectedCount: selected.length,
                withholdingCapped: selected.length > 0 && selected.length >= config.contextAwareness.overflowProtection.maxWithheldOutputs &&
                    replacements.length > selected.length && selected.reduce((total, candidate) => total + candidate.netSaved, 0) < selectionNeed }
            const chosen = replacements.filter((r) => selected.includes(r.candidate)), after = replaceIn(view, chosen)
            if (!tier0 && !chosen.length) return
            const composed = counters.map((counter) => composition(local, quotes.get(counter.kind)!, scopes.get(counter.kind)!, after,
                data.reading, data.reading ? readingCount(data.reading) - creditAfterReading(slot.accounting!, data.reading, counter.kind,
                    undefined, undefined, undefined, undefined, resolveRemovalRoute(local, view.messages)).pre : null,
                tier0 ? decodeAccountingDelta(valued!.delta, counter.kind)! : undefined, () => 100 - (clock() - start) > 0,
                pricing.get(counter.kind)))
            const deltas = composed.map((value) => value.delta)
            const primary = deltas[0], delta: AccountingDelta = { ...primary, currencies: deltas.slice(1) }
            const own = options.finishFloor(slot, after, local, primary, counters[0], tier0 ? finished!.state : slot.ownerState,
                composed[0].guard)
            const batch: Batch = { base, records: [...entries, ...chosen.map((r) => r.record)],
                ...(tier0 ? { retire: compiled!.retire, supersede: compiled!.supersede } : {}),
                state: encodeIcmV2StateForSession(input.sessionID, own.state), delta }
            const stats = tier0 ? Object.fromEntries(Object.entries(own.state.stats).flatMap(([key, value]) =>
                typeof value === "number" && typeof (beforeStats as any)[key] === "number" ? [[key, value - (beforeStats as any)[key]]] : [])) : {}
            return { name: tier0 || !compiled ? "commit" : "fallback", batch, installation: own.installation, stats, census,
                freshRetire: (batch.retire ?? []).filter((id) => !basis?.view.records.find((r) => r.id === id)?.retired),
                ...(tier0 ? { products: { graph: finished!.graph, regions: finished!.regions }, plan, degraded: attempt?.degraded,
                    evidence, appliedCount, queuePostTokens: valued!.effects.removalGuard?.count ?? projected.contextAwareness.lastTokenCount,
                    ...((appliedCount ?? 0) > 0 ? { queueApplied: { opCount: appliedCount!, totalDelta: recovered,
                        guardedRemoval: !!valued!.effects.removalGuard?.withheldCredit, completedReset: false } } : {}) } : {}) }
        }
        // No evidence awaits follow this validation before returning the proposal.
        // Refusing T0 leaves its original queue and the independently built fallback.
        if (compiled && publication) try {
            await publication()
            if (!current()) return {}
        } catch (error) {
            failure = { error: String(error), scope }
            logger.debug("ICM floor tier zero retained", { error: String(error) })
            compiled = undefined; finished = undefined; plan = undefined; valued = undefined; appliedCount = undefined
            afterQuotes = quotes; projected = cloneStateForValuation(live)
        }
        // fix4 review B2: a quote's restoration rechecks that quote's own budget, which can run out after the quote was
        // taken (classification awaits above). Then the floor proposes nothing, as when a quote is refused: building writes
        // nothing (installations are adopted only after Core accepts a batch), so the staged queue stays as it was.
        let commit: OfferedBatch | undefined, fallback: OfferedBatch | undefined
        try {
            commit = build(!!compiled)
            fallback = compiled ? build(false) : undefined
        } catch (error) {
            if (!(error instanceof IcmV2Superseded)) throw error
            logger.debug("ICM floor quote expired before its proposal was built; the floor proposes nothing",
                { sessionID: input.sessionID, error: String(error) })
            return {}
        }
        if (commit && !commit.batch.records.length && !commit.batch.retire?.length && !commit.batch.supersede?.length) {
            // Director 2242: this is a proved zero kernel result, not an unidentified
            // empty floor receipt. No record-bearing acceptance rule is relaxed.
            const held = slot.ownerState, heldBase = base, originalBasis = basis!, originalAttempt = attempt!
            const alive = () => getSlot(input.sessionID) === slot && slot.policy === live
            const eligible = () => alive() && current() && capturedPhase.every((value, index) => value === phase()[index]) && equal(live.stats, capturedStats)
            const zero = (value: ReturnType<typeof projectQueue>, source: PolicyBasis) => value.count === 0 && value.bound === null &&
                isDeepStrictEqual(value.finished.graph, source.policyGraph.graph) && isDeepStrictEqual(value.finished.regions, source.policyGraph.regions)
            try {
                if (!eligible() || !zero(originalAttempt, originalBasis) || plan?.records.length || plan?.retire.length || plan?.supersede.length ||
                    counters.some((counter) => { const delta = decodeAccountingDelta(valued!.delta, counter.kind)
                        return !delta || delta.total !== 0 || delta.pre !== 0 || delta.post !== 0 })) return {}
                let completed = { state: { ...held, stats: structuredClone(originalAttempt.projected.stats) }, view: originalBasis.view }
                let refreshed: typeof completed | undefined
                let receipt: { revision: number } | undefined
                const check = () => { assertIcmReady(options.context, input.sessionID, slot)
                    if (!eligible()) throw new FloorQueueDeferred("ICM zero-result attempt lost its phase or request authority") }
                const adoptHead = (view: View) => {
                    // A full fresh read, with no intervening delta/record/template/population
                    // change, explains its state-only gap without advancing a presentation cut.
                    if (slot.accounting?.expectedRevision === heldBase) slot.accounting.expectedRevision = view.revision
                    slot.latestViewRevision = Math.max(slot.latestViewRevision ?? 0, view.revision)
                    base = view.revision; head = view.revision
                }
                if (!equal(encodeIcmV2StateForSession(input.sessionID, completed.state), encodeIcmV2StateForSession(input.sessionID, held))) {
                    const written = await commitIcmV2StateRebased(options.context, input.sessionID, {
                        base, tenure: tenureStartOf(originalBasis.view), author: { kind: "preparation" }, state: completed.state, check,
                        accepted(result, _state, _delta, actualBase) {
                            receipt = result
                            if (alive()) {
                                if (refreshed) adoptHead(refreshed.view)
                                observeStateOnlyAccountingCommit(slot, actualBase, result)
                                slot.latestViewRevision = Math.max(slot.latestViewRevision ?? 0, result.revision)
                                base = result.revision; head = result.revision
                            }
                        },
                        rebase: async (fresh) => {
                            check()
                            if (fresh.state.checkpointEpoch !== held.checkpointEpoch || fresh.state.compactionProcessedSeq !== held.compactionProcessedSeq) return null
                            const draft = { ...slot, policy: cloneStateForValuation(live), ownerState: fresh.state, latestViewRevision: fresh.view.revision }
                            draft.policy.stats = structuredClone(fresh.state.stats)
                            const observed = await readPolicyView(options.context, input.sessionID, draft, config, logger, "latest", eligible, undefined, true)
                            check()
                            const source = observed.basis
                            if (source.revision !== fresh.view.revision || !isDeepStrictEqual(source.view.records, originalBasis.view.records) ||
                                !equal(source.view.template, originalBasis.view.template) || !equal(source.view.population, originalBasis.view.population) ||
                                source.view.commits.some((item) => item.revision > heldBase && item.delta !== undefined)) return null
                            const next = projectQueue(draft.policy, ops, source.mapped.messages, fresh.state, () => originalAttempt.selection)
                            if (!zero(next, source)) return null
                            const freshFinished = { ...next.finished, withholding: planWithholdingRecovery(source, next.finished, draft.policy, config, logger) }
                            const freshInputs = planApplicationAppliedCalls(source, freshFinished, config, next.selection.counter,
                                { kind: "preparation" }, next.selection.suppressed, applicationOwnership(source, freshFinished, { kind: "preparation" }))
                            const change = compileRecordChange(source, freshFinished, { kind: "preparation" }, freshInputs)
                            if (change.records.length || change.retire?.length || change.supersede?.length) return null
                            completed = { state: { ...fresh.state, stats: structuredClone(next.projected.stats) }, view: source.view }
                            refreshed = completed
                            return equal(encodeIcmV2StateForSession(input.sessionID, completed.state), encodeIcmV2StateForSession(input.sessionID, fresh.state)) ? null : completed.state
                        },
                    })
                    if (written.status !== "committed" && !(written.status === "unchanged" && refreshed))
                        throw new Error(`ICM zero-result state settlement remains unverified: ${written.status}`)
                    if (written.status === "unchanged" && refreshed) adoptHead(refreshed.view)
                }
                check()
                slot.ownerState = completed.state
                consumeQueue(slot, ops, 0, receipt?.revision)
                live.stats = structuredClone(completed.state.stats)
                live.contextAwareness.lastManagementTimestamp = Date.now()
                markPersistPending(live, "overflow-queue-apply")
                return {}
            } catch (error) {
                if (!alive()) return {}
                if (!(error instanceof FloorQueueDeferred)) failure = { error: String(error), scope }
                logger.debug("ICM floor zero-result retained", { error: String(error) })
                commit = undefined
            }
        }
        const batches = [commit, fallback].filter((batch): batch is OfferedBatch => !!batch)
        if (!batches.length && !failure) return {}
        const s = state(slot)
        const causal = s.offers.filter((offer) => offer.mode === "late" && input.mode === "prepare")
        s.offers = [...causal,
            { mode: input.mode, base, tail: input.tailSeq, assistantMessageID: data.assistantMessageID, attempt: data.attempt, ops, batches, failure }].slice(-2)
        if (!causal.length) s.facts = undefined
        logger.debug("ICM floor planned", { elapsedMs: clock() - start, tier0: !!compiled, hides: plan?.records.length ?? 0 })
        return { ...(commit ? { commit: commit.batch } : {}), ...(fallback ? { fallback: fallback.batch } : {}) }
    }
    /** The receipt proof observe adopts on: Core commits in `view` that are exactly a pending offer's own batch
     * (own author/tail/delta, its records born at that revision and nothing else, its fresh retirements stamped
     * there by the owner and no other owner retirement). */
    const ownMatches = (pending: readonly Offer[], view: View, revision: number) =>
        pending.flatMap((offer) => offer.batches.flatMap((batch) => view.commits.flatMap((commit) => {
            if (commit.revision <= offer.base || commit.revision > revision || commit.authorKind !== "preparation" || commit.authorSeq !== offer.tail || !equal(commit.delta, batch.batch.delta)) return []
            const born = view.records.filter((r) => r.createdSeq === commit.revision), ids = new Set(batch.batch.records.map((r) => r.id))
            if (born.length !== ids.size || born.some((r) => !ids.has(r.id))) return []
            if (batch.freshRetire.some((id) => { const stamp = view.records.find((r) => r.id === id)?.retired; return stamp?.reason !== "owner" || stamp.rev !== commit.revision })) return []
            if (!ids.size && !batch.freshRetire.length) return []
            if (view.records.some((r) => r.retired?.reason === "owner" && r.retired.rev === commit.revision && !batch.batch.retire?.includes(r.id))) return []
            return [{ offer, batch, commit }]
        })))
    const observe = async (sessionID: string, revision: number) => {
        const slot = getSlot(sessionID), s = state(slot), offers = s.offers
        assertIcmReady(options.context, sessionID, slot)
        // A failed local attempt is not an accepted product. Settle it only while its
        // original policy/phase/plan still owns it, before any post-floor suffix runs.
        for (const offer of offers) if (offer.failure && !offer.failure.settled) {
            offer.failure.settled = true
            const live = policy(slot), scope = failureScope(live)
            if (!offer.failure.scope.every((value, index) => value === scope[index])) continue
            settleFailedManagementAttempt(live, logger, { stage: "overflow-commit", error: offer.failure.error,
                attempted: offer.ops.map((op) => op.seq) })
            s.failedRow = offer.assistantMessageID
            logger.warn("Overflow queue auto-apply failed — withholding instead; queue retained", {
                opCount: offer.ops.length, error: offer.failure.error })
        }
        const head = () => Math.max(slot.latestViewRevision ?? 0, slot.accounting?.expectedRevision ?? 0)
        const guard = (known: number) => () => getSlot(sessionID) === slot && (options.state ? state(slot) : slot.floor) === s && s.offers === offers && head() === known
        const known = head(), pending = offers.filter((o) => o.base < revision && o.batches.every((b) => b.accepted === undefined))
        if (!pending.length) { assertIcmReady(options.context, sessionID, slot); return guard(known) }
        // A previously observed OWN acceptance can prove normalization absent. Otherwise
        // reserve before reading its receipt: Core may stop waiting without cancelling us.
        const knownClean = slot.accounting && slot.accounting.expectedRevision >= revision && pending.every((offer) =>
            offer.batches.some((batch) => [...slot.accounting!.commits.values()].some((commit) =>
                commit.revision > offer.base && commit.revision <= revision && !commit.deltaStale &&
                commit.authorSeq === offer.tail && equal(commit.delta, batch.batch.delta))))
        const operation = knownClean && !icmApplication(slot) ? undefined : beginIcmApplication(options.context, sessionID, slot, true)
        let unsettled = false
        try {
        const cached = options.metadata?.(slot)
        const view = cached && cached.revision >= Math.max(revision, known) ? cached : await options.context.view(sessionID as any, { presented: false, since: Math.min(...pending.map((o) => o.base)) })
        if (!guard(known)() || view.revision < known) return
        // CP-ctx-103 R5 (review r4 item 3): a receipt read of another lifetime installs nothing on this entry: the head's
        // state names the conversation (`writerSessionID`), not the tenure.
        if (!sameLifetime(slot.accounting, view)) { refuseLifetime(options.context, sessionID as any, slot.policy); throw new Error(ICM_NOT_MANAGING) }
        const matches = ownMatches(pending, view, revision)
        for (const match of matches.sort((a, b) => a.commit.revision - b.commit.revision)) {
            if (matches.filter((other) => other.commit.revision === match.commit.revision).length !== 1) continue
            const { offer, batch, commit } = match, live = policy(slot)
            let settlement: Awaited<ReturnType<typeof settleIcmV2Normalization<Awaited<ReturnType<Accounting["revalue"]>>>>> | undefined
            let actual: Awaited<ReturnType<Accounting["revalue"]>> | undefined
            if (commit.normalized?.length) {
                if (!operation) throw new Error("ICM normalization contradicted an accepted clean receipt")
                unsettled = true
                if (view.records.some((r) => r.createdSeq > commit.revision || (r.retired?.rev ?? 0) > commit.revision))
                    throw new Error("ICM normalized floor has newer presentation; installation requires reconciliation")
                settlement = await settleIcmV2Normalization(options.context, sessionID as any, {
                    view, revision: commit.revision, author: { kind: "preparation" }, operation,
                    revalue: (basis, accepted) => options.revalue(sessionID, basis, accepted),
                })
                actual = settlement.value
                operation.check(); if (!guard(known)()) return
                unsettled = false
            }
            batch.accepted = commit.revision
            const installable = (!!actual || !commit.deltaStale) && !view.records.some((record) => record.createdSeq > commit.revision || (record.retired?.rev ?? 0) > commit.revision)
            options.observeCommit(sessionID, { ...batch.batch, author: { kind: "preparation" } }, { ok: true, revision: commit.revision,
                normalized: commit.normalized, closure: view.records.filter((r) => r.retired?.reason === "closure" && r.retired.rev === commit.revision).map((r) => r.id) }, commit.authorSeq,
                 new Map(batch.batch.records.flatMap((r) => r.kind === "carrier" ? [[r.id, view.records.find((v) => v.id === r.id)?.anchorSeq!]] : [])))
            if (actual && settlement) {
                if (settlement.receipt) options.observeCommit(sessionID, { base: settlement.base, records: [], author: { kind: "preparation" },
                    state: encodeIcmV2StateForSession(sessionID as any, actual.state), delta: { correctsRevision: commit.revision, value: actual.delta } },
                settlement.receipt, commit.authorSeq)
                slot.latestViewRevision = settlement.head
            }
            if (batch.products) {
                consumeQueue(slot, offer.ops, batch.appliedCount, commit.revision)
                // A degrade is a capability loss once its batch is accepted, as at v1's install;
                // the request driver drains it into the operator warning.
                if (batch.degraded) live.pendingDegradeWarnings += batch.degraded
                if (installable && actual?.effects.acceptedProducts) {
                    Object.assign(live, actual.effects.acceptedProducts); live.stats = structuredClone(actual.state.stats)
                } else if (installable) { live.outputAuthority = batch.products.graph; live.manage.regionRevisions = batch.products.regions
                    for (const [key, delta] of Object.entries(batch.stats)) (live.stats as any)[key] = Math.max(0, (live.stats as any)[key] + delta) }
            }
            // Cost fix D3 P1: the floor's actual acceptance, under the current-entry guard checked after the receipt
            // read. The receiver advances the restore selection only when every record change since its proof is
            // this commit's own; `applied` then keeps that proof for this revision alone.
            if (options.ownWithholding && floorBatchWithholdingOnly(batch, commit, view))
                options.ownWithholding(sessionID, commit.revision, view, { created: new Set(batch.batch.records.map((record) => record.id)),
                    retired: new Set(batch.batch.retire ?? []), records: batch.batch.records },
                    { assistantMessageID: offer.assistantMessageID, attempt: offer.attempt })
            if ((batch.appliedCount ?? 0) > 0 && options.queueApplied) try {
                options.queueApplied(sessionID, commit.revision, view, { records: batch.batch.records, retire: batch.batch.retire ?? [],
                    supersede: batch.batch.supersede ?? [], normalized: !!commit.normalized?.length,
                    closure: view.records.filter((r) => r.retired?.reason === "closure" && r.retired.rev === commit.revision).map((r) => r.id) })
            } catch {}
            options.applied(sessionID as any, batch.plan, commit.revision)
            options.adoptFloor(sessionID, installable ? actual?.effects.acceptedInstallation ?? batch.installation : undefined, actual?.delta ?? commit.delta, commit.revision)
            if (batch.products) {
                live.contextAwareness.lastManagementTimestamp = Date.now()
                if (batch.evidence && qualifiesForCapacityEvidence(batch.evidence, batch.appliedCount ?? 0)) live.capacityManagementOccurred = true
                // Only reset settlement can close at this boundary. Ordinary overflow application
                // never arms execute's auto-close latch. A newly staged tail defers settlement.
                const completesReset = !!batch.evidence && installable && live.resetActive && !live.stagedOps.length &&
                    qualifiesForResetCompletion(batch.evidence, batch.appliedCount ?? 0,
                        postApplyThresholdPct(live, batch.queuePostTokens ?? null), batch.queuePostTokens)
                if (completesReset) {
                    completeAppliedReset(live, Date.now())
                    if (batch.batch.records.some((record) => (record.meta as any)?.kind === "withholding"))
                        enterOverflowPhase(live, live.contextAwareness.lastTokenCount, logger)
                }
                // CP-ctx-094 C-4: where Core normalized the commit, the directive reports what the ACCEPTED queue
                // recovered (`acceptedQueueRecovered`), which can differ in sign from the proposal's. Never the whole
                // revision's figure, which counts withholding too. Where it is unknown, the directive states no figure.
                if (batch.queueApplied) batch.queueApplied = { ...batch.queueApplied, completedReset: completesReset,
                    ...(actual ? { totalDelta: acceptedQueueRecovered(actual.effects.acceptedQueueCredited) } : {}) }
                markPersistPending(live, "overflow-queue-apply")
            }
            live.overflowEventThisStep = true
            live.overflowQueueAppliedThisStep = batch.queueApplied
            if (view.state) { const stored = actual?.state ?? decodeIcmV2State(view.state); if (stored.writerSessionID === sessionID) slot.ownerState = stored }
            s.facts = { revisions: [...s.facts?.revisions ?? [], commit.revision], recordIDs: [...s.facts?.recordIDs ?? [], ...batch.batch.records.map((r) => r.id)],
                retiredIDs: [...s.facts?.retiredIDs ?? [], ...batch.batch.retire ?? []],
                acceptedReceipts: [...s.facts?.acceptedReceipts ?? [], { mode: offer.mode, assistantMessageID: offer.assistantMessageID,
                    attempt: offer.attempt, revision: commit.revision, recordIDs: batch.batch.records.map((r) => r.id),
                    retiredIDs: [...batch.batch.retire ?? []], tier0Applied: (batch.appliedCount ?? 0) > 0, tier0Failed: !!offer.failure, queueApplied: batch.queueApplied,
                    census: batch.census }].slice(-2) }
        }
        slot.latestViewRevision = Math.max(slot.latestViewRevision ?? 0, view.revision)
        return guard(head())
        } finally {
            if (operation) {
                if (unsettled && getSlot(sessionID) === slot) operation.suspend()
                else operation.finish()
            }
        }
    }
    const preRender: OwnerHooks["preRender"] = async (facts) => { await observe(facts.sessionID, facts.revision) }
    const prepared: OwnerHooks["prepared"] = async (input) => {
        // Core reported this request prepared: recorded at entry, before any await (latefig review F1), so a prepared whose
        // receipt observation is deferred behind ICM's own application or outlives Core's wait still names its request for
        // `ownLateFigure`. Calls arrive in request order and nothing later writes it, so no older continuation overwrites a
        // newer request; a stale value can only fail the tuple match (no substitution), never admit another request's figure.
        state(getSlot(input.sessionID)).prepared = { assistantMessageID: input.assistantMessageID, attempt: input.attempt, revision: input.revision }
        const current = await observe(input.sessionID, input.revision)
        if (!current?.()) return
        const slot = getSlot(input.sessionID), s = state(slot)
        const frame = options.getFrame(input.sessionID)
        if (s.facts && frame?.assistantMessageID === input.assistantMessageID && frame.attempt === input.attempt && frame.revision === input.revision)
            s.facts = { ...s.facts, figure: frame.figure, assistantMessageID: frame.assistantMessageID, attempt: frame.attempt }
        s.offers = []
    }
    return { floor, preRender, prepared, facts: (sessionID: string) => state(getSlot(sessionID)).facts,
        failedRow: (sessionID: string) => state(getSlot(sessionID)).failedRow }
}
