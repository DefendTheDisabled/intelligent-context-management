import assert from "node:assert/strict"
import { test } from "node:test"
import { restorationPricer, composeReadingDelta, transitionKey } from "../lib/host/v2/restoration-pricing"
import { creditAfterReading, decodeAccountingDelta, type AccountingFacts } from "../lib/host/v2/accounting-facts"
import { canonicalCountingView, policyAnchor } from "../lib/host/v2/canonical-counting"
import { applicationCountingView, applicationPartition } from "../lib/host/v2/application-accounting"
import { generateStableId } from "../lib/messages/utils"
import type { WithParts } from "../lib/state/types"
import type { AccountingRequest } from "../lib/host/v2/accounting-contract"
import type { AppliedCallAccountingView } from "../lib/host/v2/applied-call-restorations"
import type { Reading } from "../lib/host/v2/owner-contract"
import { extractToolContent } from "../lib/token-utils"

const counter = { kind: "chars", count: (text: string) => text.length, countBatch: (texts: string[]) => texts.filter(Boolean).join(" ").length }
const facts = (): AccountingFacts => ({ expectedRevision: 3, commits: new Map(), carriers: new Map(), retired: new Set() })
const row = (id: string, text: string): WithParts => ({ info: { id, role: "user", time: { created: 1 } }, parts: [{ id: `${id}#0`, type: "text", text }] } as WithParts)
const tool = (input: object, output = "body"): WithParts => ({ info: { id: "author", role: "assistant", time: { created: 1 } },
    parts: [{ id: "author#0", type: "tool", tool: "extract-distill", callID: "call", state: { status: "completed", input, output } }] } as WithParts)
const reading: Reading = { assistantMessageID: "anchor" as any, seq: 10, revision: 1,
    tokens: { input: 1000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }

test("T-RET pricer: exact pending current bodies and predecessor carriers, no vanished-summary credit", () => {
    const restore = restorationPricer({ facts: facts(), counter, covered: new Set(["raw", "ctx_old", "anchor"]), pending: [
        { revision: 2, targets: [{ messageID: "raw", field: "row" }], carriers: ["ctx_old", "ctx_vanished"] },
        { revision: 3, targets: [{ messageID: "raw", field: "text" }], carriers: ["ctx_old"] },
    ] })
    assert.equal(restore([row("raw", "source"), row("ctx_old", "older")]), 11)
    assert.equal(restore([row("raw", "x"), row("ctx_old", "older")]), 6)
    assert.equal(restore([row("ctx_old", "older")]), 5)
})

test("T-RET pricer: post-anchor is growth only; absent anchor retains conservative extra", () => {
    const pending = [{ revision: 2, targets: [{ messageID: "after", field: "row" as const }], carriers: [] }]
    assert.equal(restorationPricer({ facts: facts(), counter, pending, covered: new Set(["anchor"]) })([row("after", "tail")]), 0)
    assert.equal(restorationPricer({ facts: facts(), counter, pending, covered: null })([row("after", "tail")]), 4)
})

test("T-RET R72: 39950 raw removal composes with 40000->50 restoration, conservatively D+50", () => {
    const restore = restorationPricer({ facts: facts(), counter, covered: new Set(["source"]), pending: [
        { revision: 2, targets: [{ messageID: "source", field: "row" }], carriers: [] },
    ] })
    const delta = composeReadingDelta({ total: 39950, pre: 39950, post: 0 }, [row("source", "x".repeat(40000))], [row("source", "y".repeat(50))], restore)
    assert.equal(delta.pre, 0)
    assert.equal(delta.post, 39950)
    assert.deepEqual(delta.raw, { total: 39950, pre: 39950, post: 0 })
    assert.deepEqual(delta.restoration, { before: 40000, after: 50 })
    assert.equal(1000 - delta.pre + restore([row("source", "y".repeat(50))]), 1050)
    // Mixed remove 40K + grow 10K must retain its signed scope, not blanket positive-NET deferral.
    const mixed = composeReadingDelta({ total: 29950, pre: 39950, post: -10000 }, [row("source", "x".repeat(40000))],
        [row("source", "y".repeat(50)), row("tail", "z".repeat(10000))], restore)
    assert.equal(mixed.pre, 0)
    assert.equal(mixed.raw!.post, -10000)
})

function appliedView(): AppliedCallAccountingView {
    const head = (recordID: string, text: string, createdRevision: number) => ({ recordID, value: { text }, createdRevision })
    return { revision: 4, afterRevision: 1, calls: [{ messageID: "author" as any, seq: 1, callID: "call", full: { text: "a".repeat(100) },
        atReading: head("old", "PH", 1), current: head("new", "PH", 4), transitions: [
            { revision: 2, before: head("old", "PH", 1), after: null, authorKind: "preparation", hasDelta: true, deltaStale: false },
            { revision: 4, before: null, after: head("new", "PH", 4), authorKind: "preparation", hasDelta: false, deltaStale: false },
        ] }] }
}
test("T-077 pricer: restore then unpriced identical rehide charges actual still-present PH, not full desired input", () => {
    const authority = facts(), inputs = appliedView()
    const restore = restorationPricer({ facts: authority, inputs, reading, counter, covered: new Set(["author"]), pending: [] })
    assert.equal(restore([tool({ text: "PH" })]), 0)
    assert.equal(restore([tool({ text: "a".repeat(100) })]), 98)
    // hasDelta alone is not proof; wrong counter cannot update the assumed input.
    authority.commits.set(2, { revision: 2, authorSeq: 3, deltaStale: false, delta: { total: -98, pre: -98, post: 0,
        counter: "other", inputTransitions: [transitionKey("author", "call", "old", null)] } })
    assert.equal(restore([tool({ text: "a".repeat(100) })]), 98)
    authority.commits.set(2, { revision: 2, authorSeq: 3, deltaStale: false, delta: { total: -98, pre: -98, post: 0,
        counter: counter.kind, inputTransitions: [transitionKey("author", "call", "old", null)] } })
    assert.equal(restore([tool({ text: "PH" })]), 0) // unpriced rehide earns no forward relief
    assert.equal(restore([tool({ text: "a".repeat(100) })]), 0) // priced restoration is already in the delta
    assert.equal(restore([]), 0)
})

test("T-077 pricer: reading scope advances head; intentional whole-row/input overlap survives", () => {
    const inputs = appliedView()
    const restore = restorationPricer({ facts: facts(), inputs, reading: { ...reading, revision: 4 }, counter,
        covered: new Set(["author"]), pending: [] })
    assert.equal(restore([tool({ text: "a".repeat(100) })]), 98)
    const overlap = restorationPricer({ facts: facts(), inputs, reading, counter, covered: new Set(["author"]), pending: [
        { revision: 2, targets: [{ messageID: "author", field: "row" }], carriers: [] },
    ] })
    assert.equal(overlap([tool({ text: "a".repeat(100) })]), counter.countBatch(extractToolContent(tool({ text: "a".repeat(100) }).parts[0])) + 98)
})

test("T-ACC decoder: reading-relative scopes, raw report and alternate P remain distinct", () => {
    const authority = facts()
    const delta = { total: 39950, pre: 0, post: 39950, counter: "E", raw: { total: 39950, pre: 39950, post: 0 },
        scopes: [{ assistantMessageID: "anchor", revision: 1, pre: 0, post: 39950 }],
        currencies: [{ total: 79900, pre: -10, post: 79910, counter: "P" }] }
    authority.commits.set(2, { revision: 2, authorSeq: 11, deltaStale: false, delta })
    assert.equal(decodeAccountingDelta(delta, "E")!.raw!.pre, 39950)
    assert.equal(decodeAccountingDelta(delta, "E")!.pre, 0)
    assert.equal(decodeAccountingDelta(delta, "P")!.pre, -10)
    assert.equal(decodeAccountingDelta(delta, "wrong"), null)
    assert.equal(creditAfterReading(authority, reading, "E").pre, 0)
    assert.equal(creditAfterReading(authority, { ...reading, revision: undefined }, "E").pre, 0)
})

test("T-FLOOR counterfactual: surviving source addresses and label survive actual ICM body overlay", () => {
    const a: any = { role: "assistant", id: "author", content: [{ type: "tool-call", id: "call", name: "read", input: {} }] }
    const b: any = { role: "tool", content: [{ type: "tool-result", id: "call", name: "read", result: { type: "text", value: "raw\n<icm-id>msg0001</icm-id>" } }] }
    const template = { emit: true, separator: "\n", open: "<icm-id>", close: "</icm-id>", prefix: "msg", blockPrefix: "b", minDigits: 4 }
    const view = canonicalCountingView({ messages: [a, b] }, undefined, policyAnchor,
        new Map([[a, { row: "author" as any, item: 0 }], [b, { row: "author" as any, item: 0 }]]), { template })
    const frame = { view } as AccountingRequest
    const before = tool({}, "raw"), after = tool({}, "changed")
    const observed = applicationCountingView(frame, [before], [after])
    assert.equal(observed.addresses.get("author#0")!.canonical, b)
    assert.deepEqual(observed.canonicalIndices.get("author"), [0, 1])
    assert.equal((observed.messages[0].parts[0] as any).state.output, "changed\n<icm-id>msg0001</icm-id>")
    const modified = structuredClone(observed.messages)
    ;(modified[0].parts[0] as any).state.output = "NOTICE"
    assert.equal(extractToolContent(modified[0].parts[0]).at(-1), "NOTICE\n<icm-id>msg0001</icm-id>")
})

test("T-ACC carrier partition: a new pre-anchor summary is not misclassified as post-reading growth", () => {
    const before = [row("source", "source"), row("anchor", "reading"), row("tail", "tail")]
    const product = row("ctx_existing", "summary")
    ;(product.info as any).icmAnchorID = "source"
    const partition = applicationPartition(before, reading, [product])
    assert.equal(partition.preAnchorSummaryCarrierIds.has(generateStableId("msg_icm_summary", "source")), true)
    assert.equal(partition.preAnchorSummaryCarrierIds.has("ctx_existing"), true)
    assert.equal(partition.preAnchorSummaryCarrierIds.has(generateStableId("msg_icm_summary", "tail")), false)
})

test("T-RET item restoration includes input, media/framing; failed credits never degrade to byte credit", () => {
    const restore = restorationPricer({ facts: facts(), counter, covered: new Set(["author"]), pending: [
        { revision: 2, targets: [{ messageID: "author", callID: "call", field: "item" }], carriers: [] },
    ] })
    assert.equal(restore([tool({ text: "input" }, "output")]), counter.countBatch(['{"text":"input"}', "output"]) + 65)
    const broken = { ...counter, count: () => { throw new Error("counter unavailable") }, countBatch: () => { throw new Error("counter unavailable") } }
    const input = appliedView()
    const pricer = restorationPricer({ facts: facts(), counter: broken, inputs: input, covered: new Set(["author"]), pending: [] })
    const full = { text: "a".repeat(100) }
    assert.equal(pricer([tool(full)]), Buffer.byteLength(JSON.stringify(full)))
})
