import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { LLMRequest } from "@opencode/ai/effect"
import type { PluginConfig } from "../../config"
import type { Logger } from "../../logger"
import type { WithParts, SessionState, OverflowProjectionTransaction, OverflowCountDegradation, RequestModelObservation } from "../../state/types"
import type { OrdinaryCounterRegistry, OrdinaryBodyCounterDescriptor } from "../../accounting/ordinary-body-counter"
import { overflowCounterForKind, type OverflowTokenCounter } from "../../token-utils"
import { outgoingRequestProfile, updateContextUsage } from "../../hooks"
import { setContextCount } from "../../state/context-count"
import { activeOrdinaryCounter, prepareOrdinaryDependencies, epochBodyDescriptor, memoBodyCount } from "../../state/ordinary-accounting"
import { createReadingProvenanceHandler, observeReadingCurrency } from "../../state/reading-provenance"
import { createMissLedger, type RowSource } from "./row-index"
import { GUARDED_STRUCTURE_REVISION, guardRemovalApplication, type RemovalAdjustment } from "../../accounting/removal-guard"
import { resolveRemovalRoute } from "../../messages/reasoning-credit"
import { armPostManagementBaseline, estimatePostAnchorGrowth, isAtOrBeforeAnchor } from "../../state/post-management-baseline"
import { prepareApplicationBaseline } from "../../tools/guarded-queue-accounting"
import { cloneStateForValuation, ProjectionValuationError } from "../../tools/projection-queue-valuation"
import { projectOverflow, outputInBase, resolveStepOverflowCounter, resolveOverflowCounterIdentity, enterOverflowPhase, type OverflowProjection } from "../../messages/overflow-protection"
import { buildOverflowProjectionTransaction, degradedBatchTokens, degradedTokens, recordDegradation, resolveTransactionCounter, tryCount, tryCountBatch } from "../../messages/overflow-currency"
import { classifyAsyncCallbacks } from "../../messages/async-task-return"
import { buildManagementActiveView, resolveManagementActiveOutputs } from "../../messages/target-classification"
import { deriveCurrentCompressionSnapshot } from "../../state/current-compression"
import { bindCapacity, creditAfterReading, ensureAccountingFacts, knownWindow, observeAccountingCommit,
    pruneAccountingFacts, readingCount, refreshAccountingFacts, type AccountingDelta } from "./accounting-facts"
import { pricedAccountingCommit, accountingPriceIndex, observeAccountingTemplate, sameAccountingPresentation, IcmV2Superseded } from "./accounting-facts"
import { icmOwnTiming } from "./superseded"
import { accountingDelta, correctedManagementState } from "./accounting-facts"
import { pendingRestorations, restoreRetirementFacts } from "./restoration-facts"
import { scopeOrderedHandoverBodies } from "./handover"
import { canonicalCountingView, policyAnchor, transportAnchor, labelSuffix, type CountingView, type Sources } from "./canonical-counting"
import { applicationCountingView, applicationPartition, applicationPrice, priceApplicationChange, applicationBasisAt, renderApplicationViews } from "./application-accounting"
import { priceAppliedInputs, applicationInputPrices, markedRestoration, restorationPricer, transitionKey, type PricedAppliedInputs, type RestorationCharge } from "./restoration-pricing"
import { readAppliedCallAccounting } from "./applied-call-restorations"
import { readPolicyView, type RecordsSession, type PolicyBasis } from "./policy-view"
import { mapRow, type StoredRow } from "./evidence"
import { dropsReasoning } from "./replay"
import { shellResultSpan, USER_SHELL_PREFIX } from "./shell-rows"
import { labelTemplateIncluded } from "./labels"
import { enrollmentReading, bindIcmV2NormalizationReader, pendingIcmV2Normalizations, type IcmV2NormalizationValue } from "./loaded-state"
import { anchorPartSide } from "../../state/utils"
import type { ContextDomain, OwnerHooks, PreRenderFacts, Projection, Reading, View, LabelTemplate } from "./owner-contract"
import { separateOutputBudget } from "../../shared-utils"
import type { AccountingRequest, AccountingRequestData, AccountingTokenQuote, AccountingInstallation, ValueIcmApplication, ApplicationCountingObservation } from "./accounting-contract"
import { FloorValuationDeferred } from "./accounting-contract"
import { LEGACY_BODY_PROFILE_ID } from "../../accounting/legacy-body-counter"
import type { RecordApplicationValuation, RecordApplicationValued } from "./records/tool-bridge"
import { suppressedBlocks, type SelectAppliedCalls } from "./applied-call-policy"
import type { AppliedCallPlan } from "./applied-calls"
import type { AppliedCallRestore } from "./applied-call-restorations"
import { accumulationAnchorFor, readingBindingFor, type IcmV2State } from "./state"
import type { ProviderReadingSelection } from "../../messages/sync"
import { createIcmV2SessionState } from "./session-state"
import { enrollColdPolicy, restorePolicyHistory, restoreSavedCurrency } from "./lifecycle"
import { assertIcmReady, icmApplication, IcmV2ReadinessDeclined, icmHookWaitRemaining, settledWithin, type IcmV2Application } from "./state-commit"
import { stableCanonicalJson } from "../../state/fingerprints"
import type { WithholdingPlan } from "./withholding"
import { lifetimeEnded, readHandoverBoundary, scopeToHandover } from "./handover"

type Cut = Pick<Reading, "assistantMessageID" | "revision">
interface Preparation {
    facts: PreRenderFacts
    selected: ProviderReadingSelection | null
    inputPrices: Map<string, { activity: number; proof: string; values: PricedAppliedInputs }>
    frame?: AccountingRequest
    request?: AccountingRequestData
    prepared?: Cut
    heldThrough?: number
    inputReadMs?: number
    installation?: AccountingInstallation & { delta: unknown }
    absorbed?: AccountingInstallation & { delta: unknown; revision: number }
    /** Derived from Core's current stamp on this preparation, never an epoch flag. */
    fullViewRequired?: boolean
    /** A projection ICM's own application declined keeps this request's own input, for a late floor (F1). */
    declined?: Parameters<OwnerHooks["project"]>[0]
    /** Pending while this preparation's work runs; cleared when it ends, however it ends. Core stops waiting
     * for preRender at its budget and calls project, which must not count a request it has not read yet. */
    settling?: Promise<void>
    /** Set when this preparation completed: its reading, its continuity evidence and its live publication.
     * Until then (still running, or ended in error) no consumer binds on it, whatever it has published
     * so far: its selection can precede the continuity evidence that may veto it. */
    established?: true
    /** The estimate this preparation's own projection published, so its late completion keeps it (survival). */
    estimate?: SessionState["nextRequestEstimate"]
}
/** rpdeg review R3: `counter` for an additive term that contains its own failure. A failed count takes byte length and
 * records `term` on `transaction` (CP-ctx-058 5.4), so a strict pricer it is handed never refuses positive growth. */
const containedCounter = (counter: OverflowTokenCounter, transaction: OverflowProjectionTransaction | null | undefined, term: string): OverflowTokenCounter => ({
    kind: counter.kind,
    count: (text) => { const a = tryCount(counter, text); return a.ok ? a.value : degradedTokens(transaction, term, text) },
    countBatch: (texts) => { const a = tryCountBatch(counter, texts); return a.ok ? a.value : degradedBatchTokens(transaction, term, texts) },
})
/** One count's result. `degradation` is the §5.4 record of the transaction it was counted in: a whole count's own
 * (F-3 review 1), or on the reading path the valuation's copy of the step's bound one (its prior record kept). */
interface Counted {
    counter: OverflowTokenCounter
    restoration: RestorationCharge
    figure: number
    projection: OverflowProjection | null
    degradation?: OverflowCountDegradation | null
}
type PricingPreparation = Pick<Preparation, "selected" | "inputPrices" | "request" | "inputReadMs" | "installation"> & {
    facts: Pick<PreRenderFacts, "sessionID" | "reading">
}
interface RevaluationSubject { slot: RecordsSession; preparation: PricingPreparation; state: IcmV2State; operation?: IcmV2Application }
const noJournal = () => ({ changes: [], postReadingOutputGrowth: 0, postReadingRegionGrowth: 0, compressionUndoGrowth: 0, restoredOutputGrowth: 0 })
export interface IcmV2Accounting extends Pick<OwnerHooks, "preRender" | "project" | "prepared"> {
    /** A7-05: `prepared`'s publication, bound to the preparation current when the hook begins; the
     * returned continuation publishes after the caller's awaits. `prepared(input)` is `bindPrepared(input)()`. */
    bindPrepared(input: Parameters<OwnerHooks["prepared"]>[0]): () => Promise<void>
    policyFigure(sessionID: string, request: LLMRequest): Promise<number | null>
    select: SelectAppliedCalls
    valueApplication: ValueIcmApplication
    valueFloorApplication: ValueIcmApplication
    request(slot: RecordsSession): AccountingRequestData | undefined
    /** Projects a request whose projection ICM's own application declined, once it has settled (F1), on that
     * attempt's own preparation (F6). `alive` false stops the continuation before it projects (F8). */
    reproject(slot: RecordsSession, alive?: () => boolean): Promise<void>
    tokenQuote(slot: RecordsSession, budgetRemainingMs: number, current?: () => boolean): Promise<AccountingTokenQuote | null>
    quote(slot: RecordsSession, counter: OverflowTokenCounter, remaining: number, current?: () => boolean): Promise<ApplicationCountingObservation | null>
    finishFloor(slot: RecordsSession, after: CountingView, projected: SessionState, delta: AccountingDelta, counter: OverflowTokenCounter, state: IcmV2State, guard?: RemovalAdjustment): { state: IcmV2State; installation?: AccountingInstallation }
    adoptFloor(sessionID: string, installation: AccountingInstallation | undefined, delta: unknown, revision: number): void
    adoptRecovery(sessionID: string, value: RecordApplicationValued, revision: number): void
    getFrame(sessionID: string): AccountingRequest | undefined
    readBasis(slot: RecordsSession, budgetRemainingMs: number, current?: () => boolean): Promise<PolicyBasis | null>
    revalue(sessionID: string, view: View, revision: number, cold?: RevaluationSubject): Promise<RecordApplicationValued>
    coldValues(sessionID: Session.ID, view: View, state: IcmV2State, operation?: IcmV2Application): Promise<readonly IcmV2NormalizationValue[]>
    valueRecovery(facts: PreRenderFacts, basis: PolicyBasis, state: IcmV2State, plan: WithholdingPlan, operation: IcmV2Application, warm?: RecordsSession): Promise<RecordApplicationValued>
    restoreWork(facts: PreRenderFacts, slot: RecordsSession, read: Awaited<ReturnType<typeof readPolicyView>>): Promise<void>
    dispose(): void
    reconcile(sessionID: string, view: View, reading?: Reading): Promise<void>
    observeCommit(sessionID: string, batch: Parameters<ContextDomain["commit"]>[1], result: Awaited<ReturnType<ContextDomain["commit"]>>,
        authorSeq: number, carrierAnchors?: ReadonlyMap<string, number>): void
    applied(sessionID: Session.ID, plan?: AppliedCallPlan, revision?: number, restoration?: AppliedCallRestore): void
}

/** Targeted raw evidence supplies the reading's ACTUAL time/model/error. Core's
 * reading supplies usage and its presentation binding. No timeCreated=seq fiction. */
export async function readAccountingReading(context: Pick<ContextDomain, "bodies">, sessionID: Session.ID, reading?: Reading): Promise<ProviderReadingSelection | null> {
    if (!reading || !Number.isFinite(readingCount(reading)) || readingCount(reading) <= 0) return null
    const row = (await context.bodies(sessionID, [reading.assistantMessageID], { presented: false }))[0] as StoredRow | undefined
    if (row?.id !== reading.assistantMessageID || row.type !== "assistant") return null
    const mapped = mapRow(sessionID, row)
    if (!mapped || mapped.info.role !== "assistant") return null
    const tokens = { ...reading.tokens, reasoning: dropsReasoning(row) ? 0 : reading.tokens.reasoning }
    const message = { info: { ...mapped.info, tokens }, parts: [{ id: `${row.id}#usage`, type: "step-finish", tokens }] } as WithParts
    return { message, info: message.info }
}

/** CP-ctx-068 R1's guard (`readingsBetweenAgree`) requires every stored reading created between the saved
 * binding's reading and the selected one, inclusively, and every undated one, to carry the saved model; v1 hands
 * it the whole transcript. The kernel accounts one reading row, so while a restored binding can still be inferred
 * to continue (nothing accepted since the restart, and not that same reading), the guard is given v1's domain:
 * every stored assistant row (F3). Creation time, not row position, bounds it, and no Core metadata carries time,
 * so a narrower read could not establish that domain (F7). Otherwise only the selected reading.
 * Unscoped, as v1's transcript is: native compaction and a handover leave earlier readings stored, and any row
 * beyond a narrower domain can only refuse the inference, never establish it.
 *
 * Where the domain comes from (S2, recheck 3 R1 and its delta addendum D1). Storage order does not bound creation
 * time: Core stamps an assistant row with its request-dispatch time and can rewrite the selected row's time on
 * reopening, so a row stored after any earlier census can still fall inside the window. The domain is therefore
 * read AFTER the selected reading was fixed, and complete:
 *  - the fresh stored-row index, refreshed through S14 at this call (it holds every stored row, unscoped, and an
 *    S14 removal resets it); or
 *  - one full, unscoped raw read: the caller's own (`fullRead`, read lazily, so after the selected reading; derive
 *    shares it with the record branch that owes it anyway), else one here. Never a view read before the selected
 *    reading was fixed. */
export async function currencyEvidence(context: Pick<ContextDomain, "view" | "bodies">, sessionID: Session.ID,
    state: Pick<SessionState, "ordinaryReadingIdentity" | "acceptedReadingBinding">, selected: ProviderReadingSelection, rows?: RowSource,
    fullRead?: () => Promise<readonly unknown[]>): Promise<WithParts[]> {
    const saved = state.acceptedReadingBinding
    if (state.ordinaryReadingIdentity !== null || !saved || saved.reading.messageId === selected.info.id) return [selected.message]
    const fresh = rows?.available(sessionID) ? await rows.fresh(sessionID) : undefined
    if (fresh) {
        // The same v1 domain from the fresh index. The guard is a pure function of state and these messages, so
        // one dry call proves which leaves its real call reads; an unloaded one is a miss, and the domain is then
        // read in full.
        const ids = [...fresh.values()].filter((entry) => entry.type === "assistant" && entry.id !== selected.info.id)
            .sort((a, b) => a.seq - b.seq).map((entry) => entry.id)
        if (ids.every((id) => fresh.get(id)?.row)) {
            const ledger = createMissLedger()
            const evidence = [...ids.flatMap((id) => {
                const mapped = mapRow(sessionID, fresh.get(id)!.row!, undefined, ledger)
                return mapped ? [mapped] : []
            }), selected.message]
            let proved = true
            try { observeReadingCurrency(state as SessionState, evidence, selected) } catch { proved = false }
            if (proved && !ledger.misses.length) return evidence
            if (ledger.misses.length) rows!.disable(sessionID, "currency evidence")
        }
    }
    const all = fullRead ? await fullRead() : await context.bodies(sessionID, undefined, { presented: false })
    const stored = all.flatMap((row) => {
        const raw = row as StoredRow
        if (raw.type !== "assistant" || raw.id === selected.info.id) return []
        const mapped = mapRow(sessionID, raw)
        return mapped ? [mapped] : []
    })
    return [...stored, selected.message]
}

/** The messages whose label suffixes the kernel's template growth walk must visit. When no
 * non-anchor label can be owed (the template is already in D, or it does not emit), only the
 * reading's own text labels are priced, so only that message is visited (necessity R7). The
 * counting view anchors the reading's own message (canonical-counting.ts), so that is one
 * index read; the loaded-slice search remains only for a view anchored elsewhere. */
export function labelGrowthScope(view: Pick<CountingView, "messages" | "anchorIndex">, readingID: string, anchorOnly: boolean): readonly WithParts[] {
    if (!anchorOnly) return view.messages.slice(0, view.anchorIndex + 1)
    const anchor = view.anchorIndex >= 0 ? view.messages[view.anchorIndex] : undefined
    if (anchor?.info.id === readingID) return [anchor]
    return view.messages.slice(0, view.anchorIndex + 1).filter((message) => message.info.id === readingID)
}

/** One activation, one selector and one kernel. No owner registration or binding
 * switch. The caller orders this preRender after load/repair and before CP-077. */

export function createIcmV2Accounting(options: {
    context: ContextDomain
    getSlot: (sessionID: string) => RecordsSession
    config: PluginConfig
    logger: Logger
    now?: () => number
    ordinaryCounters?: OrdinaryCounterRegistry
    /** Cost fix S2: serves the restart-continuity guard's v1 domain from the stored-row index. */
    rows?: RowSource
    /** CP-ctx-103 A2 (review r6 finding 2): binds `survivor` as the session's slot for this one request (its revision),
     * when its projection's own read showed that Core enrolled the session for ICM again. */
    survive?: (sessionID: string, survivor: RecordsSession, revision: number) => void
}): IcmV2Accounting {
    const { context, getSlot, config, logger } = options, now = options.now ?? (() => performance.now())
    const preparations = new WeakMap<RecordsSession, Preparation>()
    const strictQuotes = new WeakSet<OverflowTokenCounter>()
    const check = (current?: () => boolean) => { if (current && !current()) throw new IcmV2Superseded("ICM request superseded or accounting budget expired") }
    /** The readiness term of a request's `current` predicate, last in its conjunction. An own application that
     * began across an await is ICM's own transient state: it declines, typed, as at the hook's entry (rulings
     * 3-4), where a lost request or presentation still fails as superseded (F2). */
    const ownReady = (sessionID: string, slot: RecordsSession, admitSuspended = false) =>
        (assertIcmReady(context, sessionID, slot, admitSuspended), true)
    const policy = (slot: RecordsSession) => {
        if (!slot.policy) throw new Error("ICM accounting requires the lifecycle-owned policy")
        return slot.policy
    }
    const usableReading = (slot: RecordsSession, reading?: Reading) => {
        const admitted = enrollmentReading(slot.accounting!, reading), population = slot.population
        return admitted && population && admitted.seq >= population.boundary && !population.skipped.includes(admitted.seq) ? admitted : undefined
    }
    const repair = async (slot: RecordsSession, view: View, reading?: Reading, current?: () => boolean) => {
        // CP-ctx-103 R6: as ensureAccountingFacts, an entry whose lifetime ended (its policy nulled where a view showed a
        // newer enrollment or another owner) is not refreshed.
        if (!slot.policy) throw new IcmV2Superseded("ICM accounting preparation was superseded")
        view = scopeToHandover(view, await readHandoverBoundary(context, slot.policy!.sessionId as Session.ID, view))
        const old = slot.accounting
        const draft = { accounting: old, policy: slot.policy }
        refreshAccountingFacts(draft, view)
        draft.accounting!.reasoning = old?.reasoning
        draft.accounting!.template = old?.template
        observeAccountingTemplate(draft.accounting!, view.template, view.revision, view.state)
        await restoreRetirementFacts(draft.accounting!, view, enrollmentReading(view, reading))
        check(current); slot.accounting = draft.accounting
    }
    const inputPriceKey = (cut: Cut | undefined, counter: OverflowTokenCounter) =>
        JSON.stringify([cut?.assistantMessageID, cut?.revision, counter.kind])
    const retainPriceCuts = (prices: Preparation["inputPrices"], cuts: readonly (Cut | undefined)[]) => {
        const kept = new Set(cuts.flatMap((cut) => cut ? [JSON.stringify([cut.assistantMessageID, cut.revision])] : []))
        for (const key of prices.keys()) {
            const [messageID, revision] = JSON.parse(key) as [string | null, number | null]
            if (messageID !== null && !kept.has(JSON.stringify([messageID, revision]))) prices.delete(key)
        }
    }
    const inputProof = (facts: NonNullable<RecordsSession["accounting"]>, counter: OverflowTokenCounter) => [...accountingPriceIndex(facts, counter.kind)].flatMap(([revision, price]) => {
        return price.value.inputTransitions?.length ? [revision, price.revision, ...price.value.inputTransitions] : []
    }).join("\0")
    const inputs = async (slot: RecordsSession, prep: PricingPreparation, cuts: readonly (Cut | undefined)[],
        counters: readonly OverflowTokenCounter[], view?: View, current?: () => boolean) => {
        check(current)
        const facts = slot.accounting!, activity = facts.appliedRevision ?? 0
        const needed = cuts.flatMap((cut) => counters.map((counter) => ({ cut, counter, proof: inputProof(facts, counter), key: inputPriceKey(cut, counter) })))
            .filter(({ cut, key, proof }) => {
                const old = prep.inputPrices.get(key)
                if (activity <= (cut?.revision ?? 0)) {
                    prep.inputPrices.set(key, { activity, proof, values: [] }); return false
                }
                return old?.activity !== activity || old.proof !== proof
            })
        if (!needed.length) return
        // ONE invocation-local pull after AP activity, a changed bound reading or
        // a new counter needs operands. State-only/unrelated revisions do not admit it.
        const revision = view?.revision ?? facts.expectedRevision
        const started = now()
        const raw = await readAppliedCallAccounting(context, { sessionID: prep.facts.sessionID, revision }, {
            afterRevision: Math.min(revision, ...needed.map(({ cut }) => cut?.revision ?? 0)), view,
        })
        check(current)
        const priced = needed.map(({ cut, counter, key, proof }) => ({ key,
            value: { activity, proof, values: priceAppliedInputs(facts, raw, cut, counter, strictQuotes.has(counter)) } }))
        check(current)
        for (const { key, value } of priced) prep.inputPrices.set(key, value) // numbers/selectors only
        prep.inputReadMs = now() - started
    }
    const prepare = async (facts: PreRenderFacts, subject?: { slot: RecordsSession; view: View; operation?: IcmV2Application }) => {
        const slot = subject?.slot ?? getSlot(facts.sessionID), state = policy(slot), previous = preparations.get(slot)
        if (subject?.operation) subject.operation.check()
        else assertIcmReady(context, facts.sessionID, slot)
        const prep: Preparation = { facts, selected: null, prepared: previous?.prepared, heldThrough: previous?.heldThrough, absorbed: previous?.absorbed, inputReadMs: previous?.inputReadMs, inputPrices: previous?.inputPrices ?? new Map() }
        preparations.set(slot, prep); state.nextRequestEstimate = null
        // Settles when this preparation ends, however it ends (ordpath2 survival): Core stops waiting for
        // preRender at its budget and calls project, which waits on this before it counts the request.
        let settle!: () => void
        prep.settling = new Promise<void>((resolve) => { settle = resolve })
        try {
            const current = () => { subject?.operation?.check(); return preparations.get(slot) === prep && (subject !== undefined || ownReady(facts.sessionID, slot)) }
            const refreshed = subject ? (await repair(slot, subject.view, facts.reading, current), subject.view) :
                await ensureAccountingFacts(context, slot, facts, (message, detail) => logger.debug(message, detail), current)
            check(current)
            const boundary = slot.boundary, same = typeof boundary === "object" && boundary !== null &&
                boundary.providerID === facts.model.providerID && boundary.id === facts.model.id
            const population = refreshed?.population ?? (same ? slot.population : null) ??
                (await context.view(facts.sessionID, { presented: false, boundary: facts.model })).population
            check(current); slot.population = population ?? null; slot.boundary = facts.model
            prep.fullViewRequired = !enrollmentReading(slot.accounting!, facts.reading)
            facts = { ...facts, reading: usableReading(slot, facts.reading) }
            bindCapacity(state, facts.capacity)
            state.agentName = facts.agent
            state.modelLimitsFor = { providerId: facts.model.providerID, modelId: facts.model.id, apiModelId: facts.apiModelID }
            state.replayedRequestModel = { providerID: facts.model.providerID, modelID: facts.model.id }
            Object.assign(state.requestContext, { sessionID: facts.sessionID,
                servingModel: state.replayedRequestModel, requestOnly: facts.notices.requestOnly })
            const selected = await readAccountingReading(context, facts.sessionID, facts.reading)
            check(current); prep.facts = facts; prep.selected = selected
            // Every price lookup is for this preparation's reading or prepared cut (or the cut-free
            // withholding recovery). An older reading's key is never read again, and a cut that
            // returns is a cache miss, priced again (necessity recheck: the carried cache grew one key
            // per reading for the life of the session).
            retainPriceCuts(prep.inputPrices, [facts.reading, prep.prepared])
            if (facts.reading) slot.accounting!.reasoning?.set(facts.reading.assistantMessageID, facts.reading.tokens.reasoning)
            await prepareOrdinaryDependencies(state, selected)
            check(current)
            // Survival: this request may already be projected, Core having stopped waiting for this preparation. In
            // request order that projection follows this publication, so the publication keeps it rather than clearing
            // it as a later count would (setContextCount). Only while it is still the projection's own estimate: a
            // floor that installed since, or any other writer, has already superseded it.
            const own = () => prep.estimate && state.nextRequestEstimate === prep.estimate ? prep.estimate : undefined
            if (!selected) {
                const projected = own()
                setContextCount(state, { count: null, usagePct: null, provenance: null, basis: { kind: "carry" } })
                state.overflowBoundEffects = { fullProjectionRequired: true, growthCharge: 0, projectionRefused: true }
                if (projected) state.nextRequestEstimate = projected
            } else if (!state.contextAwareness.postManagementBaseline?.active || !isAtOrBeforeAnchor(selected.info.id,
                selected.info.time?.created ?? 0, state.contextAwareness.postManagementBaseline.anchorMessageId,
                state.contextAwareness.postManagementBaseline.anchorCreatedAt)) {
                const currencyMessages = await currencyEvidence(context, facts.sessionID, state, selected, options.rows)
                check(current)
                const limit = state.modelContextLimit, projected = own()
                // Infinity is a local binding sentinel, not a learned host limit.
                state.modelContextLimit ??= Infinity
                try { updateContextUsage(state, { ...config, contextAwareness: { ...config.contextAwareness, enabled: true } },
                    logger, [selected.message], new Set(), false, { selected, currencyMessages, deferPhasePolicy: true,
                        resumeUnestablished: state.accumulationNeedsDerive, accumulate: config.contextAwareness.enabled,
                        journalReconciliation: noJournal }) }
                finally { state.modelContextLimit = limit }
                if (projected) state.nextRequestEstimate = projected
            }
            if (slot.accounting) pruneAccountingFacts(slot.accounting, facts.reading)
            prep.established = true
            // A prepared floor re-render may call preRender twice on the same row.
            // This function never writes a correction or any other Core commit.
            return prep
        } finally { prep.settling = undefined; settle() }
    }
    const preRender: OwnerHooks["preRender"] = async (facts) => { await prepare(facts) }
    const pending = (slot: RecordsSession, cut: Cut | undefined, counter: OverflowTokenCounter) => {
        const facts = slot.accounting!
        return pendingRestorations(facts, cut as Reading | undefined)
    }
    const restoration = (slot: RecordsSession, prep: Preparation, view: CountingView, counter: OverflowTokenCounter, cut: Cut | undefined = prep.facts.reading) => {
        // A complete view counts raw bytes already in the request; they owe no restoration debt (R-88), and an
        // unestablished preparation is counted as one (`kernel`).
        if (prep.fullViewRequired || !prep.established) return () => 0
        const facts = slot.accounting!
        const due = pending(slot, cut, counter), inputs = prep.inputPrices.get(inputPriceKey(cut, counter))?.values
        // ordpath2 4a: with no pending restoration and no priced applied-call input, every term of the pricer
        // iterates an empty set, so it charges 0 for any messages and counts nothing; the view is not partitioned.
        if (!due.length && !inputs?.length) return () => 0
        const partition = applicationPartition(view.messages, cut)
        return restorationPricer({ pending: due, facts, counter,
            strict: strictQuotes.has(counter),
            inputs, reading: cut as Reading | undefined,
            anchorMessageID: partition.anchorMessageId, covered: view.anchorIndex < 0 ? null : partition.preAnchorMessageIds })
    }
    const counterBody = (slot: RecordsSession, counter: OverflowTokenCounter): OrdinaryBodyCounterDescriptor | null => {
        const state = policy(slot), ordinary = activeOrdinaryCounter(state), projection = state.overflowBoundEffects.transaction?.currency.profile
        const whole = wholeRequests.get(counter)?.currency.profile
        const body = ordinary.profileId === counter.kind ? ordinary : projection?.profileId === counter.kind ? projection :
            whole?.profileId === counter.kind ? whole : null
        return body && { profileId: body.profileId, algorithmRevision: body.algorithmRevision, assetId: body.assetId }
    }
    /** F-3 (CP-ctx-074 Rev 45, option a): the currency of a request counted WHOLE, R-88's full view and survival's
     * count alike. `completeView` counts it from an empty base, so no term came out of E's arithmetic: every one is a
     * local count of the request this request's own model will receive, which is CP-ctx-058 §5.2 row 1's reason for
     * P = Q. Q is the serving route's qualified profile when the registry qualifies one (the same rule row 1 reads),
     * and the route's declared incumbent otherwise (`claude2x1.35` for an unqualified Claude route). Built by the
     * one transaction builder and resolved by its one reader, so the whole figure has one currency; never bound to
     * the live state, which this request's preparation alone publishes. */
    const wholeRequests = new WeakMap<OverflowTokenCounter, OverflowProjectionTransaction>()
    const wholeRequestCounter = (state: SessionState, own: RequestModelObservation): OverflowTokenCounter => {
        const transaction = buildOverflowProjectionTransaction({
            identity: resolveOverflowCounterIdentity(config, [], { providerID: own.providerId, modelID: own.modelId }),
            epoch: state.ordinaryCounterEpoch, ordinaryEpoch: state.ordinaryCounterEpoch, heldLegacy: false,
            wholeRequest: true, outgoingProfile: outgoingRequestProfile(state, own), base: 0,
            outgoing: { providerId: own.providerId, modelId: own.modelId, apiModelId: own.apiModelId ?? null,
                inputLimit: state.modelInputLimit ?? null, contextLimit: state.modelContextLimit ?? null } })
        const counter = resolveTransactionCounter(state, transaction)
        wholeRequests.set(counter, transaction)
        return counter
    }
    const ownModel = (facts: Pick<PreRenderFacts, "model" | "apiModelID">): RequestModelObservation =>
        ({ providerId: facts.model.providerID, modelId: facts.model.id, apiModelId: facts.apiModelID })
    const priceRevision = async (slot: RecordsSession, prep: PricingPreparation, basis: PolicyBasis,
        revision: number, counter: OverflowTokenCounter, cuts: readonly Cut[], current?: () => boolean, fullView = !prep.request?.view || prep.request.view.anchorIndex < 0,
        body: OrdinaryBodyCounterDescriptor | null = counterBody(slot, counter)) => {
        const facts = slot.accounting!, original = accountingDelta(basis.view.commits.find((c) => c.revision === revision)?.delta)
        if (!original || !cuts.length) throw new Error("ICM application has no usable reading/prepared scope; retain the queue")
        await inputs(slot, prep, cuts, [counter], basis.view, current)
        const activeInputs = (basis: PolicyBasis) => basis.policyGraph.appliedInputs.flatMap((entry) => !entry.masked && entry.record ? [entry.record] : [])
        const newWithholding = original.management && basis.view.records.some((r) => r.createdSeq === revision && (r.meta as any)?.kind === "withholding")
        const pair = await Promise.all([revision - 1, revision, ...(newWithholding ? [revision] : [])].map((r, i) =>
            applicationBasisAt(basis, r, slot.ownerState.blockLabelHighWater, i === 2 ? revision : undefined)))
        check(current)
        const rendered = pair.map((basis) => renderApplicationViews({ basis, counter,
            finished: { graph: basis.policyGraph.graph, regions: basis.policyGraph.regions, state: slot.ownerState },
            effects: { representation: "bound-real", totalDelta: 0, preAnchorDelta: 0, postAnchorDelta: 0, credit: 0,
                perIntentSummaryAfter: new Map(), perIntentSiblingDelta: new Map() },
            beforeInputs: activeInputs(basis), afterInputs: activeInputs(basis),
        }, policy(slot), config, logger))
        const [before, after, managementAfter = after] = rendered.map((value) => value.after)
        const inputPrices: Preparation["inputPrices"] = new Map()
        // R-123: these pricers are non-strict and the delta is cached (repair) or stored (correction), so a failed
        // count's bytes are marked on it.
        const degraded: string[] = []
        // CP-ctx-085 C-6: the repriced guard outcome, ORed across this counter's cuts as value() does
        // (`:1011`), from the `after` pricing only. revalue's correction installs with it.
        const guard = { withheldCredit: false, degraded: false }
        const values = cuts.map((cut) => {
            const partition = applicationPartition(before, cut, after), key = inputPriceKey(cut, counter), cached = prep.inputPrices.get(key)!
            const afterInputs = applicationInputPrices(cached.values, activeInputs(pair[0]), activeInputs(pair[1]), after, counter, original.inputTransitions ?? [])
            const scope = { facts, pending: pending(slot, cut, counter), counter, reading: cut as Reading,
                anchorMessageID: partition.anchorMessageId, covered: fullView ? null : partition.preAnchorMessageIds }
            const reading = prep.facts.reading, currentCut = reading?.assistantMessageID === cut.assistantMessageID && reading.revision === cut.revision
            const price = (after: WithParts[]) => priceApplicationChange(policy(slot), before, after, counter, partition,
                markedRestoration(restorationPricer({ ...scope, inputs: afterInputs }), degraded, "revision-price"),
                currentCut ? readingCount(reading!) - creditAfterReading(facts, reading, counter.kind, undefined, undefined, revision,
                    enrollmentReading(facts, reading) ? "current" : "historical", resolveRemovalRoute(policy(slot), before)).pre : null,
                { restorationBefore: markedRestoration(restorationPricer({ ...scope, inputs: cached.values }), degraded, "revision-price")(before) })
            const priced = price(after)
            guard.withheldCredit ||= priced.guard.withheldCredit
            guard.degraded ||= priced.guard.degraded
            inputPrices.set(key, { ...cached, values: afterInputs })
            const delta = cut.revision === undefined ? { ...priced.delta, pre: Math.min(0, priced.delta.pre), post: priced.delta.total - Math.min(0, priced.delta.pre) } : priced.delta
            const managed = original.management ? (managementAfter === after ? priced : price(managementAfter)) : undefined
            // CP-ctx-094 C-4, in memory only: the queue-only change as its own removal guard credits it.
            const managementCredited = managed && (cut.revision === undefined ? Math.min(0, managed.guard.preDelta) : managed.guard.preDelta) + managed.guard.postDelta
            // CP-ctx-094 C-5, in memory only: the whole revision's change as its removal guard credits it.
            const credited = (cut.revision === undefined ? Math.min(0, priced.guard.preDelta) : priced.guard.preDelta) + priced.guard.postDelta
            return { delta, management: original.management && { ...original.management, total: managed!.delta.raw.total }, managementCredited, credited,
                scope: { ...cut, pre: delta.pre, post: delta.post, removal: priced.removal,
                beforePost: priced.before.post, restoration: delta.restoration } }
        })
        check(current)
        return { delta: { ...values[0].delta, counter: counter.kind, body: body ?? undefined, management: values[0].management,
            inputTransitions: original.inputTransitions, scopes: values.map((value) => value.scope), ...(degraded.length ? { degraded } : {}) },
            inputPrices, before, beforeBasis: pair[0], rendered: rendered[1], guard, managementCredited: values[0].managementCredited,
            credited: values[0].credited }
    }
    const reprice = async (slot: RecordsSession, prep: Preparation, shown: CountingView, counter: OverflowTokenCounter, current?: () => boolean) => {
        const reading = prep.facts.reading, facts = slot.accounting!
        if (reading?.revision === undefined) return
        const indexed = accountingPriceIndex(facts, counter.kind)
        const missing = [...facts.commits.values()].filter((commit) => commit.revision > reading.revision! &&
            accountingDelta(commit.delta) && !indexed.has(commit.revision))
        if (!missing.length) return
        const fresh = await readPolicyView(context, prep.facts.sessionID, slot, config, logger, undefined, current)
        check(current)
        if (fresh.basis.revision !== facts.expectedRevision) throw new IcmV2Superseded("ICM counter repair basis moved")
        for (const commit of missing.sort((a, b) => a.revision - b.revision)) {
            const { delta, inputPrices } = await priceRevision(slot, prep, fresh.basis, commit.revision, counter, [reading], current, shown.anchorIndex < 0)
            check(current)
            // Recomputed ICM commit metadata only; no Core write, secondary ledger or raw cache.
            facts.commits.set(commit.revision, { ...commit, valuations: [...commit.valuations ?? [], delta] })
            for (const [key, price] of inputPrices) prep.inputPrices.set(key, { ...price, proof: inputProof(facts, counter) })
        }
    }
    const bind = (slot: RecordsSession, prep: Preparation, view: CountingView) => {
        const state = policy(slot)
        if (prep.selected) {
            const message = view.messages.find((message) => message.info.id === prep.selected!.info.id) ?? prep.selected.message
            const limit = state.modelContextLimit
            state.modelContextLimit ??= Infinity
            try { updateContextUsage(state, { ...config, contextAwareness: { ...config.contextAwareness, enabled: true } }, logger,
                // The presented copy carries no step-finish part, so it cannot match the binding
                // preRender accepted from this same reading row. Currency identity reads that row (R-92).
                view.messages, new Set(), false, { selected: { ...prep.selected, message }, currencySelected: prep.selected, deferPhasePolicy: true,
                    positionGrowth: true, resumeUnestablished: state.accumulationNeedsDerive, accumulate: config.contextAwareness.enabled,
                    journalReconciliation: noJournal }) }
            finally { state.modelContextLimit = limit }
            return resolveStepOverflowCounter(state, config, view.messages)
        }
        // No reading selected: the request is counted whole (`kernel`), in its own route's Q (F-3).
        return wholeRequestCounter(state, ownModel(prep.facts))
    }
    const forecastView = (valuation: SessionState, view: CountingView, counter: OverflowTokenCounter, request: LLMRequest | undefined,
        fullView: boolean | undefined, anchorIndex: number, anchorOutputInBase = 0) => projectOverflow(valuation, { ...config, compactionAuto: false,
            contextAwareness: { ...config.contextAwareness, overflowProtection: { ...config.contextAwareness.overflowProtection, enabled: true } } },
            // CP-ctx-094 C-1: always explicit here, never the counting view's copied row usage: the reading's visible
            // output, passed by the kernel only for an undebited base, bounds the reading row's own call input the
            // growth walk may leave out. 0 (a net base, no reading, the whole-view count) declines the omission.
            view.messages, new Set(), counter, { offCharge: 0, actualPresentation: true, anchorIndex, anchorOutputInBase,
                prefixTexts: fullView && request ? [
                    ...request.system.flatMap((part) => part.type === "text" ? [part.text] : []),
                    ...(request.tools.length ? [JSON.stringify(request.tools)] : []),
                ] : [] })
    /** R88: no provider base is admitted. Reuse R54's complete-view walk with an empty local additive base, not a
     * fabricated usage reading: the whole request as sent. The live D/HOLD/statistics are untouched; raw bytes already
     * in this request must not also acquire historical restoration debt. The whole view, unanchored: a raw reading
     * that was never established must not narrow the walk to its suffix. */
    const completeView = (base: SessionState, view: CountingView, counter: OverflowTokenCounter, request: LLMRequest | undefined): Counted => {
        const valuation = cloneStateForValuation(base)
        setContextCount(valuation, { count: 0, usagePct: null, provenance: "derived", basis: { kind: "carry" } })
        valuation.contextCountBasis = null
        // F-3 review 1 (CP-ctx-058 §5.4): the whole-request transaction this counter was resolved from, carried on THIS
        // valuation only, so a count failure inside the walk records its degraded status, original P and term on it. A
        // copy per count, with an empty base and no historical charge: it is never bound to the live E bookkeeping, and
        // no earlier reading's transaction is borrowed. A resolution-time failure it already holds is kept.
        const resolved = wholeRequests.get(counter)
        const transaction: OverflowProjectionTransaction | undefined = resolved && { ...resolved, base: 0, degradation:
            resolved.degradation && { ...resolved.degradation, terms: [...resolved.degradation.terms],
                droppedCandidates: [...resolved.degradation.droppedCandidates] } }
        valuation.overflowBoundEffects = { fullProjectionRequired: true, growthCharge: 0, ...(transaction ? { transaction } : {}) }
        valuation.contextAwareness.overflowReasoningCarry = 0
        valuation.lastCompaction = 0; valuation.icmPopulation = undefined
        valuation.modelInputLimit ??= Infinity; valuation.modelContextLimit ??= Infinity
        const projection = forecastView(valuation, view, counter, request, true, -1)
        return { counter, restoration: () => 0, figure: projection?.projected ?? 0, projection, degradation: transaction?.degradation ?? null }
    }
    /** The estimate a counted figure publishes. Its currency is the transaction it was counted in: the step's bound one
     * on the reading path, or (F-3 review 2) a qualified whole count's own, whose gate compares its P = Q with E. An
     * unqualified whole count keeps the incumbent's kind with an open gate, as before. A degraded count (review 1) is
     * reported by its §5.4 status, never solely as the profile that failed, and its after amount is withheld: E's plan
     * subtracted from a byte-substituted figure would be the mixed basis §5 exists to close. */
    const estimateOf = (result: Counted, bound: OverflowProjectionTransaction | null | undefined): NonNullable<SessionState["nextRequestEstimate"]> => {
        const whole = wholeRequests.get(result.counter), own = whole?.currency.profile ? whole : bound
        const degradation = result.degradation ?? null
        return { count: result.figure, currency: degradation?.status ?? own?.currency.identity ?? result.counter.kind,
            requiresPValuation: !!degradation || (own?.requiresPValuation ?? false),
            imageMediaTokens: result.projection?.components.imageMediaTokens ?? 0, ...(degradation ? { degradation } : {}) }
    }
    const kernel = async (slot: RecordsSession, prep: Preparation, view: CountingView, current?: () => boolean, counter = bind(slot, prep, view),
        change?: ApplicationCountingObservation & { state: SessionState }, request = prep.request?.request): Promise<Counted> => {
        const state = policy(slot)
        if (!prep.established || !prep.selected || !prep.facts.reading) {
            // Settled with no usable reading and no full-view requirement: no figure, as before. An unestablished
            // preparation (survival, `project`) is counted as the request sent, never as a 0 that hides overflow.
            if (prep.established && !prep.fullViewRequired) return { counter, restoration: () => 0, figure: 0, projection: null }
            return completeView(change?.state ?? state, view, counter, request)
        }
        // Anchor-absent: the reading's row is not in the request counted. Core never converts a refused attempt
        // (to-llm-message.ts refused rows) or an assistant with nothing to send, yet `ContextReadings.latest`
        // offers its usage: a content-filter retry, the first request on a fallback model after a refusal, or any
        // other row the request omits. Its base then measures a request whose every message is in this view too, and
        // the unanchored walk below would add them again (base + whole view, about 2x). Counted whole instead, as
        // R-88 counts a request with no admitted reading: base 0, in the serving route's whole-request currency
        // (F-3). An after-view without the anchor, before and after, is counted the same way. The reading's input
        // prices and the accepted applications' repricing still run first, as on every reading path: later anchored
        // requests read them.
        if (!change) { await inputs(slot, prep, [prep.facts.reading], [counter], undefined, current)
            await reprice(slot, prep, view, counter, current) }
        check(current)
        if (view.anchorIndex < 0) return completeView(change?.state ?? state, view,
            wholeRequests.has(counter) ? counter : wholeRequestCounter(state, ownModel(prep.facts)), request)
        const charge = change?.restoration ?? restoration(slot, prep, view, counter)
        const reading = prep.facts.reading, valuation = cloneStateForValuation(change?.state ?? state)
        const held = state.contextAwareness.lastTokenCountProvenance === "derived"
        const credit = creditAfterReading(slot.accounting!, reading, counter.kind, held ? prep.heldThrough : undefined,
            state.overflowBoundEffects.transaction?.base ?? undefined, undefined, undefined, resolveRemovalRoute(state, view.messages))
        valuation.lastCompaction = 0
        valuation.icmPopulation = undefined // Core has already selected this final view.
        valuation.modelInputLimit ??= Infinity
        valuation.modelContextLimit ??= Infinity
        const transaction = valuation.overflowBoundEffects.transaction
        // R-123: the degraded terms of the stored, cached or installed deltas this estimate is built from, recorded below
        // on the valuation's copy (CP-ctx-058 §5.4), as v1 records a failed restoration count on its live transaction. An
        // application's after-figure (`change`) records only its own counts, as before.
        const marks = new Set<string>()
        if (transaction?.base !== null && transaction?.base !== undefined) {
            transaction.base = Math.max(0, transaction.base - credit.pre - (change?.delta.pre ?? 0))
            for (const term of credit.degraded ?? []) marks.add(term)
        }
        valuation.overflowBoundEffects = { ...valuation.overflowBoundEffects,
            growthCharge: charge(view.messages, transaction), suppressionCharge: 0 }
        const absorbed = prep.absorbed, baseline = state.contextAwareness.postManagementBaseline
        // A held figure stands on the HOLD its last adopted installation armed.
        if (held && absorbed && baseline?.active && baseline.baselineCount === absorbed.adjustment.baselineCount)
            for (const term of absorbed.degraded ?? []) marks.add(term)
        const proof = absorbed && pricedAccountingCommit(slot.accounting!, absorbed.revision, counter.kind)
        if (held && view.anchorIndex >= 0 && absorbed && baseline?.active && baseline.baselineCount === absorbed.adjustment.baselineCount &&
            absorbed.counter === counter.kind && absorbed.reading?.assistantMessageID === reading.assistantMessageID &&
            absorbed.reading.revision === reading.revision && proof &&
            stableCanonicalJson(JSON.parse(JSON.stringify(proof))) === stableCanonicalJson(JSON.parse(JSON.stringify(accountingDelta(absorbed.delta, counter.kind))))) {
            valuation.overflowBoundEffects.growthCharge = Math.max(0, valuation.overflowBoundEffects.growthCharge - absorbed.restoration)
            // HOLD already includes this post-reading body mass; this walker prices it once in P.
            if (transaction?.base !== null && transaction?.base !== undefined)
                transaction.base = Math.max(0, absorbed.adjustment.count - absorbed.adjustment.postCount - credit.pre - (change?.delta.pre ?? 0))
        }
        // New or inherited carriers before the anchor were not in D. Presence in
        // THIS view, not metadata masking, is their final membership authority.
        if (view.anchorIndex >= 0) for (const carrier of slot.accounting!.carriers.values()) {
            if (reading.revision !== undefined && carrier.revision <= reading.revision) continue
            const priced = pricedAccountingCommit(slot.accounting!, carrier.revision, counter.kind)
            if (priced && (!priced.scopes || priced.scopes.some((scope) => scope.assistantMessageID === reading.assistantMessageID && scope.revision === reading.revision))) continue
            const message = view.messages.slice(0, view.anchorIndex + 1).find((message) => message.info.id === `ctx_${carrier.id}`)
            if (message) {
                // rpdeg review R3: positive growth, not removal credit. A failed count takes bytes, recorded on the
                // valuation's copy (CP-ctx-058 5.4), instead of the removal pricer's strict refusal; the message,
                // media and tool allowances are priced as before.
                const a = applicationPrice(valuation, [message], containedCounter(counter, transaction, "carrier-growth"), applicationPartition([]))
                valuation.overflowBoundEffects.growthCharge += a.pre + a.post
            }
        }
        // Template-only positive growth; shortening/off is never a forward credit.
        const facts = slot.accounting!, template = facts.template?.template
        const included = labelTemplateIncluded(prep.facts.sessionID, facts.labelState ?? slot.ownerState,
            template ?? null, reading.revision, facts.template)
        if (view.anchorIndex >= 0) {
            for (const message of labelGrowthScope(view, reading.assistantMessageID, included || !template?.emit)) for (const part of message.parts) {
                const atReading = message.info.id === reading.assistantMessageID
                // The final step's tools (and their labels) are already growth. R's
                // trailing TEXT label, in contrast, was appended after generation.
                if (atReading && part.type === "tool" && anchorPartSide(message, part) !== "pre") continue
                const anchorText = atReading && part.type === "text"
                if (!anchorText && (included || !template?.emit)) continue
                // CP-ctx-087 C13 (Core CP-ocp-097 17.44): Core also labels a LOCAL errored terminal tool,
                // appending the label to its error.message; a provider-executed error is never labelled.
                const text = part.type === "text" ? part.text
                    : part.type === "tool" && part.state.status === "completed" ? part.state.output
                    : part.type === "tool" && part.state.status === "error" && (part as any).metadata?.providerExecuted !== true &&
                        typeof part.state.error === "string" ? part.state.error
                    : ""
                // A late emit-off/width change cannot erase a label already in
                // this request. R's text label was never in its measured output.
                const current = labelSuffix(text, template, anchorText)
                if (!current) continue
                const a = tryCount(counter, current)
                valuation.overflowBoundEffects.growthCharge += a.ok ? a.value : degradedTokens(transaction, "label-growth", current)
            }
        }
        if (!change) for (const term of marks) recordDegradation(transaction, term)
        // CP-ctx-094 C-1: the reading's output covers its own step's call inputs only while the base is that reading,
        // undebited: no application being valued here (`change`), no held (derived) count standing in for it (a
        // HOLD, or a held count whose commits a newer reading already covers), and no accounting commit since it (a
        // credited removal, which a cold re-entry without a HOLD can also carry). Each guards different evidence.
        // After any of these the base is a net figure, and how much of the original output it still holds cannot
        // be established from it (a removal can spend output; an added summary refills the total, not that
        // output), so the inputs keep their earlier charge. No numeric base: no omission.
        const commitSinceReading = () => {
            for (const revision of slot.accounting!.commits.keys())
                if (reading.revision === undefined || revision > reading.revision) return true
            return false
        }
        const outputHeld = !change && !held && typeof transaction?.base === "number" && !commitSinceReading()
            ? outputInBase(reading.tokens.output, transaction.base) : 0
        const projection = forecastView(valuation, view, counter, request, prep.fullViewRequired, view.anchorIndex, outputHeld)
        // CP-ctx-058 §5.4 on the reading path: a count failure in this walk is recorded on the valuation's own copy of
        // the step's transaction (`cloneStateForValuation`), never on the live ledger, and reaches the estimate, the
        // frame and the debug line through this result, as a whole count's does (`completeView`).
        return { counter, restoration: charge, figure: projection?.projected ?? 0, projection, degradation: transaction?.degradation ?? null }
    }
    const adapt = (slot: RecordsSession, prep: Preparation, request: LLMRequest, sources: Sources | undefined, transport: boolean,
        shells: ReadonlyMap<string, import("./shell-rows").ShellResultSpan> = slot.shellResultSpans, evidence = new Map<string, WithParts>(),
        model = policy(slot).replayedRequestModel ?? undefined) => {
        if (prep.selected) evidence.set(prep.selected.info.id, prep.selected.message)
        const template = slot.accounting?.template?.template
        // The policy (render) view precedes Core's row labels; the transport view carries them (defect B, b6f2549).
        return canonicalCountingView(request, prep.facts.reading, transport ? transportAnchor(sources!) : policyAnchor, sources, {
            sessionID: prep.facts.sessionID, shells, template, evidence,
            reasoning: slot.accounting?.reasoning, model, pendingLabels: !transport && template?.emit === true,
        })
    }
    /** Survival: Core stopped waiting for this request's preparation and it has not completed. The request is counted
     * whole from its own facts, as a settled preparation without a reading binds them (`prepare`): its window, its
     * serving model and no bound transaction or counter, so nothing of an earlier request's currency or window, and
     * nothing of a selection its continuity evidence may still veto. On a valuation: the live policy is the
     * preparation's to publish when it completes. */
    const unestablished = (slot: RecordsSession, input: Parameters<OwnerHooks["project"]>[0], held: SessionState = policy(slot)) => {
        const valuation = cloneStateForValuation(held), model = { providerID: input.model.providerID, modelID: input.model.id }
        bindCapacity(valuation, input.capacity)
        // The tuple that produced these limits is this request's, API identity included, as `prepare` binds it: an
        // earlier request's cached identity would hide an API-only identity (a DeepSeek gateway alias, or an `anthropic`
        // config alias such as `opus-5-5` for `claude-opus-5-5`) from the reply-room family (shared-utils.ts
        // servingRouteIdentity), which recognizes a cached API ID only for its own tuple.
        valuation.modelLimitsFor = { providerId: input.model.providerID, modelId: input.model.id, apiModelId: input.apiModelID }
        valuation.replayedRequestModel = model
        valuation.requestContext = { ...valuation.requestContext, sessionID: input.sessionID, servingModel: model, requestOnly: input.notices.requestOnly }
        valuation.overflowBoundEffects = { fullProjectionRequired: true, growthCharge: 0, projectionRefused: true }
        const view = adapt(slot, { facts: { ...input, reading: undefined }, selected: null, inputPrices: new Map() },
            input.request, input.sources, true, slot.shellResultSpans, new Map(), model)
        // The qualified counter marks the projection basis it counts in; a valuation shares that ledger with the live
        // policy, which this request does not own (as `cold-selection` and `revalue` isolate theirs).
        valuation.countedProjectionBasisIds = new Set(valuation.countedProjectionBasisIds)
        return { view, result: completeView(valuation, view, wholeRequestCounter(valuation, ownModel(input)), input.request) }
    }
    /** User shell rows after the reading's anchor whose span is not yet known: the evidence `counting` reads. */
    const unseenShellRows = (prep: Preparation, request: LLMRequest, sources: Sources | undefined, transport: boolean,
        shells: ReadonlyMap<string, import("./shell-rows").ShellResultSpan>) => {
        const anchor = (transport ? transportAnchor(sources!) : policyAnchor)(request.messages, prep.facts.reading)
        return request.messages.flatMap((message, index) => {
            const id = sources?.get(message)?.row ?? message.id
            return index > anchor && anchor >= 0 && id && !shells.has(id) && message.role === "user" &&
                message.content.some((part) => part.type === "text" && part.text.startsWith(USER_SHELL_PREFIX)) ? [id as SessionMessage.ID] : []
        })
    }
    const counting = async (slot: RecordsSession, prep: Preparation, request: LLMRequest, sources: Sources | undefined, transport: boolean, current?: () => boolean) => {
        const shells = new Map<string, import("./shell-rows").ShellResultSpan>(slot.shellResultSpans), evidence = new Map<string, WithParts>()
        const ids = unseenShellRows(prep, request, sources, transport, shells)
        const raw = ids.length ? await context.bodies(prep.facts.sessionID, ids, { presented: false }) : []
        check(current)
        for (const row of raw) {
            const span = shellResultSpan(row as StoredRow, [row as StoredRow])
            if (span) { shells.set(row.id as SessionMessage.ID, span); slot.shellResultSpans.set(row.id as SessionMessage.ID, span) }
            const mapped = mapRow(prep.facts.sessionID, row as StoredRow, span)
            if (mapped) {
                mapped.host = { row: { id: row.id, type: row.type, metadata: row.metadata,
                    description: typeof (row as StoredRow).description === "string" ? String((row as StoredRow).description) : undefined } }
                evidence.set(row.id, mapped)
            }
        }
        return adapt(slot, prep, request, sources, transport, shells, evidence)
    }
    // v1 records each request's model on every chat.params, whatever ICM's state (V `index.ts:187`). Behind a
    // readiness gate, a request prepared while an ICM application settled went unrecorded: its reading then
    // took the alias identity, the ordinary counter epoch flapped, and every operation staged in that step
    // was refused as stale for good. Core's project input carries this request's own model and API identity
    // even when its preparation was declined, so project records them before any gate.
    const observeRequest = (slot: RecordsSession,
        input: Pick<PreRenderFacts, "sessionID" | "model" | "apiModelID"> & { readonly assistantMessageID: string }) =>
        slot.policy && createReadingProvenanceHandler(new Map([[input.sessionID, slot.policy]]))({
            sessionID: input.sessionID, assistantMessageID: input.assistantMessageID,
            model: { ...input.model, api: { id: input.apiModelID } },
        })
    // Q-AX: the separate output budget is a fact of THIS request's serving route (N-3), from Core's own project input.
    const answer = (result: Awaited<ReturnType<typeof kernel>>, input: Pick<PreRenderFacts, "model" | "apiModelID">): Projection => ({
        figure: result.figure,
        overTrigger: !!result.projection && config.contextAwareness.overflowProtection.enabled && result.figure > result.projection.triggerThreshold,
        ...(separateOutputBudget({ providerId: input.model.providerID, modelId: input.model.id, apiModelId: input.apiModelID })
            ? { outputBudget: "separate" as const } : {}) })
    /** fix4: ICM's own timing never fails Core's project. A request whose figure cannot be established here (ICM's own
     * application unsettled, no preparation in this process, or a newer preparation or projection) is counted whole as
     * sent, from its own window and serving model, as the survival path counts it (`unestablished`), so the answer never
     * hides overflow. On a valuation: nothing is published for a request that does not own its preparation. */
    const whole = (slot: RecordsSession, input: Parameters<OwnerHooks["project"]>[0]) => answer(unestablished(slot, input).result, input)
    /** CP-ctx-103 A2 (review r6 finding 2; director's ruling): the projection's own read ended the lifetime of `slot`. On a
     * same-owner return (Core enrolled the session for ICM again) this one request keeps its figure and its floor: it
     * survives on a copy of the old entry holding the policy captured before its first await, bound as the session's
     * slot for this request only (the driver clears the binding at the next preparation, a set-aside and dispose). The
     * copy is never published: the entry stays set aside, nothing of its phase, queue, grants or notices reaches the
     * successor the next preparation restores, and its frame applies no staged queue (`whole` below). Any other end (a
     * takeover) is no binding: the request is counted whole and ICM proposes no floor on the old entry. */
    const survive = (slot: RecordsSession, held: SessionState, prep: Preparation, view: View | undefined,
        input: Parameters<OwnerHooks["project"]>[0]): RecordsSession => {
        if (!view || !options.survive || lifetimeEnded(view, slot.enrollment) !== "returned")
            throw new IcmV2Superseded("ICM projection's lifetime ended; the request is counted whole")
        const survivor = { ...slot, policy: held } as RecordsSession
        preparations.set(survivor, prep)
        options.survive(input.sessionID, survivor, input.revision)
        return survivor
    }
    const project: OwnerHooks["project"] = async (input) => {
        const slot = getSlot(input.sessionID), prep = preparations.get(slot)
        await observeRequest(slot, input)
        // A declined projection has no frame and no request data: an older attempt's view must not reach
        // this request's floor. It keeps this request's own input instead, so a late floor after ICM's
        // application has settled can project it and still withhold (F1, `reproject`).
        if (prep) { prep.frame = undefined; prep.request = undefined; prep.declined = input }
        try { assertIcmReady(context, input.sessionID, slot) }
        catch (error) { if (error instanceof IcmV2ReadinessDeclined) return whole(slot, input); throw error }
        if (!prep) return whole(slot, input)
        prep.declined = undefined
        // Survival. Core stops waiting for preRender at its 50 ms budget and then calls
        // project, so this request's preparation may still be running. Wait for it within this hook's waiting share;
        // past that, the request is counted whole from its own facts instead of answering 0 (`unestablished`).
        if (prep.settling) await settledWithin(prep.settling, icmHookWaitRemaining("project", input))
        try { return await projectRequest(slot, prep, input) }
        catch (error) {
            // F2: an own application that began across one of this projection's awaits declines it alike.
            if (error instanceof IcmV2ReadinessDeclined && preparations.get(slot) === prep) {
                prep.frame = undefined; prep.request = undefined; prep.declined = input
            }
            if (error instanceof IcmV2ReadinessDeclined || icmOwnTiming(error)) return whole(slot, input)
            throw error
        }
    }
    const projectRequest = async (slot: RecordsSession, prep: Preparation, input: Parameters<OwnerHooks["project"]>[0]) => {
        // Project's waits can let a newer preparation replace this one, or an own application begin: fence both before
        // the first write, so a superseded projection never clears the request that replaced it.
        check(() => preparations.get(slot) === prep && ownReady(input.sessionID, slot))
        // CP-ctx-103 A2 (review r6 finding 2): the policy this request counts and floors with, captured before its first
        // await. A projection whose own read ends the lifetime still answers, and survives on `target` (below).
        const held = policy(slot)
        let target = slot, survived = false
        const established = prep.established === true
        // Unestablished, the figure ignores the reading (`unestablished`). The floor still anchors its accounting record
        // on the frame's reading, so a withheld output's relief is credited against the reading it precedes: the reading
        // admitted by the preparation's own test (`usableReading`) on what is known now, never Core's raw reading.
        const data = { assistantMessageID: input.assistantMessageID, attempt: input.attempt, revision: input.revision,
            request: input.request, sources: input.sources,
            reading: established ? prep.facts.reading : slot.accounting ? usableReading(slot, input.reading) : undefined,
            view: undefined as CountingView | undefined, counter: undefined as OverflowTokenCounter | undefined,
            // B4: decided below from this preparation once its frame is complete; until then no queue applies on it.
            queueQualified: false,
            canWithhold: (id: string) => {
                const address = data.view?.addresses.get(id)
                return sameAccountingPresentation(target.accounting, data.revision) && address?.addressable === true &&
                    ![...target.accounting.effects?.values() ?? []].some(({ target }) => target.messageID === address.row &&
                        (target.callID === undefined || target.callID === address.callID))
            } }
        prep.request = data; prep.frame = undefined; held.nextRequestEstimate = null
        const ownsRequest = () => preparations.get(slot) === prep && prep.request === data
        // fix4 review B3: the established branch below awaits real reads (a revision refresh, shell evidence, applied-call
        // operands, a counter repair). They share project's one waiting share with the waits above; past it the request
        // is counted whole within Core's budget, and the abandoned work stops at its next fence without publishing.
        let expired = false
        const live = () => !expired && ownsRequest()
        const current = () => live() && sameAccountingPresentation(target.accounting, data.revision) && ownReady(input.sessionID, target)
        let view!: CountingView, result!: Awaited<ReturnType<typeof kernel>>
        // Counted whole: unestablished, or (fix4) established but ICM's accounting moved past this request's
        // presentation across an await. Either way the reading is not this figure's basis.
        let whole = !established
        if (!established) {
            // Past project's waiting share, this request's preparation has not completed (survival).
            ({ view, result } = unestablished(slot, input))
            data.view = view; data.counter = result.counter
        } else try {
            const bound = adapt(slot, prep, input.request, input.sources, true)
            data.view = bound
            data.counter = bind(slot, prep, bound)
            const work = (async () => {
                // A floor commit may move the revision; refresh facts and CP-077 authority
                // before the second projection, even if its preRender was skipped by a host.
                let refreshed = false
                if (!sameAccountingPresentation(target.accounting, input.revision) || prep.facts.revision !== input.revision) {
                    const debug = (message: string, detail?: unknown) => logger.debug(message, detail)
                    let facts = await ensureAccountingFacts(context, target, input, debug, live, "report")
                    check(live)
                    if (target.policy !== held) {
                        // This read ended the lifetime (the observer set the entry aside). On a same-owner return this one
                        // request survives on the old entry and its captured policy; any other end answers whole, unbound.
                        target = survive(slot, held, prep, facts, input); survived = true
                        facts = await ensureAccountingFacts(context, target, input, debug, live)
                        check(live)
                        if (facts?.population) target.population = facts.population
                        // Its reading belongs to the earlier enrollment, so, as R-88 counts a request with no admitted
                        // reading, the request is counted whole (below), on the survivor's refreshed presentation.
                        prep.facts = { ...input, reading: undefined }; data.reading = undefined
                        return { view: undefined, result: undefined, survived: true as const }
                    }
                    if (facts?.population) target.population = facts.population
                    prep.facts = { ...input, reading: usableReading(target, input.reading) }; data.reading = prep.facts.reading
                    refreshed = true
                }
                check(current)
                // One counting view per request (ordpath2 1a). The kernel prices on the view `bind` bound, as v1 binds and
                // prices on one array (`hooks.ts:2960`, `:3097`), unless that view's inputs moved: a refresh above (reading,
                // template) or a user shell row after the anchor whose span `counting` must still read. Otherwise `counting`
                // would rebuild the same view from the same inputs: `bind` writes policy state only, never the view, and
                // none of `adapt`'s inputs. A pending shell row binds on its user form, as before; every binding output is
                // the same for its counted form (host-v2-ordpath2-counting-view.test.ts).
                const counted = refreshed || unseenShellRows(prep, input.request, input.sources, true, target.shellResultSpans).length
                    ? await counting(target, prep, input.request, input.sources, true, current) : bound
                check(current); data.view = counted
                // Anchor-absent: the kernel counts this request whole, in the serving route's whole-request currency
                // (F-3). The request's own counter names that currency too, so every later reader of it (the late
                // counts-only token quote among them) quotes in the figure's currency, never the step's bound P (a legacy
                // HOLD's, for one).
                if (prep.selected && prep.facts.reading && counted.anchorIndex < 0 && !wholeRequests.has(data.counter!))
                    data.counter = wholeRequestCounter(held, ownModel(prep.facts))
                // F-3 review 3: with no reading selected the kernel counts the request whole and awaits nothing. That
                // synchronous count runs after the race below, so the waiting share bounds this projection's reads and
                // never sends a count it has already finished to be counted whole again (`unestablished`).
                if (!prep.selected || !prep.facts.reading) return { view: counted, result: undefined, survived: false as const }
                const priced = await kernel(target, prep, counted, current, data.counter)
                check(current)
                return { view: counted, result: priced, survived: false as const }
            })()
            if (!await settledWithin(work, icmHookWaitRemaining("project", input))) {
                expired = true
                work.catch(() => {})
                logger.debug("ICM projection ran past its waiting share; the request is counted whole", { sessionID: input.sessionID })
                throw new IcmV2Superseded("ICM projection ran past its waiting share")
            }
            const read = await work
            if (read.survived) {
                ;({ view, result } = unestablished(target, input, held))
                data.view = view; data.counter = result.counter; whole = true
            } else {
                view = read.view
                if (read.result) result = read.result
                else { result = await kernel(target, prep, view, current, data.counter); check(current) }
            }
        } catch (error) {
            // fix4 (the 100-session burst's 38 throws): this request still owns its preparation; only ICM's own commit
            // moved its accounting past the presentation Core rendered, a repair basis moved, or (review B3) its reads ran
            // past the waiting share. Core still sends this request, so it is counted whole as sent and published, as the
            // survival path does; its frame admits no queue, nor withholding at a presentation it no longer has.
            if (!icmOwnTiming(error) || !ownsRequest()) throw error
            ;({ view, result } = unestablished(target, input, held))
            data.view = view; data.counter = result.counter; whole = true
        }
        const state = held
        // R5: only the floor reads these (classify/resolveActive), so derive them at its first use
        // for this attempt instead of on every projection. The frame is dropped on the next attempt.
        let snapshot: ReturnType<typeof deriveCurrentCompressionSnapshot> | undefined
        let correlation: WithParts[] | undefined
        const correlated = () => {
            if (correlation) return correlation
            correlation = structuredClone(view.messages)
            for (const message of correlation) for (const part of message.parts) if (part.type === "text") {
                const suffix = (part as any).metadata?.icmFloorSuffix
                if (suffix && part.text.endsWith(suffix)) part.text = part.text.slice(0, -suffix.length)
            }
            return correlation
        }
        // B4: the floor applies a staged queue on this frame only when its own preparation was established with
        // the reading selected; installation() and the removal guard need both, and an unestablished figure
        // ignores the reading, so installing on it would overstate the next request's figure.
        // Anchor-absent, the figure is a whole count that ignores the reading too, so no queue applies on it either.
        const absent = !whole && !!prep.selected && !!prep.facts.reading && view.anchorIndex < 0
        // A survivor applies no staged queue: the old phase's queue is never executed after a return.
        data.queueQualified = !survived && !whole && !absent && !!prep.selected && !!prep.facts.reading
        prep.frame = { ...data, ...result,
            view,
            classify: async () => {
                const callback = input.request.messages.some((message) => message.content.some((part) =>
                    part.type === "text" && part.text.startsWith("<subagent ")))
                // Only a callback floor needs this pull. Pair over the complete raw segment:
                // an omitted launch and an already-consumed hidden callback still govern
                // one-to-one correlation. The final request governs candidate membership.
                const physical = callback ? await context.bodies(input.sessionID, undefined, { presented: false }) : []
                const raw = scopeOrderedHandoverBodies(physical)
                const evidence = new Map<string, WithParts>(raw.flatMap((row) => {
                    const mapped = mapRow(input.sessionID, row as StoredRow)
                    if (mapped) mapped.host = { row: { id: row.id, type: row.type, metadata: row.metadata,
                        description: typeof (row as StoredRow).description === "string" ? String((row as StoredRow).description) : undefined } }
                    return mapped ? [[row.id, mapped] as const] : []
                }))
                // Admission and its hash belong to raw source evidence, not Core's added
                // label part. Verify the CURRENT source part separately; raw provenance
                // cannot certify an in-place co-tenant edit or a managed representation.
                const outcomes = new Map(classifyAsyncCallbacks([...evidence.values()]))
                const { stripIcmMessageIdTags } = await import("../../messages/utils")
                const clean = target.accounting?.template?.template ? stripIcmMessageIdTags : (text: string) => text
                const shown = new Map(outcomes.size ? correlated().map((message) => [message.info.id, message]) : [])
                for (const [id, outcome] of outcomes) {
                    if (outcome.kind !== "classified") continue
                    const rawParts = evidence.get(id)?.parts.filter((part) => part.id === outcome.witness.partId) ?? []
                    const shownParts = shown.get(id)?.parts.filter((part) => part.id === outcome.witness.partId) ?? []
                    const rawPart = rawParts[0], shownPart = shownParts[0]
                    if (rawParts.length !== 1 || shownParts.length !== 1 || rawPart?.type !== "text" ||
                        shownPart?.type !== "text" || shownPart.text !== clean(rawPart.text)) {
                        outcomes.set(id, { kind: "not-classified", reason: "callback-presentation-mismatch" })
                        continue
                    }
                    // Core's existing source-only echo cleaning is predicted on a string
                    // copy, never applied to the request. Labels and other co-parts stay put.
                    outcomes.set(id, { ...outcome, value: { ...outcome.value,
                        bodyStart: clean(rawPart.text.slice(0, outcome.value.bodyStart)).length,
                        bodyEnd: shownPart.text.length - clean(rawPart.text.slice(outcome.value.bodyEnd)).length,
                    } })
                }
                return outcomes
            },
            resolveActive: () => buildManagementActiveView(state, view.messages,
                (snapshot ??= deriveCurrentCompressionSnapshot(state, view.messages)).raw.orderedToolCallIds),
            // Cost fix D3 (F1): the same view for the floor, materialized only for the calls it reads.
            activeOutputs: () => resolveManagementActiveOutputs(state, view.messages,
                (snapshot ??= deriveCurrentCompressionSnapshot(state, view.messages)).raw.orderedToolCallIds),
            canWithhold: data.canWithhold }
        // An unestablished projection bound no transaction: the live one is not this request's.
        const transaction = whole || absent ? undefined : state.overflowBoundEffects.transaction
        state.nextRequestEstimate = result.projection ? estimateOf(result, transaction) : null
        prep.estimate = state.nextRequestEstimate
        return answer(result, input)
    }
    const policyFigure = async (sessionID: string, request: LLMRequest): Promise<number | null> => {
        const slot = getSlot(sessionID), prep = preparations.get(slot)
        // D3: the row capture reads its figure past a suspended own application, never a running one.
        assertIcmReady(context, sessionID, slot, true)
        // No figure from an unestablished preparation: binding on it could accept a selection its continuity evidence
        // vetoes, and its counter and window may still be the previous request's (survival).
        if (!prep?.established || (!prep.selected && !prep.fullViewRequired)) return null
        const data = prep.request, current = () => preparations.get(slot) === prep && prep.request === data && ownReady(sessionID, slot, true)
        const view = await counting(slot, prep, request, undefined, false, current)
        const result = await kernel(slot, prep, view, current, undefined, undefined, request)
        check(current)
        // Anchor-absent, the kernel counted the request whole: the step's live transaction is not this figure's.
        const absent = !!prep.selected && !!prep.facts.reading && view.anchorIndex < 0
        policy(slot).nextRequestEstimate = estimateOf(result, absent ? undefined : policy(slot).overflowBoundEffects.transaction)
        return result.figure
    }
    /** A7-05: a request's prepared cut belongs to the preparation that produced it. Bind it when the
     * request's `prepared` hook begins, before any await (the floor's receipt read): a newer preparation,
     * of another row or another attempt of the same row, that replaces it meanwhile keeps its own cut, and
     * this request's no-project fallback observes with its own facts, never the newer request's. */
    const bindPrepared = (input: Parameters<OwnerHooks["prepared"]>[0]) => {
        // Capture only: an unmanaged session still fails where it always did, after the floor's read.
        let bound: RecordsSession | undefined
        try { bound = getSlot(input.sessionID) } catch { bound = undefined }
        const producer = bound && preparations.get(bound)
        return async () => {
            const slot = getSlot(input.sessionID), prep = slot === bound ? producer : undefined
            assertIcmReady(context, input.sessionID, slot)
            if (prep && preparations.get(slot) === prep)
                prep.prepared = { assistantMessageID: input.assistantMessageID, revision: input.revision }
            else if (prep)
                logger.debug("ICM prepared cut not published; a newer preparation replaced its request's", {
                    sessionID: input.sessionID, assistantMessageID: input.assistantMessageID, attempt: input.attempt })
            // Only a request project never observed, from a preparation that was not declined: a declined
            // preparation keeps the previous request's facts, which must not label or conflict with this one.
            if (prep && !policy(slot).ordinaryRequestObservations.has(input.assistantMessageID))
                await observeRequest(slot, { ...prep.facts, assistantMessageID: input.assistantMessageID })
        }
    }
    const prepared: OwnerHooks["prepared"] = (input) => bindPrepared(input)()
    const select: SelectAppliedCalls = (sessionID, input) => {
        const state = input.kind === "application" ? input.projected : policy(getSlot(sessionID))
        const counter = activeOrdinaryCounter(state)
        return { counter: { kind: counter.profileId, count: (text) => counter.count(text), countBatch: (texts) => counter.countBatch(texts) },
            suppressed: suppressedBlocks(state) }
    }
    const installation = (slot: RecordsSession, after: CountingView, projected: SessionState, delta: AccountingDelta,
        counter: OverflowTokenCounter, flags = { withheldCredit: false, degraded: false }, prep: PricingPreparation | undefined = preparations.get(slot), exceptRevision?: number): AccountingInstallation | undefined => {
        const reading = prep?.facts.reading
        const anchor = after.messages.findLast((message) => message.info.role === "assistant")?.info
        if (!prep?.selected || !reading || !anchor) return
        const restored = delta.restoration?.after ?? 0
        const credit = creditAfterReading(slot.accounting!, reading, counter.kind, undefined, undefined, exceptRevision, undefined,
            resolveRemovalRoute(projected, after.messages))
        const base = Math.max(0, readingCount(reading) - credit.pre - delta.pre)
        // R-123: the HOLD keeps the degraded terms of the delta and credit it is built from, for the figures built on it.
        const degraded = [...new Set([...delta.degraded ?? [], ...credit.degraded ?? []])]
        const post = estimatePostAnchorGrowth(projected, after.messages, { active: true, baselineCount: 0,
            baselineUsagePct: 0, overflowReasoningCarry: 0, anchorMessageId: reading.assistantMessageID,
            anchorCreatedAt: prep.selected.info.time?.created ?? 0 }, new Set(), counter, true, after.anchorIndex)
        const adjustment: RemovalAdjustment = { structureRevision: GUARDED_STRUCTURE_REVISION, preCount: base + restored,
            postCount: post, count: base + restored + post, preDelta: delta.pre, postDelta: delta.post, ...flags,
            baselineReasoningCarry: Math.max(0, projected.contextAwareness.overflowReasoningCarry -
                (anchor.id === reading.assistantMessageID ? prep.selected.info.tokens?.reasoning ?? 0 : 0)) }
        const local = cloneStateForValuation(projected)
        armPostManagementBaseline(local, after.messages, adjustment.count, 0, adjustment)
        const effects = prepareApplicationBaseline({ representation: "bound-real", totalDelta: 0, preAnchorDelta: 0,
            postAnchorDelta: 0, credit: 0, perIntentSummaryAfter: new Map(), perIntentSiblingDelta: new Map(), removalGuard: adjustment }, local, after.messages, true)
        return { anchor, adjustment: effects.removalGuard!, counter: counter.kind, reading, restoration: restored, ...(degraded.length ? { degraded } : {}) }
    }
    const value = async (input: RecordApplicationValuation, observe?: (after: ApplicationCountingObservation) => void, floor = false,
        additional: readonly OverflowTokenCounter[] = [], current?: () => boolean, subject?: RecordsSession): Promise<RecordApplicationValued> => {
        check(current)
        const sessionID = input.basis.mapped.messages[0]?.info.sessionID
        if (!sessionID) throw new Error("ICM valuation requires an invocation-local session")
        const slot = subject ?? getSlot(sessionID), prep = preparations.get(slot)
        if (!prep) throw new Error("ICM valuation requires the request's accounting binding")
        if (input.basis.revision >= (slot.accounting?.expectedRevision ?? 0)) await repair(slot, input.basis.view, prep.facts.reading, current)
        else if (slot.queueBasis !== input.basis) throw new Error("ICM application basis is not record-equivalent to the current request")
        check(current)
        const frame = prep.frame ?? prep.request
        const rendered = renderApplicationViews(input, policy(slot), config, logger)
        const beforeView = applicationCountingView(frame, rendered.before, rendered.before, frame?.revision !== input.basis.revision, subject ? prep.facts.reading : undefined)
        const afterView = applicationCountingView(frame, rendered.before, rendered.after, frame?.revision !== input.basis.revision, subject ? prep.facts.reading : undefined)
        if (!floor) for (const [view, raw] of [[beforeView, rendered.before], [afterView, rendered.after]] as const)
            for (const message of raw) if (!message.host?.row.nativeWindow && !view.messages.some((item) => item.info.id === message.info.id)) view.messages.push(message)
        const cuts = [prep.facts.reading, ...(!floor && prep.prepared ? [prep.prepared] : [])].filter((cut): cut is Cut => !!cut)
        // Clearing existing WH is representation recovery, not an application that
        // can spend a provider base. Native population changes can owe that clear
        // before ANY post-cut reading/preparation exists. Price the whole unbound
        // change, with no invented cut, pre-credit or management credit.
        if (!cuts.length && input.finished.purpose !== "withholding-recovery")
            throw new Error("ICM application has no usable reading/prepared scope; retain the queue")
        const pricingCuts = cuts.length ? cuts : [undefined]
        const counters = [...new Map([input.counter, ...(frame?.counter ? [frame.counter] : []), ...additional].map((counter) => [counter.kind, counter])).values()]
        await inputs(slot, prep, pricingCuts, counters, input.basis.revision >= prep.facts.revision ? input.basis.view : undefined, current)
        check(current)
        const deltas: AccountingDelta[] = []
        const observations: ApplicationCountingObservation[] = []
        let withheldCredit = false, degraded = false
        for (const counter of counters) {
            const scopes: NonNullable<AccountingDelta["scopes"]>[number][] = []
            let delta: AccountingDelta = { total: 0, pre: 0, post: 0, counter: counter.kind }, primary: AccountingDelta | undefined
            for (const cut of pricingCuts) {
                const partition = applicationPartition(beforeView.messages, cut, afterView.messages)
                const inputPrices = prep.inputPrices.get(inputPriceKey(cut, counter))?.values ?? []
                // rpdeg review R4: a token quote stays strict; any other application valuation refuses on a failed
                // restoration count, as its removal pricing does, rather than carrying unrecorded bytes into its
                // reading-relative delta, after-figure and installation.
                const scope = { facts: slot.accounting!, counter, reading: cut as Reading, strict: strictQuotes.has(counter) ? true : "valuation" as const,
                    pending: pending(slot, cut, counter),
                    anchorMessageID: partition.anchorMessageId,
                    covered: partition.preAnchorMessageIds.size ? new Set([...partition.preAnchorMessageIds, ...partition.preAnchorSummaryCarrierIds]) : null }
                const afterInputs = applicationInputPrices(inputPrices, input.beforeInputs, input.afterInputs, afterView.messages, counter)
                const restore = restorationPricer({ ...scope, inputs: afterInputs })
                const currentCut = !!cut && cut.assistantMessageID === prep.facts.reading?.assistantMessageID && cut.revision === prep.facts.reading.revision
                const base = prep.facts.reading ? readingCount(prep.facts.reading) - creditAfterReading(slot.accounting!, prep.facts.reading, counter.kind,
                    undefined, undefined, undefined, undefined, resolveRemovalRoute(policy(slot), beforeView.messages)).pre : 0
                const priced = priceApplicationChange(policy(slot), beforeView.messages, afterView.messages, counter, partition,
                    restore, currentCut ? base : null, { restorationBefore: restorationPricer({ ...scope, inputs: inputPrices })(beforeView.messages) })
                const { before, restoreBefore, removal, guard } = priced
                if (counter === counters[0]) { withheldCredit ||= guard.withheldCredit; degraded ||= guard.degraded }
                delta = priced.delta
                if (cut?.revision === undefined) { const pre = Math.min(0, delta.pre); delta = { ...delta, pre, post: delta.total - pre } }
                primary ??= delta
                if (cut) scopes.push({ ...cut, pre: delta.pre, post: delta.post, removal, beforePost: before.post, restoration: delta.restoration })
                if (cut === pricingCuts[0]) {
                    // CP-ctx-094 C-4: the guard's credited relief, on every route, as the B1 after-figure below admits it.
                    const credited = (cut?.revision === undefined ? Math.min(0, guard.preDelta) : guard.preDelta) + guard.postDelta
                    const observation = { view: afterView, restoration: restore, delta: { ...delta, counter: counter.kind }, relief: priced.relief, credited }
                    let figure: number | undefined
                    if (floor && frame?.counter?.kind === counter.kind && beforeView.anchorIndex >= 0 && afterView.anchorIndex < 0) {
                        // The change removes the reading's anchor. The kernel would count the after-view whole (anchor-
                        // absent), from no provider base, while the floor's before figure stands on that base: their
                        // difference is a change of basis, not relief, and could hide a change that adds tokens. The
                        // after-figure stays on the before figure's basis instead: the before figure less the relief this
                        // change may spend against it. That is the guard's admitted relief, additions keeping their sign
                        // (a debit the reading contradicts earns nothing, so a growing change offers no relief); against
                        // an unbound reading (R-76) no positive pre-reading debit, since its cut is unknown (review 2).
                        // A before figure that is missing or counted with byte-substituted terms is no basis: defer, and
                        // the floor offers withholding alone with the queue retained.
                        if (typeof frame.figure !== "number" || !Number.isFinite(frame.figure) || frame.degradation)
                            throw new FloorValuationDeferred("ICM floor after-figure has no counted before figure on the reading's basis; the queue is retained")
                        // CP-ctx-094 C-1: the floor sizes on the restored estimate (the figure plus what C-1 left out of
                        // it), so the after-figure starts there too; otherwise the add-back itself would read as relief.
                        figure = frame.figure + (frame.projection?.anchorInputCovered ?? 0) - credited
                    } else if (floor && frame?.counter?.kind === counter.kind) {
                        const afterPartition = applicationPartition(afterView.messages, cut)
                        // Projection owns AFTER coverage; the writer's R72 closure above stays on its BEFORE cut.
                        // An after-view without the anchor, before and after (a frame already counted whole), is counted
                        // whole by the kernel too (anchor-absent).
                        const counted = await kernel(slot, prep, afterView, current, counter, { ...observation, state: rendered.afterState,
                            restoration: restorationPricer({ ...scope, inputs: afterInputs, covered: afterView.anchorIndex < 0 ? null :
                                new Set([...afterPartition.preAnchorMessageIds, ...afterPartition.preAnchorSummaryCarrierIds]) }) })
                        // rpdeg review R4: the kernel contains a failed additive count in bytes, recorded on the valuation's
                        // copy (CP-ctx-058 5.4). An application's after-figure is a management count: refuse rather than
                        // return a byte-substituted figure with no record.
                        if (counted.degradation) throw new ProjectionValuationError(
                            `the projection currency (${counter.kind}) could not price the application's after-figure (${counted.degradation.terms.join(", ")}); the queue is unvalued in P and must be retained`)
                        figure = counted.figure
                    }
                    observations.push({ ...observation, ...(figure === undefined ? {} : { figure }) })
                }
            }
            deltas.push({ ...(primary ?? delta), counter: counter.kind, body: counterBody(slot, counter) ?? undefined, scopes })
        }
        const original = { effects: input.effects, state: input.finished.state }
        const raw = deltas[0].raw ?? deltas[0], management = input.finished.purpose === "withholding-recovery" ? 0 : raw.total, credit = Math.max(0, management)
        let effects: RecordApplicationValued["effects"] = { ...input.effects, totalDelta: raw.total, preAnchorDelta: raw.pre, postAnchorDelta: raw.post,
            credit, removalGuard: undefined, removalAccounting: undefined }
        // Preserve the raw report while the existing v1 install receives the
        // conservative reading-relative occupancy, not raw removal from unseen restoration.
        let savedCount = policy(slot).contextAwareness.lastTokenCount
        const installed = installation(slot, afterView, rendered.afterState, deltas[0], input.counter, { withheldCredit, degraded })
        if (installed) {
            savedCount = installed.adjustment.count
            effects = { ...effects, removalGuard: installed.adjustment,
                // CP-ctx-094 C-5: what the installed count credits, as the removal guard admitted it. The
                // adjustment above partitions the RAW total (`restoration-pricing.ts` composeReadingDelta), so its
                // pre/post sum is not this; a contradicted removal credits nothing however much it removed.
                ...(typeof observations[0]?.credited === "number" ? { creditedRelief: observations[0].credited } : {}),
                ...(input.finished.purpose === "withholding-recovery" ? { acceptedInstallation: installed } : {}) }
        }
        // N-5: every caller's projected state already ran v1's install, which credits the estimate and
        // folds it (V `lib/state/staged-queue.ts:1617,2686-2687`; `lib/commands/sweep.ts:536-538`): the
        // estimate sits in the total and the counter is 0. Only the total trades the estimate for this
        // kernel's credit; correcting the counter too left max(0, credit - estimate) for the next fold.
        const state = { ...input.finished.state, accumulationAnchor: accumulationAnchorFor(policy(slot), savedCount), stats: { ...input.finished.state.stats,
            totalManageTokens: Math.max(0, original.state.stats.totalManageTokens - original.effects.credit + credit) },
            // R-92: v1 saves the accepted binding with every write; an application commit carries it.
            readingBinding: readingBindingFor(policy(slot)) }
        // CP-ctx-090 C8: input and result timelines; an input transition keeps its earlier key bytes.
        type Applied = { readonly id: string; readonly field: "tool.input" | "tool.output"; readonly target: { readonly messageID: string; readonly callID: string } }
        const keyed = (records: typeof input.beforeInputs) => new Map(records.flatMap((record): [string, Applied][] =>
            record.kind === "replace" && (record.field === "tool.input" || record.field === "tool.output") && typeof (record.target as { callID?: unknown }).callID === "string"
                ? [[`${record.target.messageID}\0${(record.target as { callID: string }).callID}\0${record.field}`, record as unknown as Applied]] : []))
        const beforeIDs = keyed(input.beforeInputs), afterIDs = keyed(input.afterInputs)
        const transitions = [...new Set([...beforeIDs.keys(), ...afterIDs.keys()])].flatMap((key) => {
            const before = beforeIDs.get(key), after = afterIDs.get(key), record = before ?? after!
            const present = (messages: WithParts[]) => messages.some((message) => message.info.id === record.target.messageID &&
                message.parts.some((part) => part.type === "tool" && part.callID === record.target.callID))
            if (!present(beforeView.messages) && !present(afterView.messages)) return []
            return before?.id === after?.id ? [] : [transitionKey(record.target.messageID, record.target.callID, before?.id ?? null, after?.id ?? null, record.field)]
        })
        const delta = { ...deltas[0], inputTransitions: transitions, management: { total: management, epoch: state.stats.counterEpoch ?? null },
            currencies: deltas.slice(1).map((delta) => ({ ...delta, inputTransitions: transitions })) }
        if (input.finished.withholding?.retire.length) effects = { ...effects, acceptedProducts: {
            outputAuthority: rendered.afterState.outputAuthority, manage: rendered.afterState.manage,
            accumulationAnchor: state.accumulationAnchor ?? undefined,
            withholding: { calls: rendered.afterState.overflowWithheldCallIds, outputs: rendered.afterState.overflowWithheldOutputs,
                keys: rendered.afterState.overflowWithheldRegionKeys, regions: rendered.afterState.overflowWithheldRegions },
        } }
        if (installed && !floor) prep.installation = { ...installed, delta }
        check(current)
        // Publish only with a successful return, after every count/state calculation.
        if (observe) for (const observation of observations) observe(observation)
        // CP-ctx-096: the after-render's block suppression, for the restore selection's advance at installation.
        return { delta, state, effects, suppressed: new Set(rendered.afterState.renderSuppressedBlockIds) }
    }
    const valueApplication: ValueIcmApplication = (input, observe, current) => value(input, observe, false, [], current)
    const adoptInstallation = (sessionID: string, installed: AccountingInstallation | undefined, delta: unknown, revision: number, subject?: RecordsSession) => {
        const slot = subject ?? getSlot(sessionID), prep = preparations.get(slot)
        if (!installed) return
        armPostManagementBaseline(policy(slot), [{ info: installed.anchor, parts: [] }], installed.adjustment.count, 0, installed.adjustment)
        if (prep) { prep.heldThrough = revision; prep.absorbed = { ...installed, delta, revision } }
    }
    const api: IcmV2Accounting = {
        preRender, project, prepared, bindPrepared, policyFigure, select, valueApplication,
        valueFloorApplication: (input, observe, current) => value(input, observe, true, [], current),
        request: (slot: RecordsSession) => { const prep = preparations.get(slot); return prep?.frame ?? prep?.request },
        async reproject(slot: RecordsSession, alive: () => boolean = () => true) {
            // Nothing when a projection exists, or a newer preparation replaced the declined one.
            const prep = preparations.get(slot), input = prep?.declined
            if (!prep || !input || prep.request) return
            // F6: price the rejected request on its own attempt's reading, model/counter and capacity. A
            // preRender skipped behind the application left an older preparation, and an equal presentation
            // revision does not prove equal request facts. Preparing the same reading again is a re-render's
            // repetition; preparation fences itself against a newer one at each await.
            const { assistantMessageID: _id, attempt: _attempt, request: _request, sources: _sources, ...facts } = input
            const made = await prepare(facts)
            // F8: past the floor's share of its budget, or once a newer preparation exists, the continuation
            // stops here; project's entry would otherwise clear a newer request's projection.
            if (!alive() || preparations.get(slot) !== made) return
            await project(input)
            // A projection that finished after its floor answered leaves that floor no request.
            if (!alive() && preparations.get(slot) === made) { made.frame = undefined; made.request = undefined; made.declined = input }
        },
        getFrame: (sessionID: string) => preparations.get(getSlot(sessionID))?.frame,
        async quote(slot, counter, remaining, valid) {
            const prep = preparations.get(slot), data = prep?.request, start = now()
            if (!prep || !data?.view || !(remaining > 0)) return null
            const current = () => (!valid || valid()) && getSlot(prep.facts.sessionID) === slot && preparations.get(slot) === prep && prep.request === data &&
                sameAccountingPresentation(slot.accounting, data.revision) && now() - start <= remaining
            // fix4: a quote past its floor budget, or for a request or presentation that moved, is no quote, as for
            // tokenQuote and readBasis: the floor then proposes nothing rather than counting a floor failure.
            try { await inputs(slot, prep, [prep.facts.reading], [counter], undefined, current); check(current) }
            catch (error) { if (error instanceof IcmV2Superseded) return null; throw error }
            return { view: data.view, restoration: restoration(slot, prep, data.view, counter), delta: { total: 0, pre: 0, post: 0, counter: counter.kind } }
        },
        finishFloor(slot, after, projected, delta, counter, state, guard) {
            const installed = installation(slot, after, projected, delta, counter, guard && { withheldCredit: guard.withheldCredit, degraded: guard.degraded })
            const local = cloneStateForValuation(projected), count = installed?.adjustment.count ?? local.contextAwareness.lastTokenCount
            if (!local.contextAwareness.managementPhaseActive) enterOverflowPhase(local, count, logger)
            return { state: { ...state, activated: local.contextAwareness.activated, initManagementUsedThisEpoch: local.initManagementUsedThisEpoch,
                accumulationAnchor: accumulationAnchorFor(local, count) }, installation: installed }
        },
        adoptFloor(sessionID, installed, delta, revision) {
            const slot = getSlot(sessionID)
            if (!policy(slot).contextAwareness.managementPhaseActive) enterOverflowPhase(policy(slot), installed?.adjustment.count ?? policy(slot).contextAwareness.lastTokenCount, logger)
            adoptInstallation(sessionID, installed, delta, revision)
        },
        adoptRecovery(sessionID, value, revision) {
            const prep = preparations.get(getSlot(sessionID))
            if (prep) { prep.inputPrices.clear(); prep.frame = undefined; prep.request = undefined; prep.declined = undefined }
            adoptInstallation(sessionID, value.effects.acceptedInstallation, value.delta, revision)
        },
        async tokenQuote(slot: RecordsSession, budgetRemainingMs: number, valid): Promise<AccountingTokenQuote | null> {
            const prep = preparations.get(slot), data = prep?.request, shown = data?.view, start = now()
            if (!prep || !data || !shown || !(budgetRemainingMs > 0) || !sameAccountingPresentation(slot.accounting, data.revision)) return null
            const candidates: OverflowTokenCounter[] = [], p = data.counter
            if (p && !overflowCounterForKind(p.kind)) candidates.push(p)
            try { const ordinary = activeOrdinaryCounter(policy(slot))
                if (ordinary.profileId !== LEGACY_BODY_PROFILE_ID) candidates.push({ kind: ordinary.profileId,
                    // S3c: the count memo (accounting/count-memo.ts) answers this quote's repeated large texts.
                    count: (text) => memoBodyCount(ordinary, text), countBatch: (texts) => memoBodyCount(ordinary, texts) })
            } catch { /* No usable ordinary profile; the explicit generic quote remains available. */ }
            candidates.push(overflowCounterForKind("claude2")!)
            for (const source of new Map(candidates.map((counter) => [counter.kind, counter])).values()) {
                const current = () => (!valid || valid()) && getSlot(prep.facts.sessionID) === slot && preparations.get(slot) === prep && prep.request === data && data.view === shown &&
                    sameAccountingPresentation(slot.accounting, data.revision) && now() - start <= budgetRemainingMs
                const counter: OverflowTokenCounter = { kind: source.kind, count: (text) => source.count(text), countBatch: (texts) => source.countBatch(texts) }
                strictQuotes.add(counter) // A failed token quote NEVER silently degrades to bytes.
                const cut = prep.facts.reading, old = prep.inputPrices.get(inputPriceKey(cut, counter)), facts = slot.accounting
                const pull = (facts.appliedRevision ?? 0) > (cut?.revision ?? 0) &&
                    (old?.activity !== facts.appliedRevision || old?.proof !== inputProof(facts, counter))
                const measured = prep.inputReadMs
                // Targeted AP pricing is not a whole-history CB4 read. Unknown cost
                // admits this rare activity-triggered pull; elapsed time still gates publication.
                if (pull && measured !== undefined && measured > budgetRemainingMs - (now() - start)) return null
                try {
                    await inputs(slot, prep, [cut], [counter], undefined, current)
                    if (pull && (await context.view(prep.facts.sessionID, { presented: false })).revision !== slot.accounting?.expectedRevision) return null
                    check(current)
                    const restore = restoration(slot, prep, shown, counter)
                    applicationPrice(policy(slot), shown.messages, counter, applicationPartition(shown.messages, cut))
                    check(current)
                    return { counter, basis: source.kind === "claude2" ? "generic-token-estimate" : "profile", view: shown,
                        restoration: (messages) => { const n = restore(messages); check(current); return n },
                        valueApplication: (input, observe, guard) => { check(current); if (input.basis.revision !== input.basis.view.revision ||
                             (!sameAccountingPresentation(slot.accounting, input.basis.revision) && input.basis !== slot.queueBasis)) throw new Error("ICM token quote basis moved")
                              return value(input, observe, true, [counter], () => current() && (!guard || guard())) } }
                } catch (error) { if (!current()) return null; logger.debug("ICM token quote unavailable", { error: String(error) }) }
            }
            return null
        },
        async readBasis(slot: RecordsSession, budgetRemainingMs: number, valid): Promise<PolicyBasis | null> {
            const start = now(), id = policy(slot).sessionId, measured = slot.lastPolicyReadMs
            if (!id || !(budgetRemainingMs > 0) || measured === null || !Number.isFinite(measured) || measured < 0 || measured > budgetRemainingMs) return null
            const prep = preparations.get(slot), head = Math.max(slot.latestViewRevision ?? 0, slot.accounting?.expectedRevision ?? 0)
            const current = () => (!valid || valid()) && getSlot(id) === slot && preparations.get(slot) === prep &&
                Math.max(slot.latestViewRevision ?? 0, slot.accounting?.expectedRevision ?? 0) === head && now() - start <= budgetRemainingMs
            const result = await readPolicyView(context, id as Session.ID, slot, config, logger, undefined, current)
            return now() - start <= budgetRemainingMs ? result.basis : null
        },
        async revalue(sessionID: string, view: View, revision: number, cold?: RevaluationSubject) {
            const live = cold?.slot ?? getSlot(sessionID), source = cold?.preparation ?? preparations.get(live), original = accountingDelta(view.commits.find((c) => c.revision === revision)?.delta)
            if (!source || !original) throw new Error("ICM correction has no original revision valuation")
            const slot = { ...live, policy: cloneStateForValuation(policy(live)) }, prep = { ...source, inputPrices: new Map(source.inputPrices) }
            slot.policy.toolParameters = new Map([...slot.policy.toolParameters].map(([id, entry]) => [id, { ...entry }]))
            slot.policy.countedProfileIds = new Set(slot.policy.countedProfileIds)
            slot.policy.countedProjectionBasisIds = new Set(slot.policy.countedProjectionBasisIds)
            const request = source.request, current = () => (cold || getSlot(sessionID) === live && preparations.get(live) === source) && source.request === request &&
                Math.max(live.latestViewRevision ?? 0, live.accounting?.expectedRevision ?? 0) <= view.revision
            const fresh = await readPolicyView(context, sessionID as Session.ID, slot, config, logger, undefined, current, cold?.operation ?? icmApplication(live), true)
            if (fresh.basis.revision !== view.revision) throw new Error("ICM correction basis moved")
            if (cold) slot.ownerState = cold.state
            await repair(slot, fresh.basis.view, prep.facts.reading, current)
            const registry = policy(slot).ordinaryCounters, prices = []
            for (const [index, value] of [original, ...original.currencies ?? []].entries()) {
                const descriptor = value.body ?? (index === 0 ? epochBodyDescriptor(original.management?.epoch) : null)
                if (descriptor) await registry.prepareDescriptor(descriptor)
                const selected = descriptor ? registry.resolveDescriptor(descriptor) :
                    value.counter === registry.legacy.profileId ? registry.legacy : null
                const counter = selected && selected.profileId === value.counter ? { kind: selected.profileId,
                    count: (text: string) => selected.count(text), countBatch: (texts: string[]) => selected.countBatch(texts) } :
                    !descriptor ? overflowCounterForKind(value.counter ?? "") : null
                if (!counter && index === 0) throw new Error("ICM ordinary body counter for the accepted epoch is unavailable")
                if (!counter) continue // Missing historical P is not missing supported E.
                try {
                    prices.push({ ...await priceRevision(slot, prep, fresh.basis, revision, counter, (value.scopes ?? original.scopes ?? []).map((cut) =>
                        ({ assistantMessageID: cut.assistantMessageID as Reading["assistantMessageID"], revision: cut.revision })), current,
                        undefined, descriptor ?? null), counter })
                } catch (error) {
                    check(current)
                    if (index === 0) throw error
                    logger.debug("ICM historical counterpart correction unavailable; current-counter repair remains available", { counter: value.counter })
                }
            }
            check(current)
            const primary = prices[0], deltas = prices.map((price) => price.delta), rendered = primary.rendered
            const after = applicationCountingView(prep.request, primary.before, rendered.after, prep.request?.revision !== revision - 1, cold ? prep.facts.reading : undefined)
            if (view.commits.find((c) => c.revision === revision)?.authorKind === "tool-call")
                for (const message of rendered.after) if (!message.host?.row.nativeWindow && !after.messages.some((m) => m.info.id === message.info.id)) after.messages.push(message)
            // CP-ctx-085 C-6: the correction's own repriced guard outcome, not the defaults: the accepted
            // correction's effects replace the initial ones (records/tool-bridge.ts), so the HOLD and the
            // execute qualifier read these flags. Count-neutral (`count` precedes the flags).
            const installed = installation(slot, after, rendered.afterState, deltas[0], primary.counter, primary.guard, prep, revision)
            const state = correctedManagementState(slot.ownerState, original, deltas[0], revision, !!cold, fresh.basis.view.commits)
            const raw = deltas[0].raw ?? deltas[0], perIntentBefore = new Map<number, number>(), perIntentSummaryAfter = new Map<number, number>()
            const mass = (messages: WithParts[]) => { const p = applicationPrice(slot.policy, messages, primary.counter, applicationPartition(messages)); return p.pre + p.post }
            for (const entry of view.records.filter((r) => r.createdSeq === revision && r.kind === "carrier")) {
                const meta = entry.meta as { blockId: number; authored?: { callId: string } }
                const op = live.policy!.stagedOps.find((op) => op.tool === "compress" && op.authoredKey?.callId === meta.authored?.callId)
                const kept = view.commits.find((c) => c.revision === revision)?.normalized?.filter((n) => view.records.find((r) => r.id === n.record)?.unit === entry.id).flatMap((n) => n.kept) ?? []
                const record = rendered.afterState.outputAuthority.records.find((record) => record.kind === "exact-compress" && record.createdBlockId === meta.blockId)
                if (!op || !kept.length || record?.kind !== "exact-compress") continue
                const removed = new Set([...record.removableMessageIds, ...record.consumedBlocks.flatMap(({ blockId }) => {
                    const carrier = primary.beforeBasis.policyGraph.carriers.get(blockId); return carrier ? [`ctx_${carrier}`] : []
                })])
                perIntentBefore.set(op.seq, mass(primary.before.filter((m) => removed.has(m.info.id))))
                perIntentSummaryAfter.set(op.seq, mass(rendered.after.filter((m) => m.info.id === `ctx_${entry.id}`)))
            }
            let accumulationAnchor = accumulationAnchorFor(policy(live), installed?.adjustment.count ?? null)
            if (cold) {
                accumulationAnchor = cold.state.accumulationAnchor
                if (accumulationAnchor !== null && cold.state.normalizationsAdoptedThrough < revision) {
                    // Core normalization changes omission membership only. Removing the newly
                    // retained D rows from this same after-view reconstructs the proposed AFTER
                    // growth; later unchanged growth cancels. Both counts use the one installer.
                    const kept = new Set(view.commits.find((c) => c.revision === revision)?.normalized?.flatMap((normalization) => {
                        const omit = view.records.find((record) => record.id === normalization.record && record.createdSeq === revision)
                        const carrier = view.records.find((record) => record.id === omit?.unit)
                        const direct = (carrier?.meta as { direct?: readonly (readonly [number, number])[] } | undefined)?.direct ?? []
                        return normalization.kept.filter((id) => {
                            const row = view.rows.find((row) => row.id === id)
                            return row && direct.some(([lo, hi]) => lo <= row.seq && row.seq <= hi)
                        })
                    }) ?? [])
                    const proposed = applicationCountingView(undefined, [], after.messages.filter((m) => !kept.has(m.info.id as SessionMessage.ID)), false, prep.facts.reading)
                    const beforeNormalization = installation(slot, proposed, rendered.afterState, original, primary.counter, undefined, prep, revision)
                    if (!installed || !beforeNormalization) throw new Error("ICM cold normalization cannot establish its token-anchor adjustment")
                    accumulationAnchor = Math.max(0, accumulationAnchor + installed.adjustment.count - beforeNormalization.adjustment.count)
                }
            }
            const delta = { ...deltas[0], currencies: deltas.slice(1) }
            source.installation = installed ? { ...installed, delta } : undefined // proposal, consumed only after accepted Y
            return { state: { ...state, accumulationAnchor },
                delta, effects: { representation: "bound-real", totalDelta: raw.total,
                    preAnchorDelta: raw.pre, postAnchorDelta: raw.post, credit: Math.max(0, deltas[0].management?.total ?? 0),
                    removalGuard: installed?.adjustment, perIntentBefore, perIntentSummaryAfter, perIntentSiblingDelta: new Map(),
                    acceptedStatsEpoch: state.stats.counterEpoch,
                    // CP-ctx-094 C-4: what the accepted queue alone recovered, as its own guard credits it (the
                    // installation's guard above covers the whole revision, withholding included).
                    ...(typeof primary.managementCredited === "number" ? { acceptedQueueCredited: primary.managementCredited } : {}),
                    // CP-ctx-094 C-5: where a count was installed, the accepted queue's credited change (the
                    // revision's, when it carries no separate management pricing).
                    ...(installed ? { creditedRelief: typeof primary.managementCredited === "number" ? primary.managementCredited : primary.credited } : {}),
                    acceptedInstallation: installed,
                    acceptedProducts: { outputAuthority: rendered.afterState.outputAuthority, manage: rendered.afterState.manage,
                        accumulationAnchor: accumulationAnchor ?? undefined } } }
        },
        async coldValues(sessionID, view, initial, operation) {
            const result: IcmV2NormalizationValue[] = []
            let state = initial
            for (const commit of pendingIcmV2Normalizations(view, initial)) {
                const original = accountingDelta(commit.delta)
                if (!original?.management) continue
                const slot = createIcmV2SessionState<PolicyBasis, import("./shell-rows").ShellResultSpan>()
                slot.ownerState = state; slot.latestViewRevision = view.revision
                slot.policy = restorePolicyHistory(state, sessionID)
                if (options.ordinaryCounters) slot.policy.ordinaryCounters = options.ordinaryCounters
                slot.policy.ordinaryCounterEpoch = original.management.epoch
                const descriptor = original.body ?? epochBodyDescriptor(original.management.epoch)
                if (descriptor) await slot.policy.ordinaryCounters.prepareDescriptor(descriptor)
                const scope = original.scopes?.find((cut) => "tokens" in cut && "seq" in cut)
                const reading = scope as Reading | undefined
                const selected = await readAccountingReading(context, sessionID, reading)
                if (selected) {
                    slot.policy.replayedRequestModel = { providerID: selected.info.providerID!, modelID: selected.info.modelID! }
                    slot.policy.contextAwareness.overflowReasoningCarry = selected.info.tokens?.reasoning ?? 0
                }
                const preparation: PricingPreparation = { facts: { sessionID, reading }, selected, inputPrices: new Map() }
                const value = await api.revalue(sessionID, view, commit.revision, { slot, preparation, state, operation })
                state = value.state; result.push({ revision: commit.revision, value })
            }
            return result
        },
        async valueRecovery(facts, basis, saved, plan, operation, warm) {
            const slot = createIcmV2SessionState<PolicyBasis, import("./shell-rows").ShellResultSpan>()
            slot.ownerState = saved
            slot.policy = warm?.policy ? cloneStateForValuation(warm.policy) : restorePolicyHistory(saved, facts.sessionID)
            if (options.ordinaryCounters) slot.policy.ordinaryCounters = options.ordinaryCounters
            // R-92: the cold valuation restores the saved binding and epoch as the live entry does.
            if (!warm?.policy) await restoreSavedCurrency(slot.policy, saved, facts.sessionID)
            // F-1 (review F1-R1): a cold valuation is detached from the owner, which enrolls only its own entry.
            if (!warm?.policy) enrollColdPolicy(slot.policy, config.contextAwareness, facts)
            await prepare(facts, { slot, view: basis.view, operation })
            const counter = activeOrdinaryCounter(slot.policy)
            const overlays = basis.view.records.flatMap((entry) => !entry.retired && !entry.masked && entry.record &&
                (entry.meta as { kind?: string })?.kind === "applied-call" ? [entry.record] : [])
            return value({ basis, finished: { graph: basis.policyGraph.graph, regions: basis.policyGraph.regions,
                state: saved, purpose: "withholding-recovery", withholding: plan },
                counter: { kind: counter.profileId, count: (text) => counter.count(text), countBatch: (texts) => counter.countBatch(texts) },
                beforeInputs: overlays, afterInputs: overlays,
                effects: { representation: "bound-real", totalDelta: 0, preAnchorDelta: 0, postAnchorDelta: 0, credit: 0,
                    perIntentSummaryAfter: new Map(), perIntentSiblingDelta: new Map() } }, undefined, false, [],
                () => { operation.check(); return true }, slot)
        },
        async restoreWork(facts, slot, read) {
            const state = policy(slot), anchor = state.accumulationAnchor
            if (!state.accumulationNeedsDerive || anchor === undefined || facts.reading?.revision === undefined ||
                !read.basis.view.commits.some((commit) => commit.revision > facts.reading!.revision! && accountingDelta(commit.delta))) return
            // Reuse the lifecycle reader's existing current presentation. A saved effective
            // E anchor cannot be subtracted from pre-application D. This is a count of the
            // current view, not N/P, a fabricated application, or a persisted HOLD graph.
            const zeroing = state.accumulationZeroing
            let restored = false
            try {
                await prepare(facts, { slot, view: read.basis.view })
                if (state.accumulationAnchor !== anchor) return // v1's real currency reset wins.
                const prep = preparations.get(slot)!, body = activeOrdinaryCounter(state)
                const counter = { kind: body.profileId, count: (text: string) => body.count(text), countBatch: (texts: string[]) => body.countBatch(texts) }
                await inputs(slot, prep, [prep.facts.reading], [counter], read.basis.view)
                const view = applicationCountingView(undefined, [], read.messages, false, prep.facts.reading)
                // R-123: priced with no step transaction and installed as the HOLD, so a failed count's bytes are marked.
                const degraded: string[] = []
                const charge = markedRestoration(restoration(slot, prep, view, counter), degraded, "restore-work")(view.messages)
                const count = installation(slot, view, state, { total: 0, pre: 0, post: 0, restoration: { before: charge, after: charge },
                    ...(degraded.length ? { degraded } : {}) }, counter, undefined, prep)
                if (count) {
                    // The reconstructed E already absorbs all priced applications through
                    // this view. Adopt its existing HOLD/reading/restoration basis as well
                    // as work: raw D minus E-derived work is not a valid saved anchor.
                    const last = [...accountingPriceIndex(slot.accounting!, counter.kind)]
                        .filter(([revision]) => revision > prep.facts.reading!.revision!).at(-1)
                    adoptInstallation(facts.sessionID, count, last?.[1].value, last?.[0] ?? prep.facts.reading!.revision!, slot)
                    // v1 with awareness off leaves a pending rebuild pending; the first enabled step
                    // derives it (fu2 Q9). The accounting adoption above is still owed for the figure.
                    if (config.contextAwareness.enabled) {
                        state.accumulationCounter = Math.max(0, count.adjustment.count - anchor)
                        state.accumulationNeedsDerive = false
                    }
                    restored = true
                }
            } finally {
                // A published lifecycle entry must retry after a later operand failure.
                // A real zeroing/reset, including one at the SAME numeric anchor, wins.
                if (!restored && state.accumulationAnchor === anchor && state.accumulationZeroing === zeroing)
                    state.accumulationNeedsDerive = true
            }
        },
        dispose() { unbindNormalization() },
        async reconcile(sessionID: string, view: View, reading?: Reading) {
            const slot = getSlot(sessionID)
            assertIcmReady(context, sessionID, slot)
            await repair(slot, view, reading)
            const prep = preparations.get(slot)
            if (prep) { prep.frame = undefined; prep.request = undefined; prep.declined = undefined; prep.inputPrices.clear(); prep.prepared = undefined }
        },
        /** Caller forwards accepted OWN commits with their known author position.
         * Missing metadata deliberately leaves the revision gate to perform repair. */
        observeCommit(sessionID: string, batch: Parameters<ContextDomain["commit"]>[1], result: Awaited<ReturnType<ContextDomain["commit"]>>, authorSeq: number,
            carrierAnchors: ReadonlyMap<string, number> = new Map()) {
            if (!result.ok) return
            const slot = getSlot(sessionID)
            if (slot.queueBasis && slot.queueBasis.revision < result.revision && (batch.records.length || batch.retire?.length || batch.supersede?.length)) slot.queueBasis = null
            // CP-ctx-099: a record change is a fact whether or not this observation can step the commit list.
            if (slot.accounting && (batch.records.length || batch.retire?.length || batch.supersede?.length || result.closure?.length))
                slot.accounting.recordChangeRevision = Math.max(slot.accounting.recordChangeRevision ?? 0, result.revision)
            if (batch.records.some((record) => record.kind === "carrier" && !carrierAnchors.has(record.id))) return
            observeAccountingCommit(slot, { ...batch, revision: result.revision, authorSeq, deltaStale: !!result.normalized?.length },
                batch.records.flatMap((record) => record.kind === "carrier" && carrierAnchors.has(record.id) ?
                    [{ id: record.id, revision: result.revision, anchorSeq: carrierAnchors.get(record.id)! }] : []),
                [...batch.retire ?? [], ...result.closure ?? []])
            if (slot.accounting?.expectedRevision === result.revision) {
                if (batch.records.length || batch.retire?.length || batch.supersede?.length || "labels" in batch)
                    slot.accounting.presentationRevision = result.revision
                if (batch.records.length || batch.retire?.length || batch.supersede?.length)
                    slot.accounting.recordRevision = result.revision
                const ap = batch.records.filter((record) => (record.meta as any)?.kind === "applied-call")
                if (ap.length || (batch.retire ?? []).some((id) => slot.accounting!.appliedIDs?.has(id))) slot.accounting.appliedRevision = result.revision
                for (const record of ap) slot.accounting.appliedIDs?.add(record.id)
                for (const edge of batch.supersede ?? []) for (const id of edge.ids) {
                    slot.accounting.effects?.delete(id); slot.accounting.withholdingIDs?.delete(id)
                }
                for (const record of batch.records) if ((record.meta as any)?.kind === "withholding") {
                    slot.accounting.withholdingIDs ??= new Set(); slot.accounting.withholdingIDs.add(record.id)
                }
                for (const record of batch.records) if ((record.kind === "replace" || record.kind === "dropItem") && (record.meta as any)?.kind !== "applied-call")
                    slot.accounting.effects?.set(record.id, { revision: result.revision, target: { ...record.target,
                        field: record.kind === "dropItem" ? "item" : record.field } })
            }
            if ("labels" in batch && slot.accounting) observeAccountingTemplate(slot.accounting, batch.labels ?? null, batch.base, batch.state)
        },
        /** Use as the reconciler/bridge's activity notification, never as a charge ledger. */
        applied(sessionID: Session.ID, plan?: AppliedCallPlan, revision?: number) {
            const slot = getSlot(sessionID), prep = preparations.get(slot)
            if (revision !== undefined && slot.queueBasis && slot.queueBasis.revision < revision && plan && (plan.records.length || plan.retire.length)) slot.queueBasis = null
            if (prep) {
                prep.inputPrices.clear()
                if (revision !== undefined && prep.installation) { prep.heldThrough = revision; prep.absorbed = { ...prep.installation, revision } }
                prep.installation = undefined
            }
            if (slot.accounting && revision !== undefined && plan && (plan.records.length || plan.retire.length)) slot.accounting.appliedRevision = revision
        },
    }
    const unbindNormalization = bindIcmV2NormalizationReader(context, api.coldValues)
    return api
}
