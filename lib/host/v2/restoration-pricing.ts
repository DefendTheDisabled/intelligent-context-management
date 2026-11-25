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

type AppliedField = "tool.input" | "tool.output"
/** A call's input timeline keeps its original key bytes; a result timeline (CP-ctx-090) has a disjoint key. */
export const inputKey = (messageID: string, callID: string, field: AppliedField = "tool.input") =>
    field === "tool.input" ? `${messageID}\0${callID}` : `${messageID}\0${callID}\0${field}`
/** Input transitions keep the key bytes deltas from earlier packets carry; result transitions add the field. */
export const transitionKey = (messageID: string, callID: string, before: string | null, after: string | null,
    field: AppliedField = "tool.input") =>
    JSON.stringify(field === "tool.input" ? [messageID, callID, before, after] : [messageID, callID, before, after, field])
/** The text a field contributes: an input's serialized object, a result's text (CP-ctx-090 C8). */
export const fieldText = (field: AppliedField, value: unknown): string =>
    field === "tool.input" ? JSON.stringify(value) : typeof value === "string" ? value : ""
const callOf = (messageID: string, callID: string) => `${messageID}\0${callID}`
/** A field's presented text: an input's serialized object, a completed result's text. */
export function presentedFieldText(part: { readonly state: any }, field: AppliedField): string {
    if (field === "tool.input") return JSON.stringify(part.state.input)
    return part.state.status === "completed" && typeof part.state.output === "string" ? part.state.output : ""
}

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

/** Only numeric operands and selectors survive the admitted authoritative pull. One item per call and field;
 * `field` is absent for an input (CP-ctx-090). The restoration charge sums a call's fields before clamping.
 *
 * An input item's term is the presented input minus `assumed`, as before CP-ctx-090. A result item's term is its
 * `charge` (CP-ctx-090 C8, re-review R4): the sum, over the result's applied-call transitions not yet in a priced
 * delta, of each transition's own change in the field's value (its head, or with no head the ordinary record then
 * effective, else raw). It reads stored values, never the presented text, so Core's message label never enters it,
 * and a change no applied-call transition made (an ordinary edit, its undo, its retirement) is left to the ordinary
 * graph's own delta or restoration. `assumed` is that state's cost, kept for diagnostics. */
export type PricedAppliedInputs = readonly {
    readonly messageID: string; readonly callID: string; readonly field?: AppliedField; readonly assumed: number
    readonly charge?: number
}[]
const fieldOf = (item: { readonly field?: AppliedField }): AppliedField => item.field ?? "tool.input"
const priced = (messageID: string, callID: string, field: AppliedField, assumed: number, charge = 0) =>
    field === "tool.input" ? { messageID, callID, assumed } : { messageID, callID, field, assumed, charge }
export function priceAppliedInputs(facts: AccountingFacts, inputs: AppliedCallAccountingView,
    reading: Pick<Reading, "revision"> | undefined, counter: OverflowTokenCounter, strict = false): PricedAppliedInputs {
    type Call = AppliedCallAccountingView["calls"][number]
    // CP-ctx-090 C8 (code review M06): a call's fields form one presented state. Group them, so the assumed state is
    // one that existed, and a revision where several fields changed advances only on proof for every one of them.
    const byCall = new Map<string, Call[]>()
    for (const call of inputs.calls) byCall.set(callOf(call.messageID, call.callID), [...(byCall.get(callOf(call.messageID, call.callID)) ?? []), call])
    const out: { messageID: string; callID: string; field?: AppliedField; assumed: number }[] = []
    for (const fields of byCall.values()) {
        // A field's state is its applied-call head and, under it, what the field shows with no head at that cut (code
        // review R3-M2): the ordinary record effective then, or the raw value. A later ordinary edit never stands in for
        // an earlier cut's value.
        type State = { readonly head: AppliedCallHead | null; readonly bare: unknown }
        const memo = new Map<string, number | undefined>()
        /** A failed non-strict count prices as `failed` gives: 0 for an assumed state, so the charge errs high. */
        const costOf = (call: Call, value: unknown, failed: (text: string) => number = () => 0) => {
            const text = fieldText(fieldOf(call), value)
            if (!memo.has(text)) {
                const counted = tryCount(counter, text)
                if (!counted.ok && strict) throw new Error("ICM token quote input price unavailable")
                memo.set(text, counted.ok ? counted.value : undefined)
            }
            return memo.get(text) ?? failed(text)
        }
        const cost = (call: Call, state: State) => costOf(call, state.head?.value ?? state.bare)
        /** A field's state once the transitions `advanced` admits are applied, in revision order. */
        const headAt = (call: Call, advanced: (revision: number) => boolean): State => {
            let state: State = { head: call.atReading, bare: call.readingBare ?? call.full }
            for (const transition of call.transitions)
                if (advanced(transition.revision)) state = { head: transition.after, bare: transition.afterBare ?? call.full }
            return state
        }
        /** A result's charge: each applied-call transition after the last one `advanced` admits, by its own change. */
        const chargeAfter = (call: Call, advanced: (revision: number) => boolean) => {
            let last = -1
            call.transitions.forEach((transition, index) => { if (advanced(transition.revision)) last = index })
            // A failed count errs high: an after-value at its length in characters, a before-value at 0.
            return call.transitions.slice(last + 1).reduce((sum, transition) =>
                sum + costOf(call, transition.after?.value ?? transition.afterBare ?? call.full, (text) => text.length)
                    - costOf(call, transition.before?.value ?? transition.beforeBare ?? call.full), 0)
        }
        const revisions = [...new Set(fields.flatMap((call) => call.transitions.map((item) => item.revision)))].sort((a, b) => a - b)
        let advanced: (revision: number) => boolean
        if (reading?.revision === undefined) {
            // No bound reading: the cut the call actually presented that leaves the largest charge (an input's
            // cheapest state; a result's transitions since then).
            const options = [Number.NEGATIVE_INFINITY, ...revisions].map((at) => (revision: number) => revision <= at)
            const score = (option: (revision: number) => boolean) => fields.reduce((sum, call) => fieldOf(call) === "tool.output"
                ? sum - chargeAfter(call, option) : sum + cost(call, headAt(call, option)), 0)
            advanced = options.reduce((best, option) => score(option) < score(best) ? option : best)
        } else {
            const proven = new Set(revisions.filter((revision) => revision <= reading.revision! || fields.every((call) => {
                const transition = call.transitions.find((item) => item.revision === revision)
                return !transition || pricedInputTransition(facts, revision, counter, transitionKey(call.messageID, call.callID,
                    transition.before?.recordID ?? null, transition.after?.recordID ?? null, fieldOf(call)))
            })))
            advanced = (revision) => proven.has(revision)
        }
        for (const call of fields) out.push(priced(call.messageID, call.callID, fieldOf(call), cost(call, headAt(call, advanced)),
            fieldOf(call) === "tool.output" ? chargeAfter(call, advanced) : undefined))
    }
    return out
}

/** A tuple-priced AP transition is assumed on the AFTER side only. Outside an
 * application the timeline above retains P3's positive-only/no-forward-relief rule. */
export function applicationInputPrices(prices: PricedAppliedInputs, before: RecordApplicationValuation["beforeInputs"],
    after: RecordApplicationValuation["afterInputs"], messages: WithParts[], counter: OverflowTokenCounter, proven?: readonly string[]): PricedAppliedInputs {
    const heads = (records: typeof before) => new Map(records.flatMap((record) => record.kind === "replace" &&
        (record.field === "tool.input" || record.field === "tool.output") && "callID" in record.target
        ? [[inputKey(record.target.messageID, record.target.callID!, record.field), record] as const] : []))
    const old = heads(before), next = heads(after), result = new Map(prices.map((item) => [inputKey(item.messageID, item.callID, fieldOf(item)), item]))
    for (const key of new Set([...old.keys(), ...next.keys()])) {
        const a = old.get(key), b = next.get(key), record = (a ?? b)!, target = record.target as { messageID: string; callID: string }
        const field = (record as { field: AppliedField }).field
        if (a?.id === b?.id || (proven && !proven.includes(transitionKey(target.messageID, target.callID, a?.id ?? null, b?.id ?? null, field)))) continue
        const part = messages.find((message) => message.info.id === target.messageID)?.parts.find((part) => part.type === "tool" && part.callID === target.callID)
        if (part?.type !== "tool") continue
        // An input is assumed at its presented after-value. A result's own transition here is in this application's
        // delta, so the result owes nothing after it (charge 0); `assumed` is its stored after-value, for diagnostics.
        const text = field === "tool.input" ? presentedFieldText(part, field) : fieldText(field, b?.kind === "replace" ? b.value : presentedFieldText(part, field))
        const value = tryCount(counter, text)
        if (!value.ok) throw new Error("ICM cannot price an application input transition")
        result.set(key, priced(target.messageID, target.callID, field, value.value))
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
                // CP-077's actual head timeline owns these inputs (and, CP-ctx-090, results), not generic retirement.
                if ((target.field === "tool.input" || target.field === "tool.output") && inputs.some((call) =>
                    call.messageID === target.messageID && call.callID === target.callID && fieldOf(call) === target.field)) continue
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
        // CP-ctx-090 C8: a call's fields are summed before the clamp, so a result that shrinks offsets an input
        // that grows; an input-only call prices exactly as before.
        const growth = new Map<string, number>()
        for (const call of inputs) {
            if (!inside(call.messageID)) continue
            const message = byID.get(call.messageID)
            const part = message?.parts.find((part) => part.type === "tool" && part.callID === call.callID)
            if (part?.type !== "tool" || (message!.info.id === pricing.anchorMessageID && anchorPartSide(message!, part) === "post")) continue
            const field = fieldOf(call)
            const key = callOf(call.messageID, call.callID)
            if (field === "tool.output") {
                if (part.state.status === "completed") growth.set(key, (growth.get(key) ?? 0) + (call.charge ?? 0))
                continue
            }
            const current = presentedFieldText(part, field)
            const after = tryCount(pricing.counter, current)
            if (!after.ok && pricing.strict) refuse("restored-input", after.cause)
            growth.set(key, (growth.get(key) ?? 0) + (after.ok ? after.value : degradedTokens(transaction, "restored-input", current)) - call.assumed)
        }
        for (const value of growth.values()) total += Math.max(0, value)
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
