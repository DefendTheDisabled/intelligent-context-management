import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { LLMRequest } from "@opencode/ai/effect"
import type { PluginConfig } from "../../config"
import type { Logger } from "../../logger"
import type { WithParts } from "../../state/types"
import type { OverflowTokenCounter } from "../../token-utils"
import { updateContextUsage } from "../../hooks"
import { setContextCount } from "../../state/context-count"
import { activeOrdinaryCounter, prepareOrdinaryDependencies } from "../../state/ordinary-accounting"
import { createReadingProvenanceHandler } from "../../state/reading-provenance"
import { GUARDED_STRUCTURE_REVISION, guardRemovalApplication, type RemovalAdjustment } from "../../accounting/removal-guard"
import { armPostManagementBaseline } from "../../state/post-management-baseline"
import { prepareApplicationBaseline } from "../../tools/guarded-queue-accounting"
import { cloneStateForValuation } from "../../tools/projection-queue-valuation"
import { projectOverflow, resolveStepOverflowCounter } from "../../messages/overflow-protection"
import { tryCount } from "../../messages/overflow-currency"
import { classifyAsyncCallbacks } from "../../messages/async-task-return"
import { buildManagementActiveView } from "../../messages/target-classification"
import { deriveCurrentCompressionSnapshot } from "../../state/current-compression"
import { bindCapacity, creditAfterReading, ensureAccountingFacts, knownWindow, observeAccountingCommit,
    pruneAccountingFacts, readingCount, refreshAccountingFacts, type AccountingDelta } from "./accounting-facts"
import { pricedAccountingCommit, observeAccountingTemplate } from "./accounting-facts"
import { pendingRestorations, restoreRetirementFacts } from "./restoration-facts"
import { canonicalCountingView, policyAnchor, transportAnchor, labelSuffix, type CountingView, type Sources } from "./canonical-counting"
import { applicationCountingView, applicationPartition, applicationPrice, applicationRemoval, renderApplicationViews } from "./application-accounting"
import { composeReadingDelta, restorationPricer, transitionKey } from "./restoration-pricing"
import { readAppliedCallAccounting, type AppliedCallAccountingView } from "./applied-call-restorations"
import { readPolicyView, type RecordsSession, type PolicyBasis } from "./policy-view"
import { mapRow, type StoredRow } from "./evidence"
import { dropsReasoning } from "./replay"
import { shellResultSpan, USER_SHELL_PREFIX } from "./shell-rows"
import { labelTemplateIncluded } from "./labels"
import { anchorPartSide } from "../../state/utils"
import type { ContextDomain, OwnerHooks, PreRenderFacts, Reading, View, LabelTemplate } from "./owner-contract"
import type { AccountingRequest, ValueIcmApplication, ApplicationCountingObservation } from "./accounting-contract"
import type { RecordApplicationValuation, RecordApplicationValued } from "./records/tool-bridge"
import type { SelectAppliedCalls } from "./applied-call-policy"
import type { AppliedCallPlan } from "./applied-calls"
import type { AppliedCallRestore } from "./applied-call-restorations"
import type { IcmV2State } from "./state"
import type { ProviderReadingSelection } from "../../messages/sync"

type Cut = Pick<Reading, "assistantMessageID" | "revision">
interface Preparation {
    facts: PreRenderFacts
    selected: ProviderReadingSelection | null
    inputs?: AppliedCallAccountingView
    frame?: AccountingRequest
    prepared?: Cut
}
interface ScalarValuation {
    scopes: { cut: Cut; before: { pre: number; post: number }; restorationBefore: number; counter: OverflowTokenCounter }[]
    input: Pick<RecordApplicationValuation, "effects"> & { state: RecordApplicationValued["state"] }
    transitions?: readonly string[]
}
const noJournal = () => ({ changes: [], postReadingOutputGrowth: 0, postReadingRegionGrowth: 0, compressionUndoGrowth: 0, restoredOutputGrowth: 0 })
export interface IcmV2Accounting extends Pick<OwnerHooks, "preRender" | "project" | "prepared"> {
    policyFigure(sessionID: string, request: LLMRequest): Promise<number | null>
    select: SelectAppliedCalls
    valueApplication: ValueIcmApplication
    valueFloorApplication: ValueIcmApplication
    request(slot: RecordsSession): AccountingRequest | undefined
    getFrame(sessionID: string): AccountingRequest | undefined
    readBasis(slot: RecordsSession, budgetRemainingMs: number): Promise<PolicyBasis | null>
    revalue(sessionID: string, view: View): Promise<{ state: IcmV2State; delta: unknown }>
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

/** One activation, one selector and one kernel. No owner registration or binding
 * switch. The caller orders this preRender after load/repair and before CP-077. */
export function createIcmV2Accounting(options: {
    context: ContextDomain
    getSlot: (sessionID: string) => RecordsSession
    config: PluginConfig
    logger: Logger
    now?: () => number
}): IcmV2Accounting {
    const { context, getSlot, config, logger } = options, now = options.now ?? (() => performance.now())
    const preparations = new WeakMap<RecordsSession, Preparation>(), scalars = new WeakMap<RecordsSession, ScalarValuation>()
    const policy = (slot: RecordsSession) => {
        if (!slot.policy) throw new Error("ICM accounting requires the lifecycle-owned policy")
        return slot.policy
    }
    const repair = async (slot: RecordsSession, view: View, reading?: Reading) => {
        const old = slot.accounting
        refreshAccountingFacts(slot, view)
        slot.accounting!.reasoning = old?.reasoning
        slot.accounting!.template = old?.template
        observeAccountingTemplate(slot.accounting!, view.template, view.revision, view.state)
        await restoreRetirementFacts(slot.accounting!, view, reading)
    }
    const inputs = async (slot: RecordsSession, prep: Preparation, view?: View) => {
        const revision = view?.revision ?? prep.facts.revision
        if (prep.inputs?.revision === revision && prep.inputs.afterRevision === (prep.facts.reading?.revision ?? 0)) return prep.inputs
        // Own/lifecycle/revision activity admits the pull; no blind O(stored) scan
        // on an ordinary equal-revision step. Returned raw input lives in-flight.
        prep.inputs = await readAppliedCallAccounting(context, { sessionID: prep.facts.sessionID, revision }, {
            afterRevision: Math.min(prep.facts.reading?.revision ?? 0, revision), view,
        })
        return prep.inputs
    }
    const preRender: OwnerHooks["preRender"] = async (facts) => {
        const slot = getSlot(facts.sessionID), state = policy(slot), previous = preparations.get(slot)
        const first = !slot.accounting
        const view = await ensureAccountingFacts(context, slot, facts, (message, detail) => logger.debug(message, detail))
        const accumulated = state.accumulationCounter
        bindCapacity(state, facts.capacity)
        state.modelLimitsFor = { providerId: facts.model.providerID, modelId: facts.model.id, apiModelId: facts.apiModelID }
        state.replayedRequestModel = { providerID: facts.model.providerID, modelID: facts.model.id }
        state.requestContext = { ...state.requestContext, sessionID: facts.sessionID,
            servingModel: state.replayedRequestModel, requestOnly: facts.notices.requestOnly }
        const selected = await readAccountingReading(context, facts.sessionID, facts.reading)
        const prep: Preparation = { facts, selected, prepared: previous?.prepared }
        preparations.set(slot, prep)
        if (facts.reading) slot.accounting!.reasoning?.set(facts.reading.assistantMessageID, facts.reading.tokens.reasoning)
        await prepareOrdinaryDependencies(state, selected)
        if (!selected) {
            setContextCount(state, { count: null, usagePct: null, provenance: null, basis: { kind: "carry" } })
            state.overflowBoundEffects = { fullProjectionRequired: true, growthCharge: 0, projectionRefused: true }
        } else {
            const limit = state.modelContextLimit
            // Infinity is a local binding sentinel, not a learned host limit.
            state.modelContextLimit ??= Infinity
            try { updateContextUsage(state, { ...config, contextAwareness: { ...config.contextAwareness, enabled: true } },
                logger, [selected.message], new Set(), false, { selected, deferPhasePolicy: true, journalReconciliation: noJournal }) }
            finally { state.modelContextLimit = limit }
            if (first) state.accumulationCounter = accumulated // C9's initial positive-delta reconstruction
        }
        if (slot.accounting) pruneAccountingFacts(slot.accounting, facts.reading)
        // A prepared floor re-render may call preRender twice on the same row.
        // This function never writes a correction or any other Core commit.
        if (view || previous?.facts.revision !== facts.revision || previous?.facts.reading?.revision !== facts.reading?.revision)
            await inputs(slot, prep, view)
        else prep.inputs = previous.inputs
    }
    const pending = (slot: RecordsSession, cut: Cut | undefined, counter: OverflowTokenCounter) => {
        const facts = slot.accounting!
        const result = [...pendingRestorations(facts, cut as Reading | undefined)]
        // An unavailable prior price (including a counter switch) earns no credit.
        // Its currently presented additions are still owed: charge the whole
        // changed body conservatively, using the SAME pricer/composition path.
        for (const effect of facts.effects?.values() ?? []) {
            if (cut?.revision === undefined || effect.revision <= cut.revision) continue
            const priced = pricedAccountingCommit(facts, effect.revision, counter.kind)
            if (priced && (!priced.scopes || priced.scopes.some((scope) => scope.assistantMessageID === cut.assistantMessageID && scope.revision === cut.revision))) continue
            result.push({ revision: effect.revision, targets: [effect.target], carriers: [] })
        }
        return result
    }
    const restoration = (slot: RecordsSession, prep: Preparation, view: CountingView, counter: OverflowTokenCounter, cut: Cut | undefined = prep.facts.reading) => {
        const facts = slot.accounting!
        const partition = applicationPartition(view.messages, cut)
        return restorationPricer({ pending: pending(slot, cut, counter), facts, counter, inputs: prep.inputs, reading: cut as Reading | undefined,
            covered: view.anchorIndex < 0 ? null : partition.preAnchorMessageIds })
    }
    const kernel = (slot: RecordsSession, prep: Preparation, view: CountingView) => {
        const state = policy(slot), counter = resolveStepOverflowCounter(state, config, view.messages)
        const charge = restoration(slot, prep, view, counter)
        if (!prep.selected || !prep.facts.reading) return { counter, restoration: charge, figure: 0, projection: null }
        const reading = prep.facts.reading, valuation = cloneStateForValuation(state)
        const credit = creditAfterReading(slot.accounting!, reading, counter.kind)
        valuation.lastCompaction = 0
        valuation.icmPopulation = undefined // Core has already selected this final view.
        valuation.modelInputLimit ??= Infinity
        valuation.modelContextLimit ??= Infinity
        const transaction = valuation.overflowBoundEffects.transaction
        if (transaction) transaction.base = Math.max(0, readingCount(reading) - credit.pre)
        valuation.overflowBoundEffects = { ...valuation.overflowBoundEffects,
            growthCharge: charge(view.messages), suppressionCharge: 0 }
        const shown = [...view.messages]
        // New or inherited carriers before the anchor were not in D. Presence in
        // THIS view, not metadata masking, is their final membership authority.
        if (view.anchorIndex >= 0) for (const carrier of slot.accounting!.carriers.values()) {
            if (reading.revision !== undefined && carrier.revision <= reading.revision) continue
            const priced = pricedAccountingCommit(slot.accounting!, carrier.revision, counter.kind)
            if (priced && (!priced.scopes || priced.scopes.some((scope) => scope.assistantMessageID === reading.assistantMessageID && scope.revision === reading.revision))) continue
            const message = view.messages.slice(0, view.anchorIndex + 1).find((message) => message.info.id === `ctx_${carrier.id}`)
            if (message) {
                const a = applicationPrice(valuation, [message], counter, applicationPartition([]))
                valuation.overflowBoundEffects.growthCharge += a.pre + a.post
            }
        }
        // Template-only positive growth; shortening/off is never a forward credit.
        const facts = slot.accounting!, template = facts.template?.template
        const included = labelTemplateIncluded(prep.facts.sessionID, facts.labelState ?? slot.ownerState,
            template ?? null, reading.revision, facts.template)
        if (view.anchorIndex >= 0) {
            for (const message of view.messages.slice(0, view.anchorIndex + 1)) for (const part of message.parts) {
                const atReading = message.info.id === reading.assistantMessageID
                // The final step's tools (and their labels) are already growth. R's
                // trailing TEXT label, in contrast, was appended after generation.
                if (atReading && part.type === "tool" && anchorPartSide(message, part) !== "pre") continue
                if (included && !(atReading && part.type === "text")) continue
                const text = part.type === "text" ? part.text : part.type === "tool" && part.state.status === "completed" ? part.state.output : ""
                const current = labelSuffix(text, template)
                if (!current) continue
                const a = tryCount(counter, current)
                valuation.overflowBoundEffects.growthCharge += a.ok ? a.value : Buffer.byteLength(current)
            }
        }
        const projection = projectOverflow(valuation, { ...config, compactionAuto: prep.facts.capacity.auto,
            contextAwareness: { ...config.contextAwareness, overflowProtection: { ...config.contextAwareness.overflowProtection, enabled: true } } },
            shown, new Set(), counter, { offCharge: 0, actualPresentation: true, anchorIndex: view.anchorIndex })
        return { counter, restoration: charge, figure: projection?.projected ?? 0, projection }
    }
    const counting = async (slot: RecordsSession, prep: Preparation, request: LLMRequest, sources: Sources | undefined, transport: boolean) => {
        const shells = new Map(slot.shellResultSpans), evidence = new Map<string, WithParts>()
        const ids = request.messages.filter((message) => message.content.some((part) =>
            (message.role === "user" && part.type === "text" && (part.text.startsWith(USER_SHELL_PREFIX) || part.text.startsWith("<subagent "))) ||
            (part.type === "tool-call" && part.name === "task"))).flatMap((message) => {
                const id = sources?.get(message)?.row ?? message.id
                return id ? [id as SessionMessage.ID] : []
            })
        if (ids.length) for (const row of await context.bodies(prep.facts.sessionID, ids, { presented: false })) {
            const span = shellResultSpan(row as StoredRow, [row as StoredRow])
            if (span) shells.set(row.id as SessionMessage.ID, span)
            const mapped = mapRow(prep.facts.sessionID, row as StoredRow, span)
            if (mapped) {
                mapped.host = { row: { id: row.id, type: row.type, metadata: row.metadata,
                    description: typeof (row as StoredRow).description === "string" ? String((row as StoredRow).description) : undefined } }
                evidence.set(row.id, mapped)
            }
        }
        if (prep.selected) evidence.set(prep.selected.info.id, prep.selected.message)
        const template = slot.accounting?.template?.template
        const view = canonicalCountingView(request, prep.facts.reading, transport ? transportAnchor(sources!) : policyAnchor, sources, {
            shells, template, evidence, reasoning: slot.accounting?.reasoning, model: policy(slot).replayedRequestModel ?? undefined,
        })
        return view
    }
    const project: OwnerHooks["project"] = async (input) => {
        const slot = getSlot(input.sessionID), prep = preparations.get(slot)
        if (!prep) throw new Error("ICM project requires preRender")
        // A floor commit may move the revision; refresh facts and CP-077 authority
        // before the second projection, even if its preRender was skipped by a host.
        if (slot.accounting?.expectedRevision !== input.revision || prep.facts.revision !== input.revision) {
            const view = await ensureAccountingFacts(context, slot, input, (message, detail) => logger.debug(message, detail))
            prep.facts = input
            await inputs(slot, prep, view)
        }
        const view = await counting(slot, prep, input.request, input.sources, true), result = kernel(slot, prep, view)
        const state = policy(slot), snapshot = deriveCurrentCompressionSnapshot(state, view.messages)
        const correlation = structuredClone(view.messages)
        for (const message of correlation) for (const part of message.parts) if (part.type === "text") {
            const suffix = (part as any).metadata?.icmFloorSuffix
            if (suffix && part.text.endsWith(suffix)) part.text = part.text.slice(0, -suffix.length)
        }
        prep.frame = { ...result, assistantMessageID: input.assistantMessageID, attempt: input.attempt,
            revision: input.revision, request: input.request, sources: input.sources, reading: prep.facts.reading,
            view, classifications: classifyAsyncCallbacks(correlation),
            resolveActive: () => buildManagementActiveView(state, view.messages, snapshot.raw.orderedToolCallIds, undefined, snapshot),
            canWithhold: (id) => {
                const address = view.addresses.get(id)
                return address?.addressable === true && ![...slot.accounting!.effects?.values() ?? []].some(({ target }) =>
                    target.messageID === address.row && (target.callID === undefined || target.callID === address.callID))
            } }
        const transaction = state.overflowBoundEffects.transaction
        state.nextRequestEstimate = prep.selected ? { count: result.figure, currency: transaction?.currency.identity ?? result.counter.kind,
            requiresPValuation: transaction?.requiresPValuation ?? false, imageMediaTokens: result.projection?.components.imageMediaTokens ?? 0 } : null
        return { figure: result.figure, overTrigger: !!result.projection && config.contextAwareness.overflowProtection.enabled &&
            result.figure > result.projection.triggerThreshold }
    }
    const policyFigure = async (sessionID: string, request: LLMRequest): Promise<number | null> => {
        const slot = getSlot(sessionID), prep = preparations.get(slot)
        if (!prep?.selected) return null
        const result = kernel(slot, prep, await counting(slot, prep, request, undefined, false))
        const transaction = policy(slot).overflowBoundEffects.transaction
        policy(slot).nextRequestEstimate = { count: result.figure, currency: transaction?.currency.identity ?? result.counter.kind,
            requiresPValuation: transaction?.requiresPValuation ?? false, imageMediaTokens: result.projection?.components.imageMediaTokens ?? 0 }
        return result.figure
    }
    const prepared: OwnerHooks["prepared"] = async (input) => {
        const slot = getSlot(input.sessionID), prep = preparations.get(slot)
        if (prep) prep.prepared = { assistantMessageID: input.assistantMessageID, revision: input.revision }
        if (prep) await createReadingProvenanceHandler(new Map([[input.sessionID, policy(slot)]]))({
            sessionID: input.sessionID, assistantMessageID: input.assistantMessageID,
            model: { ...prep.facts.model, api: { id: prep.facts.apiModelID } },
        })
    }
    const select: SelectAppliedCalls = (sessionID, input) => {
        const state = input.kind === "application" ? input.projected : policy(getSlot(sessionID))
        const counter = activeOrdinaryCounter(state)
        return { counter: { kind: counter.profileId, count: (text) => counter.count(text), countBatch: (texts) => counter.countBatch(texts) },
            suppressed: new Set(state.pendingUnrenderableBlockIds) }
    }
    const value = async (input: RecordApplicationValuation, observe?: (after: ApplicationCountingObservation) => void, floor = false,
        previous?: ScalarValuation): Promise<RecordApplicationValued> => {
        const sessionID = input.basis.mapped.messages[0]?.info.sessionID
        if (!sessionID) throw new Error("ICM valuation requires an invocation-local session")
        const slot = getSlot(sessionID), prep = preparations.get(slot)
        if (!prep) throw new Error("ICM valuation requires the request's accounting binding")
        await repair(slot, input.basis.view, prep.facts.reading)
        await inputs(slot, prep, input.basis.view)
        const rendered = renderApplicationViews(input, policy(slot), config, logger)
        const beforeView = applicationCountingView(prep.frame, rendered.before, rendered.before, prep.frame?.revision !== input.basis.revision)
        const afterView = applicationCountingView(prep.frame, rendered.before, rendered.after, prep.frame?.revision !== input.basis.revision)
        if (!floor) for (const [view, raw] of [[beforeView, rendered.before], [afterView, rendered.after]] as const)
            for (const message of raw) if (!message.host?.row.nativeWindow && !view.messages.some((item) => item.info.id === message.info.id)) view.messages.push(message)
        const cuts = [prep.facts.reading, ...(!floor && prep.prepared ? [prep.prepared] : [])].filter((cut): cut is Cut => !!cut)
        if (!cuts.length) throw new Error("ICM application has no usable reading/prepared scope; retain the queue")
        const counters = [input.counter, ...(prep.frame && prep.frame.counter.kind !== input.counter.kind ? [prep.frame.counter] : [])]
        const captured: ScalarValuation["scopes"] = [], deltas: AccountingDelta[] = []
        let observation: ApplicationCountingObservation | undefined, withheldCredit = false, degraded = false
        for (const counter of counters) {
            const scopes: NonNullable<AccountingDelta["scopes"]>[number][] = []
            let delta: AccountingDelta = { total: 0, pre: 0, post: 0, counter: counter.kind }, primary: AccountingDelta | undefined
            for (const cut of cuts) {
                const partition = applicationPartition(beforeView.messages, cut, afterView.messages)
                const restore = restorationPricer({ facts: slot.accounting!, inputs: prep.inputs, counter, reading: cut as Reading,
                    pending: pending(slot, cut, counter),
                    covered: partition.preAnchorMessageIds.size ? new Set([...partition.preAnchorMessageIds, ...partition.preAnchorSummaryCarrierIds]) : null })
                const saved = previous?.scopes.find((item) => item.cut.assistantMessageID === cut.assistantMessageID && item.cut.revision === cut.revision && item.counter.kind === counter.kind)
                const measuredBefore = saved ? null : applicationPrice(policy(slot), beforeView.messages, counter, partition)
                const before = saved?.before ?? measuredBefore!
                const after = applicationPrice(policy(slot), afterView.messages, counter, partition)
                const restoreBefore = saved?.restorationBefore ?? restore(beforeView.messages)
                const raw = { total: before.pre + before.post - after.pre - after.post, pre: before.pre - after.pre, post: before.post - after.post }
                const base = prep.facts.reading ? readingCount(prep.facts.reading) - creditAfterReading(slot.accounting!, prep.facts.reading, counter.kind).pre : 0
                const removal = measuredBefore ? applicationRemoval(measuredBefore, after) : {
                    pre: { removed: { ordinary: before.pre, framing: 0, reasoning: 0 }, added: after.pre },
                    post: { removed: { ordinary: before.post, framing: 0, reasoning: 0 }, added: after.post },
                }
                const currentCut = cut.assistantMessageID === prep.facts.reading?.assistantMessageID && cut.revision === prep.facts.reading.revision
                const guard = guardRemovalApplication((currentCut ? Math.max(0, base) : before.pre) + restoreBefore, before.post, removal)
                if (counter === counters[0]) { withheldCredit ||= guard.withheldCredit; degraded ||= guard.degraded }
                // SAME composition producer; scalar-before is normalization's original operand.
                delta = composeReadingDelta({ ...raw, pre: guard.preDelta }, beforeView.messages, afterView.messages, restore)
                if (saved) delta = { ...delta, pre: guard.preDelta + restore(afterView.messages) - restoreBefore,
                    post: raw.total - (guard.preDelta + restore(afterView.messages) - restoreBefore), restoration: { before: restoreBefore, after: restore(afterView.messages) } }
                delta = { ...delta, raw }
                primary ??= delta
                captured.push({ cut, counter, before: { pre: before.pre, post: before.post }, restorationBefore: restoreBefore })
                scopes.push({ ...cut, pre: delta.pre, post: delta.post, removal, beforePost: before.post, restoration: delta.restoration })
                if (cut === cuts[0] && counter.kind === (prep.frame?.counter.kind ?? input.counter.kind))
                    observation = { view: afterView, restoration: restore, delta: { ...delta, counter: counter.kind } }
            }
            deltas.push({ ...(primary ?? delta), counter: counter.kind, scopes })
        }
        const original = previous?.input ?? { effects: input.effects, state: input.finished.state }
        const raw = deltas[0].raw ?? deltas[0], credit = Math.max(0, raw.total)
        let effects = { ...input.effects, totalDelta: raw.total, preAnchorDelta: raw.pre, postAnchorDelta: raw.post,
            credit, removalGuard: undefined, removalAccounting: undefined }
        // Preserve the raw report while the existing v1 install receives the
        // conservative reading-relative occupancy, not raw removal from unseen restoration.
        if (prep.facts.reading && observation) {
            const priced = deltas[0], scoped = priced.scopes?.[0], restored = scoped?.restoration?.after ?? priced.restoration?.after ?? 0
            const base = Math.max(0, readingCount(prep.facts.reading) - creditAfterReading(slot.accounting!, prep.facts.reading, input.counter.kind).pre - (scoped?.pre ?? priced.pre))
            const partition = applicationPartition(afterView.messages, prep.facts.reading)
            const post = applicationPrice(policy(slot), afterView.messages, input.counter, partition).post
            const count = base + restored + post
            const adjustment: RemovalAdjustment = { structureRevision: GUARDED_STRUCTURE_REVISION, preCount: base + restored, postCount: post,
                count, preDelta: scoped?.pre ?? priced.pre, postDelta: scoped?.post ?? priced.post, withheldCredit, degraded }
            const projected = cloneStateForValuation(policy(slot))
            armPostManagementBaseline(projected, afterView.messages, count, 0, adjustment)
            effects = prepareApplicationBaseline({ ...effects, removalGuard: adjustment }, projected, afterView.messages) as typeof effects
        }
        const state = { ...input.finished.state, stats: { ...input.finished.state.stats,
            manageTokenCounter: Math.max(0, original.state.stats.manageTokenCounter - original.effects.credit + credit),
            totalManageTokens: Math.max(0, original.state.stats.totalManageTokens - original.effects.credit + credit) } }
        const beforeIDs = new Map(input.beforeInputs.flatMap((record) => record.kind === "replace" && record.field === "tool.input" ? [[`${record.target.messageID}\0${record.target.callID}`, record]] : []))
        const afterIDs = new Map(input.afterInputs.flatMap((record) => record.kind === "replace" && record.field === "tool.input" ? [[`${record.target.messageID}\0${record.target.callID}`, record]] : []))
        const transitions = previous?.transitions ?? [...new Set([...beforeIDs.keys(), ...afterIDs.keys()])].flatMap((key) => {
            const before = beforeIDs.get(key), after = afterIDs.get(key), record = before ?? after!
            const present = (messages: WithParts[]) => messages.some((message) => message.info.id === record.target.messageID &&
                message.parts.some((part) => part.type === "tool" && part.callID === record.target.callID))
            if (!present(beforeView.messages) && !present(afterView.messages)) return []
            return before?.id === after?.id ? [] : [transitionKey(record.target.messageID, record.target.callID!, before?.id ?? null, after?.id ?? null)]
        })
        const delta = { ...deltas[0], inputTransitions: transitions,
            currencies: deltas.slice(1).map((delta) => ({ ...delta, inputTransitions: transitions })) }
        scalars.set(slot, { scopes: captured, input: original, transitions }) // numbers/metadata only, never raw history
        // Publish only with a successful return, after every count/state calculation.
        if (observe && observation) observe(observation)
        return { delta, state, effects }
    }
    const valueApplication: ValueIcmApplication = (input, observe) => value(input, observe)
    return {
        preRender, project, prepared, policyFigure, select, valueApplication,
        valueFloorApplication: (input: RecordApplicationValuation, observe?: (after: ApplicationCountingObservation) => void) => value(input, observe, true),
        request: (slot: RecordsSession) => preparations.get(slot)?.frame,
        getFrame: (sessionID: string) => preparations.get(getSlot(sessionID))?.frame,
        async readBasis(slot: RecordsSession, budgetRemainingMs: number): Promise<PolicyBasis | null> {
            const start = now(), id = policy(slot).sessionId
            if (!id || budgetRemainingMs <= 0) return null
            const result = await readPolicyView(context, id as Session.ID, slot, config, logger)
            return now() - start <= budgetRemainingMs ? result.basis : null
        },
        async revalue(sessionID: string, view: View) {
            const slot = getSlot(sessionID), previous = scalars.get(slot)
            if (!previous) throw new Error("ICM correction has no original scalar valuation")
            const fresh = await readPolicyView(context, sessionID as Session.ID, slot, config, logger)
            if (fresh.basis.revision !== view.revision) throw new Error("ICM correction basis moved")
            const inputs = fresh.basis.policyGraph.appliedInputs.flatMap((entry) => entry.record ? [entry.record] : [])
            const valued = await value({ basis: fresh.basis, finished: { graph: policy(slot).outputAuthority,
                regions: policy(slot).manage.regionRevisions, state: slot.ownerState },
                counter: previous.scopes[0].counter, effects: previous.input.effects, beforeInputs: inputs, afterInputs: inputs }, undefined, false, previous)
            scalars.delete(slot)
            return { state: valued.state, delta: valued.delta }
        },
        async reconcile(sessionID: string, view: View, reading?: Reading) {
            const slot = getSlot(sessionID)
            await repair(slot, view, reading)
            const prep = preparations.get(slot)
            if (prep) { prep.frame = undefined; prep.inputs = undefined; prep.prepared = undefined }
            scalars.delete(slot)
        },
        /** Caller forwards accepted OWN commits with their known author position.
         * Missing metadata deliberately leaves the revision gate to perform repair. */
        observeCommit(sessionID: string, batch: Parameters<ContextDomain["commit"]>[1], result: Awaited<ReturnType<ContextDomain["commit"]>>, authorSeq: number,
            carrierAnchors: ReadonlyMap<string, number> = new Map()) {
            if (!result.ok) return
            const slot = getSlot(sessionID)
            if (batch.records.some((record) => record.kind === "carrier" && !carrierAnchors.has(record.id))) return
            observeAccountingCommit(slot, { ...batch, revision: result.revision, authorSeq, deltaStale: !!result.normalized?.length },
                batch.records.flatMap((record) => record.kind === "carrier" && carrierAnchors.has(record.id) ?
                    [{ id: record.id, revision: result.revision, anchorSeq: carrierAnchors.get(record.id)! }] : []),
                [...batch.retire ?? [], ...result.closure ?? []])
            if (slot.accounting?.expectedRevision === result.revision) {
                for (const edge of batch.supersede ?? []) for (const id of edge.ids) slot.accounting.effects?.delete(id)
                for (const record of batch.records) if ((record.kind === "replace" || record.kind === "dropItem") && (record.meta as any)?.kind !== "applied-call")
                    slot.accounting.effects?.set(record.id, { revision: result.revision, target: { ...record.target,
                        field: record.kind === "dropItem" ? "item" : record.field } })
            }
            if ("labels" in batch && slot.accounting) observeAccountingTemplate(slot.accounting, batch.labels ?? null, batch.base, batch.state)
        },
        /** Use as the reconciler/bridge's activity notification, never as a charge ledger. */
        applied(sessionID: Session.ID) { const prep = preparations.get(getSlot(sessionID)); if (prep) prep.inputs = undefined },
    }
}
