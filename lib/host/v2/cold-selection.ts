import type { Session } from "@opencode/schema/session"
import type { PluginConfig } from "../../config"
import { resolveEnrolledContextAwarenessPolicy } from "../../config"
import type { Logger } from "../../logger"
import type { OrdinaryCounterRegistry } from "../../accounting/ordinary-body-counter"
import { ordinaryBodyCounterDescriptorsEqual } from "../../accounting/ordinary-body-counter"
import { activeOrdinaryCounter, prepareOrdinaryDependencies, unwrapCounter } from "../../state/ordinary-accounting"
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
import { applyPolicyHistory, resetCompactedPolicy, restorePolicyHistory, restoreSavedCurrency } from "./lifecycle"
import { readPolicyRecordGraph, readRecordHistory, policyRecords } from "./records/read"
import { CorePreInstallRefusal } from "./records/errors"
import { suppressedBlocks, type AppliedCallSelection, type SelectAppliedCalls } from "./applied-call-policy"
import type { ContextDomain, PreRenderFacts, View } from "./owner-contract"
import type { IcmV2OwnerSession } from "./owner"
import { observeReadingCurrency } from "../../state/reading-provenance"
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
    current: () => void, preparedView?: View, recordsCurrent = false, index = true): Promise<AppliedCallSelection> {
    const { context, config, logger } = options
    const latest = preparedView ?? await context.view(facts.sessionID, { presented: false, boundary: "latest", bodies: true })
    current()
    const loaded = await loadIcmV2State(context, facts.sessionID, latest)
    current()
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
    // F-1: K-8 saves no enrolled policy (v1's sidecar saved none either); the owner resolves it per process at its
    // first preRender (owner.ts applyEnrollmentContextAwarenessPolicy). This unpublished read-model is built before
    // that, so a cold one never has a policy: resolving it here is expected, not the missing-invariant repair that
    // ensureEnrolledContextAwarenessPolicy warns about. Resolve it from the identity the owner enrolls (agent and
    // serving model ID), so the read-model's policy is the owner's rather than a model-less reconstruction. A warm
    // read-model is the owner's clone and already carries it.
    state.enrolledContextAwareness ??= resolveEnrolledContextAwarenessPolicy(config.contextAwareness, facts.agent, facts.model.id)
    const policy = state.enrolledContextAwareness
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
                return derive(options, facts, warm, current, preparedView, recordsCurrent, false)
            }
        }
    }
    current()
    return selection(state)
}

/** One selection per current facts OBJECT, plus scalar qualification on the real warm slot.
 * No raw graph/view/body, detached state, completed-job ledger or unbounded preparation list. */
export function createIcmV2RestoreSelection(options: Options) {
    interface Prepared { facts: PreRenderFacts; value?: AppliedCallSelection; job?: Promise<void>; operation?: IcmV2Application }
    const pending = new Map<Session.ID, Prepared>()
    let warm = new WeakMap<IcmV2OwnerSession, { tuple: string; presentation?: number }>()
    // R8: a fork child's R-83 retirement is needed on its first load and after invalidation,
    // not on every step. Lifecycle invalidation (and an application) clears the latch.
    let forkSettled = new WeakSet<IcmV2OwnerSession>()
    let closed = false
    const invalidate = (id: Session.ID) => {
        pending.delete(id)
        const slot = options.getSlot(id)
        if (slot) { warm.delete(slot); forkSettled.delete(slot) }
    }
    /** A selection when the warm slot proves it; RECORDS_CURRENT when only the reading's counter or
     * identity is unproved (the records gate passed); undefined when the records are not proved. */
    const quiet = async (facts: PreRenderFacts, slot: IcmV2OwnerSession | undefined):
        Promise<AppliedCallSelection | typeof RECORDS_CURRENT | undefined> => {
        if (!slot?.policy || slot.reconcilePending) return
        const known = warm.get(slot), state = slot.policy
        if (!known || known.tuple !== tuple(facts) || !sameAccountingPresentation(slot.accounting, facts.revision) ||
            known.presentation !== (slot.accounting.recordRevision ?? slot.accounting.presentationRevision)) return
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
        // This is a discrimination proof, not last-request-counter reuse: every possible
        // same-model API/null reading resolution must choose the actual active arithmetic.
        if (identities.some((candidate) => !ordinaryBodyCounterDescriptorsEqual(active,
            options.ordinaryCounters.resolvePreferred(candidate)))) return RECORDS_CURRENT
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
                const quick = await quiet(facts, slot)
                const value = quick !== undefined && quick !== RECORDS_CURRENT ? quick
                    : await derive(options, facts, slot, current, prepared, quick === RECORDS_CURRENT && !needsRecordCheck)
                current()
                next.value = value
                } finally { next.operation?.finish() }
            })()
            return next.job
        },
        select: ((id, input) => {
            if (input.kind !== "preparation") throw new Error("ICM preparation selection received an application")
            const ready = pending.get(id)
            if (closed || ready?.facts !== input.facts || !ready.value)
                throw new IcmV2RestoreSelectionRefusal("ICM applied-call preparation lacks a completed selection for these exact Core facts")
            return ready.value
        }) satisfies SelectAppliedCalls,
        preparation(id: Session.ID) { return pending.get(id)?.facts },
        observedWarm(facts: PreRenderFacts) {
            const slot = options.getSlot(facts.sessionID), prepared = pending.get(facts.sessionID)
            if (slot?.policy && prepared?.facts === facts && prepared.value)
                warm.set(slot, { tuple: tuple(facts), presentation: slot.accounting?.recordRevision ?? slot.accounting?.presentationRevision })
        },
        /** Cost fix D5: ICM's own accepted write that changed no record the selection depends on
         * (applied-call `tool.input` replacements) keeps a warm slot current. `view` is the CAS base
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
        invalidate,
        forget: invalidate,
        dispose() { closed = true; for (const item of pending.values()) item.operation?.finish(); pending.clear(); warm = new WeakMap(); forkSettled = new WeakSet() },
    }
}
