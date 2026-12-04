import type { Session } from "@opencode/schema/session"
import type { PluginConfig } from "../../config"

import type { Logger } from "../../logger"
import type { OrdinaryCounterRegistry } from "../../accounting/ordinary-body-counter"
import { ordinaryBodyCounterDescriptorsEqual } from "../../accounting/ordinary-body-counter"
import { activeOrdinaryCounter, prepareOrdinaryDependencies, unwrapCounter } from "../../state/ordinary-accounting"
import { buildOrdinaryCounterEpoch } from "../../state/ordinary-counter-epoch"
import { cloneStateForValuation } from "../../tools/projection-queue-valuation"
import { computeReconciliation } from "../../messages/sync"
import { applyContextUsageTransition } from "../../hooks"
import { applyManagement } from "../../messages/apply-management"
import { sealMessagesForIndex } from "../../messages/active-representation"
import { bindCapacity, readingCount, sameAccountingPresentation } from "./accounting-facts"
import { currencyEvidence, readAccountingReading } from "./accounting"
import { mapRows, type StoredRow } from "./evidence"
import { loadContextRuntime } from "./capability"
import { enrollmentReading, loadIcmV2State } from "./loaded-state"
import { applyPolicyHistory, enrollColdPolicy, resetCompactedPolicy, restorePolicyHistory, restoreSavedCurrency } from "./lifecycle"
import { readPolicyRecordGraph, readRecordHistory, policyRecords } from "./records/read"
import { CorePreInstallRefusal } from "./records/errors"
import { suppressedBlocks, type AppliedCallSelection, type SelectAppliedCalls } from "./applied-call-policy"
import type { ContextDomain, PreRenderFacts, View } from "./owner-contract"
import type { IcmV2OwnerSession } from "./owner"
import { observeReadingCurrency, readingCurrencyIdentity } from "../../state/reading-provenance"
import { isAtOrBeforeAnchor } from "../../state/post-management-baseline"
import { forkRegionCensus } from "./fork-regions"
import { beginIcmApplication, type IcmV2Application } from "./state-commit"
import { readHandoverBoundary, scopeToHandover, scopeHandoverBodies } from "./handover"
import { attemptMissed, createMissLedger, type MissLedger, type RowSource } from "./row-index"
import { coldDecodeKey, coldDecodeShareEnabled, offeredColdDecode, type ColdDecodeOffer } from "./cold-decode"

/** Controlled missing/obsolete preparation evidence, never a successful empty selection. */
export class IcmV2RestoreSelectionRefusal extends CorePreInstallRefusal {
    constructor(detail: string) {
        super(detail)
        this.name = "IcmV2RestoreSelectionRefusal"
    }
}

type Options = {
    context: ContextDomain
    config: PluginConfig
    logger: Logger
    ordinaryCounters: OrdinaryCounterRegistry
    getSlot: (id: Session.ID) => IcmV2OwnerSession | undefined
    /** settled: a fork child's R-83 census found nothing left to retire or establish. */
    prepareRecords?: (facts: PreRenderFacts, view: View, current: () => void, operation: IcmV2Application) =>
        Promise<{ view: View; settled: boolean }>
    /** Cost fix S2: the stored-row index; the record branch hydrates only the rows it can read. */
    rows?: RowSource
    /** Cost fix D2: a COLD derive's one full raw read, made so the lifecycle restore that follows can reuse it
     * (driver-services shares it, brought current through S14). Absent: read through `context.bodies`. */
    coldFullRead?: (sessionID: Session.ID) => Promise<readonly unknown[]>
    /** Gap Phase 2 G4-A: a cold derive's private clones of its decoded products, offered to the lifecycle restore
     * that follows in the same cold preparation (cold-decode.ts). */
    coldDecoded?: (sessionID: Session.ID, offer: ColdDecodeOffer) => void
}
const unconfirmed = (launches: ReadonlyMap<string, unknown>) => {
    for (const launch of launches.values()) if (launch === null) return true
    return false
}
const tuple = (facts: PreRenderFacts) => JSON.stringify([facts.agent, facts.model.providerID, facts.model.id, facts.apiModelID])
const RECORDS_CURRENT = Symbol("records-current")
/** CP-ctx-096: what ICM's own deliberate application (`execute-management`, or the operator's sweep) hands the
 * restore selection at its live installation. */
export interface OwnApplicationTransition {
    /** The tool read's view: the CAS base Core applied the batch at, with its rows (for their sequence numbers). */
    readonly view: { readonly revision: number; readonly records: readonly OwnApplicationRecord[]
        readonly rows: readonly { readonly id: string; readonly seq: number }[] }
    readonly base: number
    /** The revision Core accepted the batch at. */
    readonly revision: number
    /** The operator's sweep (its own installer, `acceptedProducts`), not `execute-management`. */
    readonly operator?: boolean
    /** Core normalized the batch (R81) or a correction followed it: the accepted records are not the proposal's. */
    readonly normalized: boolean
    /** The batch's new records and its supersession edges, as compiled and accepted. */
    readonly records: readonly OwnApplicationNewRecord[]
    readonly supersede: readonly { readonly by: string; readonly ids: readonly string[] }[]
    /** The records the batch named for retirement, and every retirement Core reports for it (its closure). */
    readonly retire: readonly string[]
    readonly closure: readonly string[]
    /** Block suppression of the application's own after-render (its valuation); absent when it was not valued. */
    readonly suppressed?: ReadonlySet<number>
    /** execute-management's count of queued operations that applied (CP-ctx-099 r3 M03); absent for the sweep. */
    readonly opCount?: number
}
type OwnApplicationRecord = { readonly id: string; readonly kind?: string; readonly createdSeq: number; readonly retired?: { readonly rev: number }
    readonly supersedes?: readonly string[]; readonly targets?: readonly string[]; readonly meta?: unknown; readonly record?: unknown }
/** A record as the compiler wrote it (a Core record body): its kind, and where it lands. */
type OwnApplicationNewRecord = { readonly id: string; readonly kind?: string; readonly meta?: unknown
    readonly intervals?: readonly { readonly lo: number; readonly hi: number }[]; readonly anchor?: string
    readonly target?: { readonly messageID?: string }; readonly carrier?: string }
let ownApplicationAdvanceOff = false
/** Test-only: turn CP-ctx-096 off, so a test can compare the advanced proof with the full derive it replaces. */
export function setOwnApplicationAdvanceForTests(enabled: boolean): void {
    if (process.env.ICM_TEST_RAW_FREEZE !== "1") throw new Error("setOwnApplicationAdvanceForTests is test-only")
    ownApplicationAdvanceOff = !enabled
}
/** CP-ctx-102: test-only switch for `quiet`'s exact-identity proof, so a suite can show the path it changes (the
 * calibration arm). Off, `quiet` proves with the API/null pair alone, as before this CP. */
let quietExactProofOff = false
export function setQuietExactProofForTests(enabled: boolean): void {
    if (process.env.ICM_TEST_RAW_FREEZE !== "1") throw new Error("setQuietExactProofForTests is test-only")
    quietExactProofOff = !enabled
}
/** Test-only observation of each restore selection's path and of each selection a consumer took (CP-ctx-096 r2). */
export interface RestoreSelectionTestObserver {
    path?(sessionID: Session.ID, facts: PreRenderFacts, path: "quiet" | "records-current" | "full"): void
    selected?(sessionID: Session.ID, facts: PreRenderFacts, value: AppliedCallSelection): void
}
let testObserver: RestoreSelectionTestObserver | undefined
export function setRestoreSelectionObserverForTests(observer: RestoreSelectionTestObserver | undefined): void {
    if (process.env.ICM_TEST_RAW_FREEZE !== "1") throw new Error("setRestoreSelectionObserverForTests is test-only")
    testObserver = observer
}
/** Records the restore selection's record branch does not decode into its graph: a `replace` whose ICM metadata is
 * applied-call (routed out of the record graph to applied inputs, records/read.ts) or withholding (a recoverable
 * output replacement that enters neither the counter nor block suppression, cost fix D3 P1). The record's shape is
 * part of the test: the decoder reads an `omit` or carrier as topology whatever its metadata says. ICM's producers
 * write these two kinds only as `replace` records. */
const unreadShape = (kind: unknown, meta: unknown) => {
    const tag = (meta as { kind?: unknown } | undefined)?.kind
    return kind === "replace" && (tag === "applied-call" || tag === "withholding")
}
const unreadKind = (entry: OwnApplicationRecord | undefined) => {
    if (!entry) return false
    const body = entry.record as { kind?: unknown; meta?: unknown } | undefined
    return unreadShape(entry.kind ?? body?.kind, entry.meta ?? body?.meta)
}
type Span = readonly [number, number]
/** The rows a record lands on, as sequence ranges; undefined when they cannot be resolved (treated as shared). An
 * existing exact carrier's footprint includes its direct selection: the decoder certifies an old compression against
 * every live omission of a row it selected (records/read.ts, R81b), so an omission of such a row changes its readback. */
function footprint(kind: unknown, body: OwnApplicationNewRecord | undefined, meta: unknown, targets: readonly string[] | undefined,
    seqOf: (id: string | undefined) => number | undefined, fresh: boolean): Span[] | undefined {
    const spans: Span[] = []
    if (kind === "omit") {
        for (const item of body?.intervals ?? []) spans.push([item.lo, item.hi])
        return spans.length ? spans : undefined
    }
    if (kind === "carrier") {
        const anchor = seqOf(body?.anchor)
        if (anchor === undefined) return undefined
        spans.push([anchor, anchor])
        for (const item of ((meta as { direct?: unknown } | undefined)?.direct as [number, number][] | undefined) ?? []) spans.push([item[0], item[1]])
        return spans
    }
    // A new block removal targets an existing block: shared by construction. An existing one lands on that block,
    // whose own footprint is already counted.
    if (kind === "hideCarrier") return fresh ? undefined : []
    const ids = fresh ? [body?.target?.messageID] : targets ?? []
    if (!ids.length) return undefined
    for (const id of ids) {
        const at = seqOf(id)
        if (at === undefined) return undefined
        spans.push([at, at])
    }
    return spans
}
/** CP-ctx-096: why the warm proof an own deliberate application held at its acceptance cannot move to the accepted
 * revision, or undefined when it can. The proof may move only for an ADDITIVE application: the records at `revision`
 * are provably the proved ones plus this batch's new records, minus only records the selection never reads, and no
 * supersession or retirement touches a record it reads. Block suppression must be empty in the live state's last
 * render and in the application's own after-render. The counter, the reading, the saved state and the serving
 * population are not claimed here: the first preparation after an advance re-establishes them through `derive`'s
 * records-current arm. Pure; the caller logs. */
export function ownApplicationDecline(
    proof: { readonly presentation: number; readonly revision: number } | undefined,
    slot: { readonly latestViewRevision?: number | null; readonly policy?: { readonly renderSuppressedBlockIds: ReadonlySet<number> } | null } | undefined,
    transition: OwnApplicationTransition,
): string | undefined {
    if (!slot || !proof) return "no warm proof"
    if (proof.revision !== transition.revision) return "another application"
    // The sweep installs through `acceptedProducts`, not the explicit installer this argument was checked against.
    if (transition.operator) return "operator"
    // Advance only from the commit Core accepted: a normalized batch's records are Core's, not ICM's proposal.
    if (transition.normalized) return "normalized"
    // Core applied the batch at the read's revision (its CAS), so the records at `revision` are the read's plus this
    // batch; a later ICM write moves the slot's view revision.
    if (transition.base !== transition.view.revision) return "base"
    if (slot.latestViewRevision !== transition.revision) return "overtaken"
    // Nothing but ICM's own observed writes since the proof: every record the read saw was created and retired no
    // later than the proved record revision.
    const proved = proof.presentation
    if (transition.view.records.some((record) => record.createdSeq > proved || (record.retired && record.retired.rev > proved)))
        return "unobserved record change"
    // Retirement: every record the batch names or Core's closure reports is one the selection never reads, and none
    // masks a record it reads (retiring a superseder unmasks its predecessors).
    const byID = new Map(transition.view.records.map((record) => [record.id, record]))
    for (const ref of new Set([...transition.retire, ...transition.closure])) {
        const entry = byID.get(ref)
        if (!unreadKind(entry) || (entry!.supersedes ?? []).some((older) => !unreadKind(byID.get(older)))) return "retirement"
    }
    // Supersession: a new edge masks a record; only edges among records the selection never reads are inert.
    const created = new Map(transition.records.map((record) => [record.id, record]))
    for (const edge of transition.supersede) {
        const by = created.get(edge.by)
        if (!by || !unreadShape(by.kind, by.meta) || edge.ids.some((older) => !unreadKind(byID.get(older)))) return "supersession"
    }
    // Raw dependence (review r3 #1): a region record's decode re-classifies the transcript's async callbacks
    // (records/read.ts readRecordHistory), so a callback arriving at the same context revision can change or refuse it
    // with no record written. Decline when any record the selection reads, in the read or in the batch, is one.
    const region = (meta: unknown) => !!(meta as { region?: unknown } | undefined)?.region
    if (transition.view.records.some((entry) => !unreadKind(entry) && region(entry.meta ?? (entry.record as { meta?: unknown } | undefined)?.meta)) ||
        transition.records.some((record) => !unreadShape(record.kind, record.meta) && region(record.meta)))
        return "region records"
    // Shared rows: the decoder relates records through the rows they land on (an omission of a row an older compression
    // selected changes that compression's readback, records/read.ts R81b). A new record the selection reads must land
    // on no row any existing record it reads lands on, retired ones included (the history decode certifies those too).
    const seqs = new Map(transition.view.rows.map((row) => [row.id, row.seq]))
    const seqOf = (id: string | undefined) => id === undefined ? undefined : seqs.get(id)
    const taken: Span[] = []
    for (const entry of transition.view.records) {
        if (unreadKind(entry)) continue
        const body = entry.record as OwnApplicationNewRecord | undefined
        const spans = footprint(entry.kind ?? body?.kind, body, entry.meta ?? body?.meta, entry.targets, seqOf, false)
        if (!spans) return "shared rows"
        taken.push(...spans)
    }
    for (const record of transition.records) {
        if (unreadShape(record.kind, record.meta)) continue
        const spans = footprint(record.kind, record, record.meta, undefined, seqOf, true)
        if (!spans || spans.some(([lo, hi]) => taken.some(([a, b]) => a <= hi && lo <= b))) return "shared rows"
    }
    // Block suppression: the live state's last render and the application's after-render both suppress nothing, so
    // the live set equals the derive's. A nonempty set (none logged on daily v2) derives.
    if (!transition.suppressed) return "unvalued"
    if (transition.suppressed.size || !slot.policy || slot.policy.renderSuppressedBlockIds.size) return "suppression"
    return undefined
}
/** S2 demand: blocks a staged operation removes or supersedes. */
function stagedBlocks(slot: IcmV2OwnerSession | undefined): ReadonlySet<number> | undefined {
    const ops = slot?.policy?.stagedOps
    if (!ops?.length) return undefined
    const ids = new Set<number>()
    for (const op of ops) {
        if ("blocks" in op && Array.isArray(op.blocks)) for (const block of op.blocks) ids.add(block.blockId)
        if ("consumedBlockIds" in op && Array.isArray(op.consumedBlockIds)) for (const id of op.consumedBlockIds) ids.add(id)
    }
    return ids
}
const noJournal = () => ({ changes: [], postReadingOutputGrowth: 0, postReadingRegionGrowth: 0,
    compressionUndoGrowth: 0, restoredOutputGrowth: 0 })

/** An executable registry counter, not sessionBoundCounter's closure over the read-model.
 * Retaining the latter would inadvertently retain its graph and raw policy state. */
function selection(state: NonNullable<IcmV2OwnerSession["policy"]>): AppliedCallSelection {
    const counter = unwrapCounter(activeOrdinaryCounter(state))
    return { counter: { kind: counter.profileId, count: (text) => counter.count(text),
        countBatch: (texts) => counter.countBatch(texts) }, suppressed: suppressedBlocks(state) }
}

/** No owner, publication, getter alias, writer, phase clock or retained raw material. The
 * local state is a read-model for the SAME public M1b and v1 kernels the real owner uses. */
async function derive(options: Options, facts: PreRenderFacts, warm: IcmV2OwnerSession | undefined,
    current: () => void, preparedView?: View, recordsCurrent = false, index = true,
    trace?: { path?: "records-current" | "full"; resetOwed?: boolean }): Promise<AppliedCallSelection> {
    const { context, config, logger } = options
    const latest = preparedView ?? await context.view(facts.sessionID, { presented: false, boundary: "latest", bodies: true })
    current()
    const loaded = await loadIcmV2State(context, facts.sessionID, latest)
    current()
    // CP-ctx-102: whether this derive's state is the warm clone with no compaction reset, for the proof it leaves.
    if (trace) trace.resetOwed = loaded.resetOwed
    if (loaded.normalizations.length) throw new IcmV2RestoreSelectionRefusal("ICM normalization must settle before restoring applied-call inputs")
    const state = warm?.policy ? cloneStateForValuation(warm.policy) : restorePolicyHistory(loaded.state, facts.sessionID)
    if (warm?.policy) {
        state.stats = structuredClone(state.stats)
        state.requestContext = { ...state.requestContext }
        state.countedProfileIds = new Set(state.countedProfileIds)
        state.countedProjectionBasisIds = new Set(state.countedProjectionBasisIds)
        state.ordinaryRequestObservations = new Map(state.ordinaryRequestObservations)
        applyPolicyHistory(state, loaded.state, warm.ownerState)
    }
    if (loaded.resetOwed) resetCompactedPolicy(state)
    state.ordinaryCounters = options.ordinaryCounters
    // R-92: a cold read-model restores the saved binding and epoch as the live entry does
    // (driver-services reader.restore), so its currency cannot differ from the real owner's.
    if (!warm?.policy) {
        await restoreSavedCurrency(state, loaded.state, facts.sessionID)
        current()
    }
    state.agentName = facts.agent
    state.modelLimitsFor = { providerId: facts.model.providerID, modelId: facts.model.id, apiModelId: facts.apiModelID }
    state.replayedRequestModel = { providerID: facts.model.providerID, modelID: facts.model.id }
    Object.assign(state.requestContext, { sessionID: facts.sessionID, servingModel: state.replayedRequestModel,
        requestOnly: facts.notices.requestOnly })
    bindCapacity(state, facts.capacity)
    // F-1: this unpublished read-model is built before the owner enrolls; a warm one is the owner's clone.
    const policy = enrollColdPolicy(state, config.contextAwareness, facts)
    // S2: when the record branch below will run on a session that already has a published stored-row
    // index, its serving view comes from that index's warm action read. Cold fix: restore selection never
    // STARTS a build (a cold first request reads in full, as before S2); the index is built lazily, by the
    // session's first management-state action.
    const recordsKnown = recordsCurrent && !!warm?.policy && !loaded.resetOwed && latest.revision === facts.revision
    // F6 (R-87): a declined index action reuses the serving view the index already read for it (every
    // view it reads here is at `facts.model`), so a decline spends no third metadata head.
    let indexView: View | undefined
    // Recheck SH4: `index` is false on the one full-fresh retry after a miss, so the retry never hydrates.
    const hydrated = index && latest.records.length && !recordsKnown && options.rows?.published(facts.sessionID)
        ? await options.rows.hydrate({ sessionID: facts.sessionID,
            view: async (boundary) => context.view(facts.sessionID, { presented: false, boundary: boundary as PreRenderFacts["model"], bodies: true }),
            select: () => facts.model, demand: { prepared: warm?.preparedPopulation?.intervals, stagedBlockIds: stagedBlocks(warm) },
            check: current, onView: (seen) => { indexView = seen } })
        : undefined
    let view = hydrated?.view ?? indexView ?? await context.view(facts.sessionID, { presented: false, boundary: facts.model, bodies: true })
    // One full, unscoped raw read per attempt, taken lazily: the continuity domain and the full record branch share
    // it, and it is never read before the selected reading is fixed.
    let fullBodies: Promise<readonly unknown[]> | undefined
    // Cost fix D2: on a cold derive (no warm slot) the read is shared with the lifecycle restore that follows it.
    const fullRead = () => fullBodies ??= (!warm && options.coldFullRead ? options.coldFullRead(facts.sessionID)
        : context.bodies(facts.sessionID, undefined, { presented: false })).then((bodies) => { current(); return bodies })
    current()
    if (view.revision !== latest.revision || view.enrolledSeq !== latest.enrolledSeq)
        throw new IcmV2RestoreSelectionRefusal("ICM restore selection's Core revision/enrollment moved during its read")
    const handover = await readHandoverBoundary(context, facts.sessionID, view)
    // Bodies are paired against the UNSCOPED rows they were read with (as policy-view.ts does): the
    // scoped view has already dropped Q-AT notes, so it can no longer name their bodies.
    const unscoped = view
    view = scopeToHandover(view, handover)
    if (!view.population) throw new IcmV2RestoreSelectionRefusal("ICM restore selection requires the serving Core population")
    const admitted = enrollmentReading(view, facts.reading)
    const reading = admitted && admitted.seq >= view.population.boundary && !view.population.skipped.includes(admitted.seq)
        ? admitted : undefined
    const selected = await readAccountingReading(context, facts.sessionID, reading)
    current()
    if (reading && readingCount(reading) > 0 && !selected)
        throw new IcmV2RestoreSelectionRefusal("ICM restore selection could not corroborate its current reading row")
    await prepareOrdinaryDependencies(state, selected)
    current()
    const baseline = state.contextAwareness.postManagementBaseline
    if (selected && (!baseline?.active || !isAtOrBeforeAnchor(selected.info.id,
        selected.info.time?.created ?? 0, baseline.anchorMessageId, baseline.anchorCreatedAt))) {
        // The actual ordinary kernel, with M2a's defer/no-journal contract. Only the
        // unpublished read-model receives this transition; no live clock or grant changes.
        // F3: the restart-continuity guard reads the stored readings since the saved one (`currencyEvidence`).
        // Its domain is the fresh index, or this attempt's one full raw read, taken now (after the selected
        // reading was fixed) and shared with the record branch below (recheck 3 R1 and D1).
        const currency = observeReadingCurrency(state, await currencyEvidence(context, facts.sessionID, state, selected, options.rows,
            fullRead), selected)
        current()
        if (!currency) throw new IcmV2RestoreSelectionRefusal("ICM restore selection's reading currency is unestablished")
        logger.debug("ICM restore selection reading currency", { apiModelId: currency.identity.apiModelId, epoch: currency.epoch, indexed: !!hydrated,
            mode: policy.configuredMode })
        const limit = state.modelContextLimit
        state.modelContextLimit ??= Infinity
        try {
            const result = computeReconciliation({ state, config: { ...config,
                contextAwareness: { ...config.contextAwareness, enabled: true } }, policy, messages: [selected.message],
                compressionOmittedMessageIds: new Set(), isNewTurn: false, deferPhasePolicy: true,
                resumeUnestablished: state.accumulationNeedsDerive, accumulate: config.contextAwareness.enabled,
                selectedReading: selected, ordinaryCurrency: currency, journalReconciliation: noJournal })
            if (!result.readingUsable)
                throw new IcmV2RestoreSelectionRefusal("ICM restore selection could not establish the ordinary kernel's currency")
            applyContextUsageTransition(state, result.transition)
        } finally { state.modelContextLimit = limit }
    }
    // A complete zero-record census proves an empty product graph. On that arm
    // the read-model's initial empty suppression list is established, not a fallback;
    // there is no reason to pull full history just to render an observed empty graph.
    // Cost fix D5: when `quiet` proved the warm slot has already observed these exact records
    // (same tuple, accounting presentation and record revision) and only the reading's counter or
    // identity must be re-established, the warm graph and its suppression are current. The record
    // branch below would rebuild the same suppression from full history (O(stored) per request,
    // twice after a re-enrollment), so it is skipped. A reset owed by the load still rebuilds.
    // The record branch is one detached attempt on the indexed rows; a miss re-runs it on the full read.
    const recordBranch = async (bodies: readonly unknown[], ledger?: MissLedger) => {
        const companions = loaded.state.importedCompanions.filter((seq) => handover === null || seq >= handover)
        const mapped = mapRows(facts.sessionID, scopeHandoverBodies(unscoped, bodies as readonly StoredRow[], handover) as unknown as readonly StoredRow[], view.rows,
            companions, { ledger })
        sealMessagesForIndex(mapped.messages) // S3a: the history and population decodes share one raw index
        const foreign = forkRegionCensus(view, warm?.forkRegionLaunches, mapped).orphaned
        const readable = foreign.size ? { ...view, records: view.records.filter((entry) => !foreign.has(entry.id)) } : view
        // Historical decoding and the population projection remain M1b's; no new codec. The history
        // decode is not a duplicate (necessity R4, disproved): it is the cold path's own historical
        // D/O certification, without which a retired summary hide would render a legacy projection
        // the history cannot certify (host-v2-suppression-producer).
        const entries = policyRecords(view, await loadContextRuntime()).filter((entry) => !foreign.has(entry.id))
        const decodeStart = performance.now()
        const history = readRecordHistory(readable, mapped, loaded.state.blockLabelHighWater)
        const historyMs = performance.now() - decodeStart
        const graph = readPolicyRecordGraph(readable, mapped, loaded.state.blockLabelHighWater, entries)
        const graphMs = performance.now() - decodeStart - historyMs
        // Gap Phase 2 G4-A: on a cold derive whose rows are D2's shared full read, offer the lifecycle restore that
        // follows private clones of both products, taken now, before this read-model installs or renders over them.
        // Review c747e685 F1: the offer is optional. A failure to copy, key or hand it over (never the decodes above,
        // which already succeeded) discards it; this derive and the restore continue as before G4-A.
        if (!ledger && !warm && options.coldFullRead && options.coldDecoded && coldDecodeShareEnabled()) {
            try {
                const cloneStart = performance.now()
                const products = structuredClone({ graph, history })
                options.coldDecoded(facts.sessionID, offeredColdDecode({ graph, history }, { raw: bodies, key: coldDecodeKey(readable, handover, companions,
                    loaded.state.blockLabelHighWater, entries, readable.records), graph: products.graph, history: products.history,
                    decodeMs: { graph: graphMs, history: historyMs }, cloneMs: performance.now() - cloneStart }))
            } catch (error) {
                options.logger.forSession(facts.sessionID).debug("ICM cold decode not offered; the restore decodes", { error: String(error) })
            }
        }
        current()
        state.outputAuthority = graph.graph
        state.manage.regionRevisions = graph.regions
        state.manage.regionEvidence = graph.evidence
        state.icmPopulation = { boundary: view.population!.boundary, skipped: new Set(view.population!.skipped),
            seqByMessageId: new Map(view.rows.map((row) => [String(row.id), row.seq])) }
        // M1b's actual renderer supplies the SAME pending suppression operand as the
        // ordinary selector, including already-warned/pending state on a warm read-model.
        applyManagement(state, logger, { ...config, tools: { ...config.tools,
            settings: { ...config.tools.settings, appliedCallPlaceholders: false } } }, [...mapped.messages]) // S1: no whole-session clone
    }
    if (trace) trace.path = recordsKnown ? "records-current" : "full"
    testObserver?.path?.(facts.sessionID, facts, recordsKnown ? "records-current" : "full")
    if (view.records.length && !recordsKnown) {
        const full = async () => { await recordBranch(await fullRead()) }
        if (!hydrated) await full()
        else {
            const ledger = createMissLedger()
            let missed: boolean
            try { await recordBranch(hydrated.rows, ledger); missed = ledger.misses.length > 0 }
            catch (error) { if (!attemptMissed(ledger, error)) throw error; missed = true }
            if (missed) {
                // Discard this whole read-model and re-enter derive exactly once, on the full read: one bounded
                // recursive re-entry (recheck SH4), with index=false as its documented full-read guard. At most four
                // metadata heads on this miss path only, the director's bounded exception to R-87; the ordinary path
                // keeps two.
                options.rows!.disable(facts.sessionID, "restore selection")
                return derive(options, facts, warm, current, preparedView, recordsCurrent, false, trace)
            }
        }
    }
    current()
    return selection(state)
}

/** One selection per current facts OBJECT, plus scalar qualification on the real warm slot.
 * No raw graph/view/body, detached state, completed-job ledger or unbounded preparation list. */
export function createIcmV2RestoreSelection(options: Options) {
    interface Prepared { facts: PreRenderFacts; value?: AppliedCallSelection; job?: Promise<void>; operation?: IcmV2Application
        /** CP-ctx-102: this selection's derive owed no compaction reset (or, quiet, the proof it used had none). */
        resetFree?: boolean }
    const pending = new Map<Session.ID, Prepared>()
    // `application`: CP-ctx-096 moved this proof across ICM's own application. Its records are proved, but its first use
    // re-establishes everything else through derive's records-current arm; `observedWarm` then sets a plain proof.
    // `resetFree` (CP-ctx-102): the derive this proof descends from owed no compaction reset, so derive's state is the
    // warm policy's clone. It travels with the proof across ICM's own record advances; every lifecycle event, a
    // compaction included, drops the proof, and an application's advance starts a proof without it.
    let warm = new WeakMap<IcmV2OwnerSession, { tuple: string; presentation?: number; application?: true; resetFree?: true }>()
    // R8: a fork child's R-83 retirement is needed on its first load and after invalidation,
    // not on every step. Lifecycle invalidation (and an application) clears the latch.
    let forkSettled = new WeakSet<IcmV2OwnerSession>()
    // CP-ctx-096: the warm proof an own deliberate application took out of `warm` at its acceptance, kept only until
    // that application's live installation decides whether to advance it. Never read by `quiet`.
    let held = new WeakMap<IcmV2OwnerSession, { tuple: string; presentation: number; revision: number }>()
    let closed = false
    const invalidate = (id: Session.ID) => {
        pending.delete(id)
        const slot = options.getSlot(id)
        if (slot) { warm.delete(slot); forkSettled.delete(slot); held.delete(slot) }
    }
    /** The records gate: `known` is still the slot's warm proof, and it covers these facts (tuple, accounting
     * presentation, record revision). Synchronous, so `quiet` can re-check it after its awaits (CP-ctx-102). */
    const qualifies = (facts: PreRenderFacts, slot: IcmV2OwnerSession, known: NonNullable<ReturnType<typeof warm.get>>) =>
        warm.get(slot) === known && !!slot.policy && !slot.reconcilePending && known.tuple === tuple(facts) &&
        sameAccountingPresentation(slot.accounting, facts.revision) &&
        known.presentation === (slot.accounting.recordRevision ?? slot.accounting.presentationRevision)
    /** A selection when the warm slot proves it; RECORDS_CURRENT when only the reading's counter or
     * identity is unproved (the records gate passed); undefined when the records are not proved. */
    const quiet = async (facts: PreRenderFacts, slot: IcmV2OwnerSession | undefined):
        Promise<AppliedCallSelection | typeof RECORDS_CURRENT | undefined> => {
        if (!slot?.policy || slot.reconcilePending) return
        const known = warm.get(slot), state = slot.policy
        if (!known || !qualifies(facts, slot, known) || !slot.accounting) return
        // CP-ctx-096: an application-advanced proof covers the records only. Derive's records-current arm loads the saved
        // state (pending normalization, owed reset), screens the serving population, corroborates the reading and runs
        // the currency transition as the full derive would; it skips only the record branch, and only while Core's
        // latest revision is still this preparation's.
        if (known.application) return RECORDS_CURRENT
        const reading = enrollmentReading(slot.accounting, facts.reading)
        if (!reading || readingCount(reading) <= 0) return selection(state) // M2a clears the amount, not its accepted epoch.
        const saved = state.acceptedReadingBinding
        const forward = state.ordinaryRequestObservations.get(reading.assistantMessageID)
        const identity = saved?.reading.messageId === reading.assistantMessageID ? saved.identity : forward
        if (!identity || identity.providerId !== facts.model.providerID || identity.modelId !== facts.model.id) return RECORDS_CURRENT
        if (forward === null || (forward && (forward.providerId !== identity.providerId || forward.modelId !== identity.modelId))) return RECORDS_CURRENT
        const identities = [identity, { ...identity, apiModelId: null }]
        for (const candidate of identities) await options.ordinaryCounters.prepareFor(candidate)
        const active = unwrapCounter(activeOrdinaryCounter(state))
        const proves = (candidate: typeof identity) =>
            ordinaryBodyCounterDescriptorsEqual(active, options.ordinaryCounters.resolvePreferred(candidate))
        // This is a discrimination proof, not last-request-counter reuse: every possible
        // same-model API/null reading resolution must choose the actual active arithmetic.
        if (identities.every(proves)) return selection(state)
        // CP-ctx-102: the pair above cannot pass for a model whose configured ID is an alias of its API ID
        // (`opus-5-5` for `claude-opus-5-5`): with no API ID the registry has nothing to recognize and returns its
        // declared legacy fallback. Prove instead with the one identity derive's currency would resolve for this
        // reading. That holds only while derive's state is the warm policy's clone: in a running process (no
        // CP-ctx-068 R1 inference, which reads history) and with no compaction reset owed at this proof's chain
        // (a reset clears the forward observations the identity reads). Otherwise derive decides, as before.
        if (quietExactProofOff || !known.resetFree || state.ordinaryReadingIdentity === null) return RECORDS_CURRENT
        const selected = await readAccountingReading(options.context, facts.sessionID, reading)
        if (!selected) return RECORDS_CURRENT
        const exact = readingCurrencyIdentity(state, undefined, selected).identity
        await options.ordinaryCounters.prepareFor(exact)
        // The awaits above can interleave with another preparation's accounting or writer (review F1). Decide only on
        // operands read now, with no await before the selection is taken: the same warm proof still qualifies these
        // facts (else the records are not proved, and derive runs in full); the identity derive would compute is still
        // the one prepared; its epoch can be built, as derive's currency requires (review F2); and it resolves to the
        // counter `selection` returns.
        if (!qualifies(facts, slot, known) || slot.policy !== state) return
        if (state.ordinaryReadingIdentity === null) return RECORDS_CURRENT
        const now = readingCurrencyIdentity(state, undefined, selected).identity
        if (now.providerId !== exact.providerId || now.modelId !== exact.modelId || now.apiModelId !== exact.apiModelId)
            return RECORDS_CURRENT
        const resolved = options.ordinaryCounters.resolvePreferred(now)
        if (buildOrdinaryCounterEpoch(now, resolved) === null) return RECORDS_CURRENT
        if (!ordinaryBodyCounterDescriptorsEqual(unwrapCounter(activeOrdinaryCounter(state)), resolved)) return RECORDS_CURRENT
        return selection(state)
    }
    return {
        prepare(facts: PreRenderFacts): Promise<void> {
            const enabled = options.config.tools.settings.appliedCallPlaceholders !== false
            const slot = options.getSlot(facts.sessionID)
            // A reader that found a fork-region record unconfirmed (a null launch) reopens the latch until
            // the R-83 batch retires it; a launch row can change without a lifecycle event.
            const needsRecordCheck = !!options.prepareRecords &&
                (!slot?.accounting || (!!slot.accounting.fork &&
                    (!forkSettled.has(slot) || unconfirmed(slot.forkRegionLaunches))))
            if (!enabled && !needsRecordCheck) return Promise.resolve()
            if (closed) return Promise.reject(new IcmV2RestoreSelectionRefusal("ICM restore selection activation is closed"))
            const old = pending.get(facts.sessionID)
            if (old?.facts === facts && old.job) return old.job
            // Revoke an obsolete read/valuation before it can write. A dispatched
            // write is not cancelled by replacing a preparation or by a Core timeout.
            if (old?.operation && !old.operation.dispatched) old.operation.finish()
            const next: Prepared = { facts }
            // Cold restoration has no published policy getter. This unpublished readiness
            // subject owns only this preparation's lifetime, not a second policy instance.
            if (needsRecordCheck) {
                try { next.operation = beginIcmApplication(options.context, facts.sessionID, slot ?? {}, true) }
                catch (error) { return Promise.reject(error) }
            }
            pending.set(facts.sessionID, next)
            const current = () => {
                if (closed || pending.get(facts.sessionID) !== next || options.getSlot(facts.sessionID) !== slot)
                    throw new IcmV2RestoreSelectionRefusal("ICM restore selection was superseded or its lifecycle entry changed")
            }
            next.job = (async () => {
                try {
                let prepared: View | undefined
                if (needsRecordCheck) {
                    prepared = await options.context.view(facts.sessionID, { presented: false, boundary: "latest", bodies: true })
                    current()
                    const records = await options.prepareRecords!(facts, prepared, current, next.operation!)
                    current()
                    prepared = records.view
                    if (records.settled && slot?.accounting?.fork) forkSettled.add(slot)
                }
                next.operation?.finish()
                if (!enabled) return
                // CP-ctx-096: whether this selection runs under a proof an own application advanced. The debug line below
                // counts selections completed and published under that mark (records-current, or full when the proof
                // missed); it is not a count of selections a consumer took.
                const marked = !!(slot && warm.get(slot)?.application)
                const carried = !!(slot && warm.get(slot)?.resetFree)
                const quick = await quiet(facts, slot)
                // CP-ctx-102 re-review R3-1: a preparation superseded during quiet's awaits stops here, before any view.
                current()
                if (quick !== undefined && quick !== RECORDS_CURRENT) testObserver?.path?.(facts.sessionID, facts, "quiet")
                const trace: { path?: "records-current" | "full"; resetOwed?: boolean } = {}
                const value = quick !== undefined && quick !== RECORDS_CURRENT ? quick
                    : await derive(options, facts, slot, current, prepared, quick === RECORDS_CURRENT && !needsRecordCheck, true, trace)
                current()
                next.value = value
                next.resetFree = quick !== undefined && quick !== RECORDS_CURRENT ? carried : trace.resetOwed === false
                if (marked) options.logger.forSession(facts.sessionID).debug("ICM restore selection completed under an application mark",
                    { path: quick !== undefined && quick !== RECORDS_CURRENT ? "quiet" : trace.path ?? "none", revision: facts.revision })
                } finally { next.operation?.finish() }
            })()
            return next.job
        },
        select: ((id, input) => {
            if (input.kind !== "preparation") throw new Error("ICM preparation selection received an application")
            const ready = pending.get(id)
            if (closed || ready?.facts !== input.facts || !ready.value)
                throw new IcmV2RestoreSelectionRefusal("ICM applied-call preparation lacks a completed selection for these exact Core facts")
            testObserver?.selected?.(id, input.facts, ready.value)
            return ready.value
        }) satisfies SelectAppliedCalls,
        preparation(id: Session.ID) { return pending.get(id)?.facts },
        observedWarm(facts: PreRenderFacts) {
            const slot = options.getSlot(facts.sessionID), prepared = pending.get(facts.sessionID)
            if (slot?.policy && prepared?.facts === facts && prepared.value)
                warm.set(slot, { tuple: tuple(facts), presentation: slot.accounting?.recordRevision ?? slot.accounting?.presentationRevision,
                    ...(prepared.resetFree ? { resetFree: true as const } : {}) })
        },
        /** Cost fix D5: ICM's own accepted write that changed no record the selection depends on
         * (applied-call `tool.input` and, since CP-ctx-090, `tool.output` replacements) keeps a warm slot current. `view` is the CAS base
         * the write was built from: when none of its records was created or retired after the warm
         * proof's record revision, the records at `revision` are the proved ones plus this write. */
        advance(id: Session.ID, base: number, revision: number,
            view: { readonly revision: number; readonly records: readonly { readonly createdSeq: number; readonly retired?: { readonly rev: number } }[] }) {
            const slot = options.getSlot(id), known = slot && warm.get(slot)
            if (!slot || !known || known.presentation === undefined || view.revision !== base) return
            const proved = known.presentation
            if (view.records.some((record) => record.createdSeq > proved || (record.retired && record.retired.rev > proved))) return
            warm.set(slot, { ...known, presentation: revision })
        },
        /** Cost fix D3 P1: the floor's own accepted withholding-only commit at `revision` keeps a warm slot current.
         * Withholding records do not enter what the selection derives (its counter, and block suppression from the
         * output graph, raw population and warning state; review ff3edd5f section 4). `view` is the floor's receipt
         * view: every record created or retired after the warm proof must be this commit's own (born at `revision`,
         * or retired at `revision` among its own targets), so a foreign change before the base or after acceptance
         * still misses. No proof, a different slot, or any other stamp: the selection derives as before. */
        advanceOwn(id: Session.ID, revision: number, view: Pick<View, "records">,
            own: { readonly created: ReadonlySet<string>; readonly retired: ReadonlySet<string> }) {
            const slot = options.getSlot(id), known = slot && warm.get(slot)
            if (!slot || !known || known.presentation === undefined || known.presentation >= revision) return false
            const proved = known.presentation
            for (const record of view.records) {
                if (record.createdSeq > proved && !(record.createdSeq === revision && own.created.has(record.id))) return false
                if (record.retired && record.retired.rev > proved && !(record.retired.rev === revision && own.retired.has(record.id))) return false
            }
            warm.set(slot, { ...known, presentation: revision })
            return true
        },
        /** CP-ctx-096: ICM's own deliberate application was accepted at `revision`. The selection drops its warm
         * proof exactly as `invalidate` does, so nothing reads it while the live state is not yet installed, and
         * keeps it aside for that application's installation (`advanceApplication`). No proof, or no revision:
         * nothing is kept, and the next preparation derives as before. */
        holdForApplication(id: Session.ID, revision: number | undefined) {
            const slot = options.getSlot(id), known = slot && warm.get(slot)
            invalidate(id)
            if (slot && known?.presentation !== undefined && revision !== undefined && !ownApplicationAdvanceOff)
                held.set(slot, { tuple: known.tuple, presentation: known.presentation, revision })
        },
        /** CP-ctx-096: the live installation of ICM's own deliberate application. The warm proof held at its
         * acceptance moves to the accepted revision unless `ownApplicationDecline` names a reason; a decline leaves
         * the proof dropped, and the next preparation derives, as before this CP. Returns the reason, or undefined. */
        advanceApplication(id: Session.ID, transition: OwnApplicationTransition): string | undefined {
            const slot = options.getSlot(id), proof = slot && held.get(slot)
            if (slot) held.delete(slot)
            if (ownApplicationAdvanceOff) return "disabled"
            const reason = ownApplicationDecline(proof, slot, transition)
            if (reason !== undefined || !slot || !proof) {
                options.logger.forSession(id).debug("ICM restore selection not advanced from ICM's own application; the next preparation derives",
                    { reason, revision: transition.revision })
                return reason ?? "no warm proof"
            }
            warm.set(slot, { tuple: proof.tuple, presentation: transition.revision, application: true })
            options.logger.forSession(id).debug("ICM restore selection advanced from ICM's own application",
                { from: proof.presentation, revision: transition.revision })
            return undefined
        },
        /** CP-ctx-096: the application accepted at `revision` will not install (it was abandoned). Drops its held proof,
         * and only its own: a newer application's held proof has a different revision. */
        releaseApplication(id: Session.ID, revision: number) {
            const slot = options.getSlot(id), proof = slot && held.get(slot)
            if (slot && proof?.revision === revision) held.delete(slot)
        },
        invalidate,
        forget: invalidate,
        dispose() { closed = true; for (const item of pending.values()) item.operation?.finish(); pending.clear(); warm = new WeakMap(); forkSettled = new WeakSet(); held = new WeakMap() },
    }
}
