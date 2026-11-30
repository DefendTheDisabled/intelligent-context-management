import type { SessionState, WithParts } from "../../state/types"
import type { PluginConfig } from "../../config"
import type { Logger } from "../../logger"
import type { OverflowTokenCounter } from "../../token-utils"
import { applyManagement } from "../../messages/apply-management"
import { stripIcmMessageIdTags, generateStableId } from "../../messages/utils"
import { cloneStateForValuation, priceDetailedProjectionView, isProjectionValuationFailure, viewSideOf, type ViewSidePartition, type ProjectionPartMask } from "../../tools/projection-queue-valuation"
import { tryCountBatch } from "../../messages/overflow-currency"
import { anchorPartSide } from "../../state/utils"
import { emptyRemoval, type ScopedRemovalAccounting } from "../../accounting/removal-guard"
import { TOOL_RESULT_OVERHEAD } from "../../messages/overflow-protection"
import type { RecordApplicationValuation } from "./records/tool-bridge"
import type { CountingView } from "./canonical-counting"
import type { AccountingRequestData } from "./accounting-contract"
import type { Reading } from "./owner-contract"
import { isNativelyCompacted, isReplayExcluded } from "../../shared-utils"
import { guardRemovalApplication } from "../../accounting/removal-guard"
import { omitsReasoningCredit, resolveRemovalRoute } from "../../messages/reasoning-credit"
import { composeReadingDelta } from "./restoration-pricing"
import { readRecordHistory, readPolicyRecordGraph, policyRecords, selectWithholdingHeads } from "./records/read"
import { loadContextRuntime } from "./capability"
import { applyFrozen, placeCoreCarriers, type PolicyBasis } from "./policy-view"
import { forkRegionCensus } from "./fork-regions"
import { deriveCurrentCompressionSnapshot } from "../../state/current-compression"
import { asyncRegionKey, classifyAsyncCallbacks } from "../../messages/async-task-return"
import { storedWithholdingRegion } from "./withholding"
import { unloadedLeaves } from "./row-index"

/**
 * One stored row's counting form, as the application views price it. S1: copy-on-write over the shared raw basis, not a
 * whole-session clone. A message is copied only when its counting form differs from raw: dropped reasoning removed
 * (`host.row.reasoningDropped`), native reasoning metadata mirrored to `openai` (where the reasoning-credit detector reads
 * the replayed payload), echoed labels stripped when `strip`. Unchanged messages are the raw objects, which
 * `applyManagement` and the writers below never modify in place. Exported so A1's GPT replay certification
 * (CP-ctx-101 A1-G) runs this function rather than a copy of it.
 */
export function countingForm(message: WithParts, strip: boolean): WithParts {
    let parts: WithParts["parts"] | undefined
    const kept = message.host?.row.reasoningDropped
        ? message.parts.filter((part) => part.type !== "reasoning") : message.parts
    if (kept !== message.parts) parts = kept
    kept.forEach((part, index) => {
        let next: typeof part | undefined
        // S2: an index skeleton's unloaded part is in a row this view does not present.
        if (unloadedLeaves(part)?.length) return
        if (part.type === "reasoning" && (part as any).metadata?.native)
            next = { ...part, metadata: { ...(part as any).metadata, openai: (part as any).metadata.native } } as typeof part
        else if (strip && part.type === "text") {
            const text = stripIcmMessageIdTags(part.text)
            if (text !== part.text) next = { ...part, text }
        } else if (strip && part.type === "tool" && (part as any).metadata?.providerExecuted !== true && part.state.status === "completed") {
            // Core never strips a provider-executed result (present.ts), so neither does this basis (C13 review #3).
            const output = stripIcmMessageIdTags(part.state.output)
            if (output !== part.state.output) next = { ...part, state: { ...part.state, output } }
        } else if (strip && part.type === "tool" && (part as any).metadata?.providerExecuted !== true &&
            part.state.status === "error" && typeof part.state.error === "string") {
            // CP-ctx-087 C13: Core also strips an echo from a local error.message (CP-ocp-097 17.44).
            const error = stripIcmMessageIdTags(part.state.error)
            if (error !== part.state.error) next = { ...part, state: { ...part.state, error } }
        }
        if (next) (parts ??= [...kept])[index] = next
    })
    return parts ? { ...message, parts } : message
}

/** Real v1 presentation on invocation-local clones; CP-077 overlays are the
 * bridge's ACTUAL beforeInputs/afterInputs, never a speculative qualification. */
export function renderApplicationViews(
    input: RecordApplicationValuation, policy: SessionState, config: PluginConfig, logger: Logger,
): { before: WithParts[]; after: WithParts[]; afterState: SessionState } {
    const render = (after: boolean) => {
        const state = cloneStateForValuation(policy)
        state.outputAuthority = after ? structuredClone(input.finished.graph) : structuredClone(input.basis.policyGraph.graph)
        state.manage.regionRevisions = structuredClone(after ? input.finished.regions : input.basis.policyGraph.regions)
        const retired = new Set(after ? input.finished.withholding?.retire : [])
        if (retired.size) {
            const outcomes = classifyAsyncCallbacks(input.basis.mapped.messages)
            for (const entry of input.basis.view.records) {
                const record = entry.record
                if (!retired.has(entry.id) || record?.kind !== "replace") continue
                const callID = record.field === "tool.output" ? record.target.callID : input.basis.mapped.shells.get(record.target.messageID)?.callID
                if (callID) { state.overflowWithheldCallIds.delete(callID); state.overflowWithheldOutputs.delete(callID) }
                else {
                    const outcome = outcomes.get(record.target.messageID)
                    if (outcome?.kind === "classified") {
                        const key = asyncRegionKey({ kind: "async-task-return-region", parentMessageId: record.target.messageID,
                            partId: outcome.witness.partId, region: outcome.value.regionTag })
                        state.overflowWithheldRegionKeys.delete(key); state.overflowWithheldRegions.delete(key)
                    }
                }
            }
            for (const record of input.finished.withholding?.records ?? []) {
                const stored = storedWithholdingRegion({ record, meta: record.meta }, policy.sessionId!, input.basis.view.fork)
                if (!stored) continue
                const region = stored.current
                const key = asyncRegionKey({ kind: "async-task-return-region", parentMessageId: region.parentMessageId,
                    partId: region.partId, region: region.region === "task_error" ? "task_error" : "task_result" })
                state.overflowWithheldRegionKeys.add(key); state.overflowWithheldRegions.set(key, region)
            }
        }
        // S1: copy-on-write over the shared raw basis (`countingForm`).
        const strip = input.basis.view.template !== null
        const messages = input.basis.mapped.messages.map((message) => countingForm(message, strip))
        applyManagement(state, logger, { ...config, tools: { ...config.tools, settings: {
            ...config.tools.settings, appliedCallPlaceholders: false,
        } } }, messages, { overflowCounter: input.counter })
        placeCoreCarriers(messages, input.basis.view,
            deriveCurrentCompressionSnapshot(state, input.basis.mapped.messages).view.activeBlocks,
            input.basis.policyGraph.carriers)
        const foreign = forkRegionCensus(input.basis.view, undefined, input.basis.mapped).orphaned
        // Accepted record presentation is independent of v1's proposed registry clearing.
        applyFrozen([...selectWithholdingHeads(input.basis.policyGraph.withholding.filter((entry) => !retired.has(entry.id))),
            ...input.basis.view.records.filter((entry) => foreign.has(entry.id) && !retired.has(entry.id))]
            .sort((a, b) => a.createdSeq - b.createdSeq), messages)
        if (after) applyFrozen((input.finished.withholding?.records ?? []).map((record) => ({ record })), messages)
        applyFrozen((after ? input.afterInputs : input.beforeInputs).map((record) => ({ record })), messages)
        const byID = new Map(messages.map((message) => [message.info.id, message]))
        // V1 stable carrier IDs become their existing Core identities. New products
        // have no target address until committed, and may safely keep the v1 ID here.
        for (const record of state.outputAuthority.records) {
            if (!("createdBlockId" in record) || !("anchorMessageId" in record)) continue
            const coreID = input.basis.policyGraph.carriers.get(record.createdBlockId)
            const message = byID.get(generateStableId("msg_icm_summary", record.anchorMessageId))
            if (message) {
                ;(message.info as any).icmAnchorID = record.anchorMessageId
                if (coreID) message.info.id = `ctx_${coreID}`
            }
        }
        // CP-ctx-101 S2: a refused response is sent as nothing, so neither view prices it, frames its tools or
        // re-appends it beside Core's frame (`accounting.ts` fallback).
        return { messages: messages.filter((message) => !isNativelyCompacted(state, message) && !isReplayExcluded(message)), state }
    }
    const before = render(false), after = render(true)
    return { before: before.messages, after: after.messages, afterState: after.state }
}

export function applicationPartition(messages: WithParts[], reading?: Pick<Reading, "assistantMessageID" | "revision">, products: WithParts[] = []): ViewSidePartition {
    const index = reading ? messages.findIndex((message) => message.info.id === reading.assistantMessageID) : -1
    // fu1 item 9: the same sets in the same order, without copying the prefix or the lists.
    const pre = new Set<string>(), summaries = new Set<string>()
    for (let i = 0; i <= index; i++) pre.add(messages[i].info.id)
    for (const id of pre) summaries.add(generateStableId("msg_icm_summary", id))
    const existing = new Set(messages.map((message) => message.info.id))
    for (const list of [messages, products]) for (const message of list) {
        const anchor = (message.info as any).icmAnchorID
        // An existing product has an actual before-view position. Only a new
        // product needs its logical anchor to establish the reading side.
        if (anchor !== undefined && (existing.has(message.info.id) ? pre.has(message.info.id) : pre.has(anchor)))
            summaries.add(message.info.id)
    }
    return { preAnchorMessageIds: pre, preAnchorSummaryCarrierIds: summaries, anchorMessageId: index < 0 ? null : reading!.assistantMessageID }
}

/** The v1 pricer is the definition of body/media/reasoning/message mass. Add its
 * exported tool framing term for an actually present local tool, not shell text. */
export function applicationPrice(state: SessionState, messages: WithParts[], counter: OverflowTokenCounter, partition: ViewSidePartition, mask?: ProjectionPartMask) {
    const detail = priceDetailedProjectionView(state, messages, counter, partition, "after", undefined, mask), total = detail.totals
    for (const message of messages) {
        for (const part of message.parts) if (part.type === "tool" && !(part.state as any).metadata?.icmCounted) {
            const side = (message.info.id === partition.anchorMessageId ? anchorPartSide(message, part) : null) ?? viewSideOf(message.info.id, partition)
            total[side] += TOOL_RESULT_OVERHEAD
            detail.entries.set(`${message.info.id}:${part.id}:tool-framing`, { side, kind: "framing", tokens: TOOL_RESULT_OVERHEAD })
        }
    }
    return { ...total, entries: detail.entries }
}

export function applicationRemoval(before: ReturnType<typeof applicationPrice>, after: ReturnType<typeof applicationPrice>): ScopedRemovalAccounting {
    const result = { pre: { removed: emptyRemoval(), added: 0 }, post: { removed: emptyRemoval(), added: 0 } }
    for (const [key, entry] of before.entries) if (!after.entries.has(key)) result[entry.side].removed = {
        ...result[entry.side].removed, [entry.kind]: result[entry.side].removed[entry.kind] + entry.tokens,
    }
    for (const [key, entry] of after.entries) if (!before.entries.has(key)) result[entry.side].added += entry.tokens
    return result
}

/** One pricer/guard/composition for execute, floor, correction and currency repair. */
export function priceApplicationChange(state: SessionState, beforeMessages: WithParts[], afterMessages: WithParts[],
    counter: OverflowTokenCounter, partition: ViewSidePartition, restore: (messages: WithParts[]) => number,
    base: number | null, saved?: { restorationBefore: number; retryUnchanged?: () => boolean }) {
    const price = (messages: WithParts[], mask?: ProjectionPartMask) => applicationPrice(state, messages, counter, partition, mask)
    let before: ReturnType<typeof applicationPrice>, after: typeof before
    try { before = price(beforeMessages); after = price(afterMessages) }
    catch (error) {
        if (!isProjectionValuationFailure(error) || base === null || !Number.isFinite(base) || !saved?.retryUnchanged?.()) throw error
        // Equal failed PRE bodies cancel in the delta; POST remains absolute for guards/HOLD.
        const commonPre = new Set<string>(), failed = new Set<string>()
        const identity = (key: string, side: string, kind: string) => JSON.stringify([key, side, kind])
        const check = () => { if (!saved.retryUnchanged!()) throw error }
        price(beforeMessages, (key, side, kind) => { check(); if (side === "pre") commonPre.add(identity(key, side, kind)); return true })
        price(afterMessages, (key, side, kind, texts) => {
            check()
            const id = identity(key, side, kind)
            if (commonPre.has(id) && !tryCountBatch(counter, [...texts]).ok) failed.add(id)
            return true
        })
        if (!failed.size) throw error
        const mask: ProjectionPartMask = (key, side, kind) => { check(); return failed.has(identity(key, side, kind)) }
        before = price(beforeMessages, mask); after = price(afterMessages, mask); check()
    }
    const restoreBefore = saved?.restorationBefore ?? restore(beforeMessages)
    const raw = { total: before.pre + before.post - after.pre - after.post, pre: before.pre - after.pre, post: before.post - after.post }
    const removal = applicationRemoval(before, after)
    // CP-ctx-084 C-3: the route from the policy state (its serving model, else the latest eligible user model).
    const omitsReasoning = omitsReasoningCredit(resolveRemovalRoute(state, beforeMessages))
    const guard = guardRemovalApplication((base === null ? before.pre : Math.max(0, base)) + restoreBefore, before.post, removal,
        undefined, undefined, { creditReasoning: !omitsReasoning })
    const delta = composeReadingDelta({ ...raw, pre: guard.preDelta }, beforeMessages, afterMessages, restore, restoreBefore)
    // CP-ctx-084 C-5: the relief a counts-only floor may spend. Where the policy holds it is the guard's own
    // credited relief (reasoning omitted, a contradicted remaining debit withheld, additions keeping their
    // sign); elsewhere it is today's raw total.
    const relief = omitsReasoning ? guard.preDelta + guard.postDelta : raw.total
    return { before, after, restoreBefore, removal, guard, relief, delta: { ...delta, raw } }
}

/** Rebuild ONLY ICM products at a revision on a fresh raw basis. This is a
 * counterfactual for pricing, not a Core presentation cache or historical raw copy. */
export async function applicationBasisAt(basis: PolicyBasis, revision: number, highWater: number, withoutNewWithholding?: number): Promise<PolicyBasis> {
    const records = basis.view.records.filter((entry) => entry.createdSeq <= revision &&
        !(entry.createdSeq === withoutNewWithholding && (entry.meta as any)?.kind === "withholding")).map((entry) => ({
        ...entry, retired: entry.retired && entry.retired.rev <= revision ? entry.retired : undefined,
    }))
    const masked = new Set(records.filter((entry) => !entry.retired).flatMap((entry) => entry.supersedes))
    const view = { ...basis.view, records: records.map((entry) => ({ ...entry, masked: masked.has(entry.id) })) }
    const applicable = policyRecords(view, await loadContextRuntime())
    const foreign = forkRegionCensus(view, undefined, basis.mapped).orphaned
    const readable = { ...view, records: view.records.filter((entry) => !foreign.has(entry.id)) }
    const owned = applicable.filter((entry) => !foreign.has(entry.id))
    const history = readRecordHistory(readable, basis.mapped, highWater, owned)
    const policyGraph = readPolicyRecordGraph(readable, basis.mapped, highWater, owned)
    return { ...basis, view, history, policyGraph }
}

/** CP-ctx-087 C13 review #1: an application dropped this row's label carrier but kept the row. Core plans the
 * row's one label on the row as it is after the application (CP-ocp-097 17.44, labels.ts plan), so the label
 * moves rather than leaving the request: the last tool when it is local, else the last local terminal tool
 * (completed or error); none while a local tool is unfinished; a trailing label when no tool can carry it. It is
 * placed once, so its tokens are never credited as removed. A trailing placement is also used where the row's
 * failed-empty state cannot be read here: it withholds removal credit rather than claiming it.
 * Placed as Core places it (identity.ts): inline on an error message or a text result; as a new text item on a
 * content result, which the canonical mapper joins with the result's join (`icmLabelJoin`); as a new text item at
 * the row's end when trailing. The receiver records the moved label as its suffix (C13 recheck), so a withholding
 * of that receiver in the same batch keeps the label out of the withheld body, as Core keeps it on the notice. */
function placeRowLabel(message: WithParts, suffix: string): void {
    const hosted = (part: any) => part.metadata?.providerExecuted === true
    const tools = message.parts.filter((part) => part.type === "tool") as any[]
    const last = tools.at(-1)
    const local = !last ? undefined : hosted(last)
        ? tools.findLast((part) => !hosted(part) && (part.state.status === "completed" || part.state.status === "error"))
        : last
    if (local) {
        if (local.state.status === "error" && typeof local.state.error === "string") {
            if (!local.state.error.endsWith(suffix)) local.state.error += suffix
            local.state.metadata = { ...local.state.metadata, icmFloorSuffix: suffix }
        } else if (local.state.status === "completed" && typeof local.state.output === "string") {
            const join = typeof local.state.metadata?.icmLabelJoin === "string" ? local.state.metadata.icmLabelJoin : ""
            if (!local.state.output.endsWith(suffix)) local.state.output += join + suffix
            local.state.metadata = { ...local.state.metadata, icmFloorSuffix: suffix } // a withholding in the same batch keeps it
        }
        return
    }
    if (tools.some((part) => !hosted(part))) return
    message.parts.push({ id: `${message.info.id}#icm-row-label`, sessionID: message.info.sessionID, messageID: message.info.id,
        type: "text", text: suffix, metadata: { icmFloorSuffix: suffix } } as any)
}

/** Apply only the ICM counterfactual to the original final request adapter. This
 * retains each surviving candidate's genuine address/canonical coordinates and
 * hook additions. It is not a second Core render or a prediction of co-tenants. */
export function applicationCountingView(frame: AccountingRequestData | undefined, before: WithParts[], after: WithParts[], force = false, reading?: Pick<Reading, "assistantMessageID">): CountingView {
    if (!frame?.view) return { messages: after, anchorIndex: reading ? after.findIndex((message) =>
        message.info.id === reading.assistantMessageID && message.parts.some((part) =>
            part.type === "tool" || part.type === "text" && part.text.trim().length > 0)) : -1,
        addresses: new Map(), canonicalIndices: new Map() }
    const old = new Map(before.map((message) => [message.info.id, message])), next = new Map(after.map((message) => [message.info.id, message]))
    const messages = structuredClone(frame.view.messages).flatMap((message) => {
        const previous = old.get(message.info.id), successor = next.get(message.info.id)
        if (!previous) return [message] // unsourced/other-hook additions are unchanged
        if (!successor) return []
        message.info = { ...previous.info }
        message.host = previous.host
        const priorParts = new Map(previous.parts.map((part) => [part.id, part]))
        const afterParts = new Map(successor.parts.map((part) => [part.id, part]))
        let carried: string | undefined
        message.parts = message.parts.flatMap((part) => {
            const previous = priorParts.get(part.id), successor = afterParts.get(part.id)
            if (!previous) return [part]
            if (!successor) {
                // CP-ctx-087 C13 review #1: Core plans the row's label after the application, so a dropped
                // carrier's label moves to the row's next carrier rather than leaving the request.
                const suffix = part.type === "tool" ? (part as any).state?.metadata?.icmFloorSuffix : (part as any).metadata?.icmFloorSuffix
                if (typeof suffix === "string" && suffix) carried = suffix
                return []
            }
            if (!force && JSON.stringify(previous) === JSON.stringify(successor)) return [part]
            const result = structuredClone(successor) as any
            const suffix = (part as any).state?.metadata?.icmFloorSuffix
            if (part.type === "tool" && result.type === "tool") {
                result.state.metadata = { ...result.state.metadata, ...(part.state as any).metadata }
                // C13 recheck: Core presents a replaced output as one text item ahead of the result's files
                // (present.ts), so a moved label joins it only when files make the result a content list.
                if (result.state.status === "completed" && (previous as any).state?.output !== (successor as any).state?.output)
                    result.state.metadata.icmLabelJoin = result.state.attachments?.length ? "\n\n" : ""
                if (typeof suffix === "string" && result.state.status === "completed" && !result.state.output.endsWith(suffix) && !result.state.metadata?.icmCounted)
                    result.state.output += suffix
                // CP-ctx-087 C13: Core keeps a changed errored call's error text and labels it again, so the
                // label is not removed (the suffix is set only for local errors, canonical-counting.ts).
                else if (typeof suffix === "string" && result.state.status === "error" && typeof result.state.error === "string" &&
                    !result.state.error.endsWith(suffix) && !result.state.metadata?.icmCounted)
                    result.state.error += suffix
            } else if (part.type === "text" && result.type === "text") {
                // A changed callback body keeps Core's already-placed label once.
                const suffix = (part as any).metadata?.icmFloorSuffix
                if (typeof suffix === "string" && !result.text.endsWith(suffix)) result.text += suffix
                result.metadata = { ...(part as any).metadata, ...result.metadata }
            }
            return [result]
        })
        if (carried) placeRowLabel(message, carried)
        return [message]
    })
    for (const [index, message] of after.entries()) {
        if (old.has(message.info.id) || messages.some((item) => item.info.id === message.info.id)) continue
        const following = after.slice(index + 1).find((item) => messages.some((current) => current.info.id === item.info.id))
        const position = following ? messages.findIndex((item) => item.info.id === following.info.id) : messages.length
        messages.splice(position, 0, structuredClone(message))
    }
    const anchorID = frame.view.messages[frame.view.anchorIndex]?.info.id
    const ids = new Set(messages.flatMap((message) => message.parts.map((part) => part.id)))
    return { messages, anchorIndex: anchorID ? messages.findIndex((message) => message.info.id === anchorID) : -1,
        addresses: new Map([...frame.view.addresses].filter(([id]) => ids.has(id))),
        canonicalIndices: frame.view.canonicalIndices }
}
