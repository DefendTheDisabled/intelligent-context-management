import type { WithParts } from "../../state/types"
import type { OverflowTokenCounter } from "../../token-utils"
import { collectMessageContents } from "../../token-utils"
import { tryCount, tryCountBatch, degradedTokens, degradedBatchTokens } from "../../messages/overflow-currency"
import { replayedReasoningTokens, selectReplayedRequestModel } from "../../messages/replayed-reasoning"
import type { AccountingFacts, AccountingDelta } from "./accounting-facts"
import { pricedAccountingCommit } from "./accounting-facts"
import { presentedPartContribution, TOOL_RESULT_OVERHEAD } from "../../messages/overflow-protection"
import type { RetirementRestoration } from "./restoration-facts"
import type { AppliedCallAccountingView, AppliedCallHead } from "./applied-call-restorations"
import type { Reading } from "./owner-contract"
import { anchorPartSide } from "../../state/utils"

export const inputKey = (messageID: string, callID: string) => `${messageID}\0${callID}`
export const transitionKey = (messageID: string, callID: string, before: string | null, after: string | null) =>
    JSON.stringify([messageID, callID, before, after])

/** A delta is proof only in its own arithmetic, never merely because hasDelta is true. */
export function pricedInputTransition(
    facts: AccountingFacts, revision: number, counter: OverflowTokenCounter, key: string,
): boolean {
    const value = pricedAccountingCommit(facts, revision, counter.kind)
    return value?.inputTransitions?.includes(key) === true
}

export interface RestorationPricing {
    readonly pending: readonly RetirementRestoration[]
    readonly reading?: Reading
    readonly counter: OverflowTokenCounter
    readonly inputs?: AppliedCallAccountingView | PricedAppliedInputs
    readonly facts: AccountingFacts
    /** The covered domain is fixed before rendering either side of an application. */
    readonly covered: ReadonlySet<string> | null
    readonly anchorMessageID?: string | null
}

/** Only numeric operands and selectors survive the admitted authoritative pull. */
export type PricedAppliedInputs = readonly { readonly messageID: string; readonly callID: string; readonly assumed: number }[]
export function priceAppliedInputs(facts: AccountingFacts, inputs: AppliedCallAccountingView,
    reading: Pick<Reading, "revision"> | undefined, counter: OverflowTokenCounter): PricedAppliedInputs {
    return inputs.calls.map((call) => {
        let assumed: AppliedCallHead | null = call.atReading
        for (const transition of call.transitions) {
            if ((reading?.revision !== undefined && transition.revision <= reading.revision) ||
                (!transition.deltaStale && transition.hasDelta && pricedInputTransition(facts, transition.revision, counter,
                    transitionKey(call.messageID, call.callID, transition.before?.recordID ?? null, transition.after?.recordID ?? null))))
                assumed = transition.after
        }
        const value = tryCount(counter, JSON.stringify(assumed?.value ?? call.full))
        return { messageID: call.messageID, callID: call.callID, assumed: value.ok ? value.value : 0 }
    })
}

/** V1 journal-reconciliation's additive undo rule: current body, no credit for a
 * vanished summary or an unavailable displaced value. null covered means the
 * deliberately conservative extra charge on the full-view fallback. */
export function restorationPricer(scope: RestorationPricing): (messages: WithParts[]) => number {
    const { inputs: rawInputs, ...pricing } = scope
    const targets = new Map<string, RetirementRestoration["targets"][number]>()
    const carriers = new Set<string>()
    for (const item of scope.pending) {
        for (const target of item.targets)
            targets.set(JSON.stringify([target.messageID, target.field, target.callID, target.ordinal]), target)
        for (const id of item.carriers) carriers.add(id)
    }
    return (messages) => {
        // Existing raw-view callers still observe newly established delta proof.
        // The numeric-input path is ready for admission-controlled callers; do not
        // silently freeze the current caller's proof before that wiring is done.
        const inputs = rawInputs && "calls" in rawInputs ? priceAppliedInputs(pricing.facts, rawInputs, pricing.reading, pricing.counter) : rawInputs ?? []
        const byID = new Map(messages.map((message) => [message.info.id, message]))
        const inside = (id: string) => pricing.covered === null || pricing.covered.has(id)
        const fullRows = new Set([...targets.values()].filter((target) => target.field === "row").map((target) => target.messageID))
        const model = selectReplayedRequestModel(messages)
        const count = (texts: string[]) => {
            const value = tryCountBatch(pricing.counter, texts)
            return value.ok ? value.value : degradedBatchTokens(null, "retirement-restoration", texts)
        }
        let total = 0
        for (const target of targets.values()) {
            if (!inside(target.messageID)) continue
            const message = byID.get(target.messageID)
            if (!message || (target.field !== "row" && fullRows.has(target.messageID))) continue
            if (target.field === "row") {
                total += count(collectMessageContents(message)) + replayedReasoningTokens(message, model, "addition")
                continue
            }
            const part = message.parts.find((part) => target.callID !== undefined ?
                part.type === "tool" && part.callID === target.callID :
                part.type === "text" && (target.ordinal === undefined || part.id === `${target.messageID}#${target.ordinal}`))
            if (!part || (message.info.id === pricing.anchorMessageID && anchorPartSide(message, part) === "post")) continue
            if (part.type === "tool") {
                if (target.field === "item") {
                    const contribution = presentedPartContribution(part)!
                    total += count(contribution.texts) + contribution.mediaTokens + ((part.state as any).metadata?.icmCounted ? 0 : TOOL_RESULT_OVERHEAD)
                    continue
                }
                // CP-077's actual head timeline owns these inputs, not generic retirement.
                if (target.field === "tool.input" && inputs.some((call) =>
                    call.messageID === target.messageID && call.callID === target.callID)) continue
                const state = part.state
                const text = target.field === "tool.input" ? JSON.stringify(state.input) :
                    state.status === "completed" ? state.output : state.status === "error" ? state.error : ""
                total += count([text])
            } else if (part.type === "text") total += count([part.text])
        }
        for (const id of carriers) {
            const message = byID.get(id)
            if (message && inside(id) && !fullRows.has(id)) total += count(collectMessageContents(message))
        }
        // Intentional v1 overlap with whole-row restoration. Do not subsume this
        // input term under fullRows (CP-077 R6b); do exclude calls absent NOW.
        for (const call of inputs) {
            if (!inside(call.messageID)) continue
            const message = byID.get(call.messageID)
            const part = message?.parts.find((part) => part.type === "tool" && part.callID === call.callID)
            if (part?.type !== "tool" || (message!.info.id === pricing.anchorMessageID && anchorPartSide(message!, part) === "post")) continue
            const current = JSON.stringify(part.state.input)
            const after = tryCount(pricing.counter, current)
            total += Math.max(0, (after.ok ? after.value : degradedTokens(null, "restored-input", current)) - call.assumed)
        }
        return Math.max(0, total)
    }
}

/** R-72. The total and raw pair remain reportable. The reading-relative pair is
 * the only pair a future projection may debit. All writers call this function. */
export function composeReadingDelta(
    raw: AccountingDelta, before: WithParts[], after: WithParts[],
    restoration: (messages: WithParts[]) => number,
): AccountingDelta {
    const restoredBefore = restoration(before), restoredAfter = restoration(after)
    const pre = raw.pre + restoredAfter - restoredBefore
    return { ...raw, raw: { total: raw.total, pre: raw.pre, post: raw.post }, pre, post: raw.total - pre,
        restoration: { before: restoredBefore, after: restoredAfter } }
}
