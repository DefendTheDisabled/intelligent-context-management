import type { Session } from "@opencode/schema/session"
import type { PluginConfig } from "../../config"
import type { Logger } from "../../logger"
import { cloneStateForValuation } from "../../tools/projection-queue-valuation"
import { classifyAsyncCallbacks } from "../../messages/async-task-return"
import { asyncLaunchOf, asyncCallbackOf } from "../tool-binding"
import { beginIcmApplication, type IcmV2Application } from "./state-commit"
import { createIcmV2SessionState } from "./session-state"
import { restorePolicyHistory } from "./lifecycle"
import { loadIcmV2State } from "./loaded-state"
import { readPolicyView, type PolicyBasis, type RecordsSession } from "./policy-view"
import { commitFinishedGraph } from "./records/compile"
import { liveWithholding, planWithholdingRecovery, storedWithholdingRegion } from "./withholding"
import type { ContextDomain, PreRenderFacts, View } from "./owner-contract"
import type { IcmV2Accounting } from "./accounting"
import type { RecordApplicationValued } from "./records/tool-bridge"
import { refreshAccountingFacts, type AccountingFacts } from "./accounting-facts"
import { restoreRetirementFacts } from "./restoration-facts"

/** Existing ACF S14 wire subset. Revisions are opaque; reset replaces the baseline.
 * Encoded rows are inspected only for dependency metadata, never retained. */
export type SessionChanges = (input: { sessionID: Session.ID; after?: string }) => Promise<{
    revision: string; reset: boolean;
    entries: readonly { seq: number; message: { id: string; type: string; metadata?: unknown; content?: readonly unknown[] } }[];
}>
interface Dependencies { rows: Set<string>; children: Set<string> }
interface Qualified extends Dependencies { cursor: string; recordRevision: number; model: string }
const modelKey = (facts: PreRenderFacts) => JSON.stringify([facts.model.providerID, facts.model.id])
const hasWithholding = (view: View) => view.records.some((entry) => !entry.retired && !entry.masked &&
    (entry.meta as { kind?: string } | undefined)?.kind === "withholding")
function dependencies(basis: Pick<PolicyBasis, "mapped" | "view">, sessionID: string): Dependencies {
    const rows = new Set<string>(), children = new Set<string>(), launches = new Map<string, { row: string; notification?: string }>()
    for (const message of basis.mapped.messages) for (const part of message.parts)
        if (part.type === "tool") {
            const launch = asyncLaunchOf({ type: "tool", id: part.callID, name: part.tool, state: part.state } as Parameters<typeof asyncLaunchOf>[0])
            launches.set(part.callID, { row: message.info.id, notification: launch?.notificationID })
        }
    const outcomes = classifyAsyncCallbacks(basis.mapped.messages)
    for (const entry of basis.view.records.filter(liveWithholding)) {
        const target = entry.record && "target" in entry.record ? entry.record.target : undefined
        if (!target) continue
        rows.add(target.messageID)
        const original = storedWithholdingRegion(entry, sessionID, basis.view.fork)
        if (original) children.add(original.original.childSessionId)
        const outcome = outcomes.get(target.messageID)
        if (outcome?.kind !== "classified") continue
        children.add(outcome.witness.childSessionId)
        const parent = launches.get(outcome.witness.sourceTaskCallId)
        if (parent) { rows.add(parent.row); if (parent.notification) rows.add(parent.notification) }
    }
    return { rows, children }
}
export function withholdingChangesAffect(change: Awaited<ReturnType<SessionChanges>>, known: Dependencies): boolean {
    if (change.reset) return true
    return change.entries.some(({ message }) => {
        if (known.rows.has(message.id) || message.type === "compaction") return true
        const callback = asyncCallbackOf(message)
        if (callback?.childID && known.children.has(callback.childID)) return true
        return message.type === "assistant" && (message.content ?? []).some((value) => {
            if (!value || typeof value !== "object" || (value as { type?: unknown }).type !== "tool") return false
            const launch = asyncLaunchOf(value as Parameters<typeof asyncLaunchOf>[0])
            return !!launch && (!!launch.childID && known.children.has(launch.childID) ||
                !!launch.notificationID && known.rows.has(launch.notificationID))
        })
    })
}

/** The only retained material is S14's cursor and live-WH dependency IDs. The
 * existing application token owns all awaited work; this is not another lane.
 * R89: raw launch/callback edits can leave the presentation revision, latest
 * usage and tail unchanged. Volatile events are not an awaited read barrier.
 * Hence a live-WH preparation owes one delta, plus one immediate publication
 * fence only when retiring; driver-services' recoveryPrepared hands off a cold
 * poll to that SAME preparation. No-WH returns before either view or delta. */
export function createWithholdingRecovery(options: {
    context: ContextDomain; config: PluginConfig; logger: Logger; changes?: SessionChanges
    getSlot(id: Session.ID): RecordsSession | undefined
    value: IcmV2Accounting["valueRecovery"]
    /** Called only for a durable outcome, with no captured pre-write graph. */
    changed(id: Session.ID, view: View, value: RecordApplicationValued, accounting: AccountingFacts): void
}) {
    const qualified = new Map<string, Qualified>()
    const { context, config, logger } = options
    return {
        async run(facts: PreRenderFacts, supplied?: View, admitted?: IcmV2Application, valid?: () => void): Promise<View | undefined> {
            const warm = options.getSlot(facts.sessionID)
            if (supplied ? !hasWithholding(supplied) : !warm?.accounting?.withholdingIDs?.size) {
                qualified.delete(facts.sessionID); return supplied
            }
            const subject = warm ?? { released: false }
            const operation = admitted ?? beginIcmApplication(context, facts.sessionID, subject)
            const current = () => {
                operation.check(); valid?.()
                if (options.getSlot(facts.sessionID) !== warm) throw new Error("ICM withholding recovery lost its lifecycle entry")
            }
            try {
                const changes = options.changes
                if (!changes) throw new Error("ICM live withholding recovery requires the existing S14 session.changes capability")
                const previous = qualified.get(facts.sessionID)
                const change = await changes({ sessionID: facts.sessionID, after: previous?.cursor })
                current()
                const recordRevision = supplied && supplied.revision !== warm?.accounting?.expectedRevision ? supplied.revision : warm?.accounting?.recordRevision
                if (previous && previous.recordRevision === recordRevision &&
                    previous.model === modelKey(facts) && !withholdingChangesAffect(change, previous)) {
                    qualified.set(facts.sessionID, { ...previous, cursor: change.revision })
                    return supplied
                }
                const slot = createIcmV2SessionState() as RecordsSession
                if (warm?.policy) {
                    slot.ownerState = warm.ownerState; slot.policy = cloneStateForValuation(warm.policy)
                } else {
                    if (!supplied) throw new Error("ICM cold withholding recovery has no admitted latest state")
                    const loaded = await loadIcmV2State(context, facts.sessionID, supplied, false, operation)
                    current()
                    if (loaded.normalizations.length) throw new Error("ICM withholding recovery must follow normalization")
                    slot.ownerState = loaded.state; slot.policy = restorePolicyHistory(loaded.state, facts.sessionID)
                }
                const read = await readPolicyView(context, facts.sessionID, slot, config, logger, facts.model, () => { current(); return true }, operation)
                current()
                const basis = read.basis, deps = dependencies(basis, facts.sessionID)
                const plan = planWithholdingRecovery(basis, { graph: basis.policyGraph.graph, regions: basis.policyGraph.regions }, slot.policy!, config, logger)
                if (!plan.retire.length) {
                    qualified.set(facts.sessionID, { ...deps, cursor: change.revision,
                        recordRevision: basis.revision === warm?.accounting?.expectedRevision ? warm.accounting.recordRevision ?? basis.revision : basis.revision,
                        model: modelKey(facts) })
                    return supplied
                }
                const valued = await options.value(facts, basis, slot.ownerState, plan, operation, warm)
                current()
                // A raw/correlation edit need not move Core's record clock. Qualify
                // the exact dependencies again before emitting a removal decision.
                const fence = await changes({ sessionID: facts.sessionID, after: change.revision })
                current()
                if (withholdingChangesAffect(fence, deps)) throw new Error("ICM withholding dependencies changed during recovery; retry from fresh evidence")
                const result = await commitFinishedGraph(context, facts.sessionID, slot, basis, {
                    graph: basis.policyGraph.graph, regions: basis.policyGraph.regions, state: valued.state,
                    delta: valued.delta, withholding: plan, purpose: "withholding-recovery",
                }, { kind: "preparation" }, { operation,
                    revalue: async () => { throw new Error("ICM withholding-only commit unexpectedly normalized an omission") },
                })
                current()
                if (!result.result.ok) throw new Error(`ICM withholding recovery refused: ${JSON.stringify(result.result.rejected)}`)
                const view = await context.view(facts.sessionID, { presented: false, boundary: "latest", bodies: true })
                current()
                if (view.revision !== result.result.revision) throw new Error("ICM withholding recovery was overtaken before publication")
                qualified.set(facts.sessionID, { ...dependencies({ mapped: basis.mapped, view }, facts.sessionID),
                    cursor: fence.revision, recordRevision: view.revision, model: modelKey(facts) })
                if (warm) {
                    const draft = { accounting: warm.accounting, policy: warm.policy }
                    refreshAccountingFacts(draft, view)
                    draft.accounting!.reasoning = warm.accounting?.reasoning
                    draft.accounting!.template = warm.accounting?.template
                    await restoreRetirementFacts(draft.accounting!, view, facts.reading)
                    current()
                    const head = await context.view(facts.sessionID, { presented: false, boundary: "latest" })
                    current()
                    if (head.released || head.revision !== view.revision) throw new Error("ICM withholding publication was overtaken")
                    options.changed(facts.sessionID, view, valued, draft.accounting!)
                }
                logger.forSession(facts.sessionID).debug("ICM withholding recovery committed", { retired: plan.retire, rebound: plan.records.map((r) => r.id), revision: view.revision })
                return view
            } catch (error) {
                qualified.delete(facts.sessionID)
                if (!admitted && operation.dispatched && warm && !warm.released && options.getSlot(facts.sessionID) === warm) operation.suspend()
                throw error
            } finally {
                if (!admitted && operation.running) operation.finish()
            }
        },
        forget(id: string) { qualified.delete(id) },
        dispose() { qualified.clear() },
    }
}
