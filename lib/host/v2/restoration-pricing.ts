import type { WithParts, OverflowProjectionTransaction } from "../../state/types"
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
import { ProjectionValuationError } from "../../tools/projection-queue-valuation"
import type { RecordApplicationValuation } from "./records/tool-bridge"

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
    readonly inputs?: PricedAppliedInputs
    readonly facts: AccountingFacts
    /** The covered domain is fixed before rendering either side of an application. */
    readonly covered: ReadonlySet<string> | null
    readonly anchorMessageID?: string | null
    /**
     * What a failed count does. `true`: a strict token quote, which never substitutes bytes. `"valuation"`: an
     * application's before/after pricing (rpdeg review R4), which refuses as its removal pricing does
     * (`ProjectionValuationError`, the queue retained): a byte-substituted restoration would otherwise enter the
     * application's reading-relative delta, after-figure and installation with no record. Otherwise (the live
     * projection's additive charge) bytes, recorded on the caller's transaction.
     */
    readonly strict?: boolean | "valuation"
}

/** Only numeric operands and selectors survive the admitted authoritative pull. */
export type PricedAppliedInputs = readonly { readonly messageID: string; readonly callID: string; readonly assumed: number }[]
export function priceAppliedInputs(facts: AccountingFacts, inputs: AppliedCallAccountingView,
    reading: Pick<Reading, "revision"> | undefined, counter: OverflowTokenCounter, strict = false): PricedAppliedInputs {
    return inputs.calls.map((call) => {
        const cost = (head: AppliedCallHead | null) => {
            const value = tryCount(counter, JSON.stringify(head?.value ?? call.full))
            if (!value.ok && strict) throw new Error("ICM token quote input price unavailable")
            return value.ok ? value.value : 0
        }
        if (reading?.revision === undefined) return { messageID: call.messageID, callID: call.callID,
            assumed: Math.min(cost(call.atReading), ...call.transitions.flatMap((item) => [cost(item.before), cost(item.after)])) }
        let assumed: AppliedCallHead | null = call.atReading
        for (const transition of call.transitions) {
            if ((reading?.revision !== undefined && transition.revision <= reading.revision) ||
                pricedInputTransition(facts, transition.revision, counter,
                    transitionKey(call.messageID, call.callID, transition.before?.recordID ?? null, transition.after?.recordID ?? null)))
                assumed = transition.after
        }
        const value = tryCount(counter, JSON.stringify(assumed?.value ?? call.full))
        if (!value.ok && strict) throw new Error("ICM token quote input price unavailable")
        return { messageID: call.messageID, callID: call.callID, assumed: value.ok ? value.value : 0 }
    })
}

/** A tuple-priced AP transition is assumed on the AFTER side only. Outside an
 * application the timeline above retains P3's positive-only/no-forward-relief rule. */
export function applicationInputPrices(prices: PricedAppliedInputs, before: RecordApplicationValuation["beforeInputs"],
    after: RecordApplicationValuation["afterInputs"], messages: WithParts[], counter: OverflowTokenCounter, proven?: readonly string[]): PricedAppliedInputs {
    const heads = (records: typeof before) => new Map(records.flatMap((record) => record.kind === "replace" && record.field === "tool.input" ? [[inputKey(record.target.messageID, record.target.callID), record] as const] : []))
    const old = heads(before), next = heads(after), result = new Map(prices.map((item) => [inputKey(item.messageID, item.callID), item]))
    for (const key of new Set([...old.keys(), ...next.keys()])) {
        const a = old.get(key), b = next.get(key), target = (a ?? b)!.target
        if (a?.id === b?.id || (proven && !proven.includes(transitionKey(target.messageID, target.callID, a?.id ?? null, b?.id ?? null)))) continue
        const part = messages.find((message) => message.info.id === target.messageID)?.parts.find((part) => part.type === "tool" && part.callID === target.callID)
        if (part?.type !== "tool") continue
        const value = tryCount(counter, JSON.stringify(part.state.input))
        if (!value.ok) throw new Error("ICM cannot price an application input transition")
        result.set(key, { ...target, assumed: value.value })
    }
    return [...result.values()]
}

/** V1 journal-reconciliation's additive undo rule: current body, no credit for a
 * vanished summary or an unavailable displaced value. null covered means the
 * deliberately conservative extra charge on the full-view fallback.
 *
 * CP-ctx-058 5.4: a non-strict count that fails takes byte length and records the term on `transaction`, the
 * caller's own valuation copy of the step's transaction (the reading kernel passes it). With none, as on an
 * application's before/after pricing, nothing is recorded. */
export type RestorationCharge = (messages: WithParts[], transaction?: OverflowProjectionTransaction | null) => number
export function restorationPricer(scope: RestorationPricing): RestorationCharge {
    const { inputs = [], ...pricing } = scope
    const targets = new Map<string, RetirementRestoration["targets"][number]>()
    const carriers = new Set<string>()
    for (const item of scope.pending) {
        for (const target of item.targets)
            targets.set(JSON.stringify([target.messageID, target.field, target.callID, target.ordinal]), target)
        for (const id of item.carriers) carriers.add(id)
    }
    return (messages, transaction) => {
        const byID = new Map(messages.map((message) => [message.info.id, message]))
        const inside = (id: string) => pricing.covered === null || pricing.covered.has(id)
        const fullRows = new Set([...targets.values()].filter((target) => target.field === "row").map((target) => target.messageID))
        const model = selectReplayedRequestModel(messages)
        const refuse = (term: string, cause: unknown): never => {
            if (pricing.strict === "valuation") throw new ProjectionValuationError(
                `the projection currency (${pricing.counter.kind}) could not price a ${term} charge; the queue is unvalued in P and must be retained`, cause)
            throw new Error("ICM token quote restoration price unavailable")
        }
        const count = (texts: string[]) => {
            const value = tryCountBatch(pricing.counter, texts)
            if (!value.ok && pricing.strict) refuse("retirement-restoration", value.cause)
            return value.ok ? value.value : degradedBatchTokens(transaction, "retirement-restoration", texts)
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
            if (!after.ok && pricing.strict) refuse("restored-input", after.cause)
            total += Math.max(0, (after.ok ? after.value : degradedTokens(transaction, "restored-input", current)) - call.assumed)
        }
        return Math.max(0, total)
    }
}

/** R-123 (CP-ctx-074 Rev 46 §2.24): `charge` priced outside any step's projection transaction, for a delta that is
 * stored (the floor's composition), cached (the counter repair, `priceRevision`) or installed (`restoreWork`). A failed
 * non-strict count substitutes bytes exactly as before; each term it did so for is added to `terms` as
 * `<source>:<term>`, for the delta to carry (`AccountingDelta.degraded`) to the estimate later built from it. The
 * transaction exists only to collect terms: `recordDegradation` reads its profile and writes its record, nothing else. */
export function markedRestoration(charge: RestorationCharge, terms: string[], source: string): (messages: WithParts[]) => number {
    return (messages) => {
        const probe = { currency: { profile: null }, degradation: null } as unknown as OverflowProjectionTransaction
        const value = charge(messages, probe)
        for (const term of probe.degradation?.terms ?? []) if (!terms.includes(`${source}:${term}`)) terms.push(`${source}:${term}`)
        return value
    }
}

/** R-72. The total and raw pair remain reportable. Of the reading-relative pair, only `pre` is debited by a
 * future projection (as stored credit; installation measures post-reading growth afresh). `post` is the
 * remainder `raw.total - pre`: where CP-ctx-084's policy holds it CONTAINS the reasoning the guard omitted, so it
 * is never removal relief. Counts-only relief is the valuation's observed guarded `relief` (CP-ctx-084 C-5).
 * All writers call this function. */
export function composeReadingDelta(
    raw: AccountingDelta, before: WithParts[], after: WithParts[],
    restoration: (messages: WithParts[]) => number,
    restorationBefore?: number,
): AccountingDelta {
    const restoredBefore = restorationBefore ?? restoration(before), restoredAfter = restoration(after)
    const pre = raw.pre + restoredAfter - restoredBefore
    return { ...raw, raw: { total: raw.total, pre: raw.pre, post: raw.post }, pre, post: raw.total - pre,
        restoration: { before: restoredBefore, after: restoredAfter } }
}
