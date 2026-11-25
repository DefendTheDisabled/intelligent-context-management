import assert from "node:assert/strict"
import { test } from "node:test"
import { ICM_RECORD_META_VERSION } from "../lib/host/v2/records/meta"
import { restorationPricer, composeReadingDelta, priceAppliedInputs, transitionKey, inputKey } from "../lib/host/v2/restoration-pricing"
import { creditAfterReading, decodeAccountingDelta, type AccountingFacts } from "../lib/host/v2/accounting-facts"
import { canonicalCountingView, policyAnchor } from "../lib/host/v2/canonical-counting"
import { applicationCountingView, applicationPartition } from "../lib/host/v2/application-accounting"
import { generateStableId } from "../lib/messages/utils"
import type { WithParts } from "../lib/state/types"
import type { AccountingRequest } from "../lib/host/v2/accounting-contract"
import type { AppliedCallAccountingView } from "../lib/host/v2/applied-call-restorations"
import type { Reading } from "../lib/host/v2/owner-contract"
import { extractToolContent } from "../lib/token-utils"
import { admitIcmV2Reading } from "../lib/host/v2/loaded-state"
import { pendingRestorations } from "../lib/host/v2/restoration-facts"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts as coreFacts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { readAppliedCallAccounting } from "../lib/host/v2/applied-call-restorations"
import { refreshAccountingFacts } from "../lib/host/v2/accounting-facts"
import { createIcmV2State } from "../lib/host/v2/state"
import { commitIcmV2State } from "../lib/host/v2/state-commit"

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
    const restore = (messages: WithParts[]) => restorationPricer({ facts: authority,
        inputs: priceAppliedInputs(authority, inputs, reading, counter), reading, counter, covered: new Set(["author"]), pending: [] })(messages)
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
    const restore = restorationPricer({ facts: facts(), inputs: priceAppliedInputs(facts(), inputs, { ...reading, revision: 4 }, counter), reading: { ...reading, revision: 4 }, counter,
        covered: new Set(["author"]), pending: [] })
    assert.equal(restore([tool({ text: "a".repeat(100) })]), 98)
    const overlap = restorationPricer({ facts: facts(), inputs: priceAppliedInputs(facts(), inputs, reading, counter), reading, counter, covered: new Set(["author"]), pending: [
        { revision: 2, targets: [{ messageID: "author", field: "row" }], carriers: [] },
    ] })
    assert.equal(overlap([tool({ text: "a".repeat(100) })]), counter.countBatch(extractToolContent(tool({ text: "a".repeat(100) }).parts[0])) + 98)
})

/** CP-ctx-090 C8: a compress call's pair, its input `{}`-like head and its result's note head, as two field items. */
/** CP-ctx-090 C8: a compress call's pair, its input `{}`-like head and its result's note head, as two field items.
 * The result is released at revision 2 and, when `reborn`, hidden again at 4 (the input always is). */
function pairView(note: string, raw: string, reborn = true): AppliedCallAccountingView {
    const input = appliedView().calls[0]
    const head = (recordID: string, createdRevision: number) => ({ recordID, value: note, createdRevision })
    return { revision: 4, afterRevision: 1, calls: [input, { messageID: "author" as any, seq: 1, callID: "call", field: "tool.output",
        full: raw, atReading: head("oldOut", 1), current: reborn ? head("newOut", 4) : null, transitions: [
            { revision: 2, before: head("oldOut", 1), after: null, authorKind: "preparation", hasDelta: true, deltaStale: false },
            ...(reborn ? [{ revision: 4, before: null, after: head("newOut", 4), authorKind: "preparation" as const, hasDelta: false, deltaStale: false }] : []),
        ] }] }
}
test("CP-ctx-090 T-10 pricer: a pair's restoration is clamped after summing both fields, never per field", () => {
    const charge = (note: string, raw: string, input: object, reborn: boolean) => {
        const authority = facts(), inputs = pairView(note, raw, reborn)
        return restorationPricer({ facts: authority, inputs: priceAppliedInputs(authority, inputs, reading, counter), reading, counter,
            covered: new Set(["author"]), pending: [] })([tool(input, reborn ? note : raw)])
    }
    const full = { text: "a".repeat(100) }
    // Input restored (+98) beside a result restored to a raw value shorter than its note (20 - 150 = -130): the pair nets -32.
    assert.equal(charge("n".repeat(150), "r".repeat(20), full, false), 0, "offsetting signs: clamped after the sum (per field would be 98)")
    assert.equal(charge("n".repeat(50), "r".repeat(20), full, false), 68, "98 - 30")
    assert.equal(charge("n".repeat(50), "r".repeat(200), { text: "PH" }, false), 150, "the result alone restored")
    assert.equal(charge("n".repeat(50), "r".repeat(200), { text: "PH" }, true), 0, "restored and hidden again: its two transitions cancel")
})
test("CP-ctx-090 T-10 keys: input key bytes are those earlier packets stored; result keys are disjoint", () => {
    assert.equal(transitionKey("m", "c", "a", null), JSON.stringify(["m", "c", "a", null]))
    assert.equal(transitionKey("m", "c", "a", null, "tool.input"), JSON.stringify(["m", "c", "a", null]))
    assert.equal(transitionKey("m", "c", "a", null, "tool.output"), JSON.stringify(["m", "c", "a", null, "tool.output"]))
    assert.equal(inputKey("m", "c"), "m\0c")
    assert.notEqual(inputKey("m", "c", "tool.output"), inputKey("m", "c"))
    assert.notEqual(transitionKey("m", "c", "a", null, "tool.output"), transitionKey("m", "c", "a", null))
})

test("R76 one origin admission governs removal, retirement ending and AP pricing, not three clock heuristics", () => {
    const origin = { fork: { parent: "ses_parent" as any, through: 10 } }
    const low = { ...reading, revision: 1, attempt: 3 }, high = { ...reading, revision: 100, attempt: 3 }
    const admitted = admitIcmV2Reading(origin, high)!
    assert.equal(admitted.revision, undefined); assert.equal(admitted.attempt, undefined)
    const authority = facts()
    authority.commits.set(3, { revision: 3, authorSeq: 11, deltaStale: false,
        delta: { total: 20, pre: 20, post: 0, counter: counter.kind } })
    assert.equal(creditAfterReading(authority, low, counter.kind).pre, 20)
    assert.equal(creditAfterReading(authority, admitIcmV2Reading(origin, low), counter.kind).pre, 0)
    authority.restorations = [{ revision: 3, targets: [{ messageID: "author", field: "tool.output", callID: "call" }], carriers: [] }]
    assert.equal(pendingRestorations(authority, high).length, 0)
    assert.equal(pendingRestorations(authority, admitted).length, 1)
    const old = appliedView().calls[0]
    const inputs: AppliedCallAccountingView = { revision: 3, afterRevision: 1, calls: [{ ...old,
        current: null, transitions: [old.transitions[0]] }] }
    const restore = (r: Reading) => restorationPricer({ facts: authority, pending: [], counter, covered: new Set(["author"]),
        inputs: priceAppliedInputs(authority, inputs, r, counter), reading: r })([tool(old.full as object)])
    assert.equal(restore(high), 0)
    assert.equal(restore(admitted), 98)
    const own = { ...low, seq: 11 }
    assert.equal(admitIcmV2Reading(origin, own), own)
    assert.equal(creditAfterReading(authority, admitIcmV2Reading(origin, own), counter.kind).pre, 20)
    assert.equal(admitIcmV2Reading({ fork: { parent: "ses_child" as any, through: 11 } }, own)!.revision, undefined)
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
    const authority = facts()
    const pricer = restorationPricer({ facts: authority, counter: broken,
        inputs: priceAppliedInputs(authority, input, undefined, broken), covered: new Set(["author"]), pending: [] })
    const full = { text: "a".repeat(100) }
    assert.equal(pricer([tool(full)]), Buffer.byteLength(JSON.stringify(full)))
})

for (const correction of ["none", "same", "wrong-counter", "stale", "wrong-transition"] as const)
test(`F2 actual normalized AP growth accepts only authoritative matching correction (${correction}, warm and cold)`, async () => {
    const author = "msg_ap_author" as Reading["assistantMessageID"], anchor = "msg_ap_anchor" as typeof author
    const full = { text: "x".repeat(1002) }, ph = { text: "PH" }, callID = "call_AP"
    const core = createFake([
        { seq: 1, message: decodeRow({ id: author, type: "assistant", agent: "build", model: coreFacts().model,
            time: { created: 100, completed: 101 }, content: [{ type: "tool", id: callID, name: "extract-distill",
                time: { created: 100, completed: 101 }, state: { status: "completed", input: full, content: [{ type: "text", text: "queued" }] } }] }) },
        { seq: 2, message: decodeRow({ id: "msg_ap_goal", type: "user", text: "goal", time: { created: 200 }, metadata: { source: "goal", goalID: "g" } }) },
        { seq: 4, message: decodeRow({ id: anchor, type: "assistant", agent: "build", model: coreFacts().model,
            time: { created: 400, completed: 401 }, content: [{ type: "text", text: "answer" }] }) },
    ], { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true }); await core.drive.enroll(coreFacts())
    const initial = await core.domain.view(SESSION, { presented: false })
    const head = await core.domain.commit(SESSION, { base: initial.revision, author: { kind: "preparation" }, records: [{
        id: "ap_head", kind: "replace", field: "tool.input", target: { messageID: author, callID }, value: ph,
        meta: { v: ICM_RECORD_META_VERSION, kind: "applied-call" },
    }] })
    assert.ok(head.ok); if (!head.ok) return
    await core.drive.prepared({ sessionID: SESSION, assistantMessageID: anchor, attempt: 0, revision: head.revision,
        boundary: coreFacts().model, request: { messages: [], system: [], tools: [] } as any })
    core.drive.reading({ assistantMessageID: anchor, tokens: { input: 10000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } })
    const bound = (await core.domain.readings(SESSION, {})).find((r) => r.assistantMessageID === anchor)!
    const growth = counter.count(JSON.stringify(full)) - counter.count(JSON.stringify(ph))
    assert.equal(growth, 1000)
    const key = transitionKey(author, callID, "ap_head", null), delta = {
        total: -growth, pre: -growth, post: 0, counter: counter.kind, inputTransitions: [key],
    }
    // Direct C0 normalization exercises its stale transaction metadata. This is
    // an AP-proof fixture, not a claim that the ordinary compiler omits known keepers.
    const grown = await core.domain.commit(SESSION, { base: head.revision, author: { kind: "preparation" }, retire: ["ap_head"],
        records: [{ id: "normalized_omit", kind: "omit", intervals: [{ lo: 2, hi: 2 }], keep: [] }], delta })
    assert.ok(grown.ok && grown.normalized?.length); if (!grown.ok) return
    if (correction !== "none") {
        const value = { ...delta, counter: correction === "wrong-counter" ? "other" : counter.kind,
            inputTransitions: correction === "wrong-transition" ? [transitionKey(author, callID, "another", null)] : [key] }
        const packet = { base: grown.revision, author: { kind: "preparation" as const },
            delta: { correctsRevision: grown.revision, value } }
        const corrected = correction === "stale" ? await core.domain.commit(SESSION, { ...packet,
            records: [{ id: "stale_correction", kind: "omit", intervals: [{ lo: 2, hi: 2 }], keep: [] }] }) :
            await commitIcmV2State(core.domain, SESSION, { ...packet, state: createIcmV2State() })
        assert.ok(corrected.ok)
        if (correction === "stale") assert.ok(corrected.ok && corrected.normalized?.length)
    }
    for (const cold of [false, true]) {
        const view = await core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
        const slot = { accounting: null as AccountingFacts | null, policy: null }
        refreshAccountingFacts(slot, view)
        const authority = slot.accounting!
        const inputs = await readAppliedCallAccounting(core.domain, { sessionID: SESSION, revision: view.revision }, { afterRevision: bound.revision!, view })
        const transition: AppliedCallAccountingView["calls"][number]["transitions"][number] = inputs.calls.find((call) => call.callID === callID)!.transitions.find((item) => item.revision === grown.revision)!
        assert.equal(transition.deltaStale, true, "the original transaction remains stale even after a correction")
        const prices = priceAppliedInputs(authority, inputs, bound, counter)
        const restore = restorationPricer({ facts: authority, pending: [], inputs: prices, counter, reading: bound, covered: new Set([author]) })
        const shown = tool(full); shown.info.id = author; (shown.parts[0] as any).callID = callID
        const debt = restore([shown]), credit = creditAfterReading(authority, bound, counter.kind).pre
        assert.equal(debt, correction === "same" ? 0 : 1000, `${correction} ${cold ? "cold" : "warm"}`)
        if (correction === "same") assert.equal(10000 - credit + debt, 11000, "the corrected growth is charged exactly once")
        if (correction === "none" || correction === "wrong-counter" || correction === "stale") assert.equal(credit, 0)
        if (correction === "stale") assert.equal(creditAfterReading(authority, bound).pre, 0, "stale corrections cannot grant untyped credit either")
    }
})

test("CP-ctx-058 5.4 (rpdeg review R1): a failed non-strict count records its term on the caller's transaction", () => {
    const authority = facts(), inputs = appliedView()
    const fresh = () => ({ currency: { identity: "qualified", profile: { profileId: "qualified" } }, degradation: null }) as any
    let failSingle = false, failBatch = false
    const failing = { kind: "chars",
        count: (text: string) => { if (failSingle) throw new Error("injected single count failure"); return text.length },
        countBatch: (texts: string[]) => { if (failBatch) throw new Error("injected batch count failure"); return texts.filter(Boolean).join(" ").length } }
    // The restored applied-call input (CP-077 head timeline): its current body is counted singly.
    const restoreInput = restorationPricer({ facts: authority, inputs: priceAppliedInputs(authority, inputs, reading, counter), reading,
        counter: failing, covered: new Set(["author"]), pending: [] })
    const healthy = fresh()
    assert.equal(restoreInput([tool({ text: "a".repeat(100) })], healthy), 98)
    assert.equal(healthy.degradation, null, "a successful count records nothing")
    failSingle = true
    const degraded = fresh()
    // ASCII: the byte fallback equals this test counter's character count, so the amount is unchanged; the record is the point.
    assert.equal(restoreInput([tool({ text: "a".repeat(100) })], degraded), Buffer.byteLength(JSON.stringify({ text: "a".repeat(100) })) - 13)
    assert.deepEqual(degraded.degradation?.terms, ["restored-input"])
    assert.equal(degraded.degradation?.profileId, "qualified")
    assert.equal(restoreInput([tool({ text: "a".repeat(100) })]), 98, "with no transaction the fallback still prices, recording nothing")
    failSingle = false
    // A retirement restoration's body is counted in a batch.
    const restoreRow = restorationPricer({ facts: facts(), counter: failing, covered: new Set(["raw"]), pending: [
        { revision: 2, targets: [{ messageID: "raw", field: "row" }], carriers: [] }] })
    failBatch = true
    const rowDegraded = fresh()
    assert.equal(restoreRow([row("raw", "source")], rowDegraded), 6)
    assert.deepEqual(rowDegraded.degradation?.terms, ["retirement-restoration"])
    // A strict quote never substitutes bytes.
    assert.throws(() => restorationPricer({ facts: facts(), counter: failing, strict: true, covered: new Set(["raw"]), pending: [
        { revision: 2, targets: [{ messageID: "raw", field: "row" }], carriers: [] }] })([row("raw", "source")], fresh()), /restoration price unavailable/)
})

// CP-ctx-090 code review r2 (review-r2-code.md M04–M06).
test("CP-090 r2 M05, r4: a result's charge reads stored values, so Core's label and text no transition wrote are not growth", () => {
    const label = " <icm-id>msg0042</icm-id>"
    const presented = (text: string, suffix?: string) => {
        const message = tool({ text: "PH" }, text)
        if (suffix !== undefined) (message.parts[0] as any).state.metadata = { icmFloorSuffix: suffix }
        return message
    }
    for (const reborn of [false, true]) {
        const authority = facts()
        const restore = restorationPricer({ facts: authority, inputs: priceAppliedInputs(authority, pairView("n".repeat(50), "r".repeat(200), reborn), reading, counter),
            reading, counter, covered: new Set(["author"]), pending: [] })
        const shown = reborn ? "n".repeat(50) : "r".repeat(200), expected = reborn ? 0 : 150
        for (const message of [presented(shown), presented(shown + label, label), presented(shown + label), presented(shown + "\n" + "x".repeat(40))])
            assert.equal(restore([message]), expected, `${reborn ? "hidden again" : "restored"}: ${JSON.stringify((message.parts[0] as any).state.output.slice(-30))}`)
    }
})

test("CP-090 r2 M06: with no bound reading the cut is chosen for the whole call, not per field", () => {
    const authority = facts()
    // Cuts: before revision 2 (input PH; the result's release and re-hide to come, 20 - 50 + 50 - 20 = 0), after 2 (input
    // full; the re-hide to come, +30) or after 4 (input PH; nothing to come). Per field the input would charge 98 at a PH cut
    // and the result 30 at revision 2: 128 for a state the call never presented. One cut for both gives at most 98.
    const inputs = pairView("n".repeat(50), "r".repeat(20), true)
    const restore = restorationPricer({ facts: authority, inputs: priceAppliedInputs(authority, inputs, undefined, counter), counter,
        covered: new Set(["author"]), pending: [] })
    assert.equal(restore([tool({ text: "PH" }, "n".repeat(50))]), 0)
    assert.equal(restore([tool({ text: "a".repeat(100) }, "n".repeat(50))]), 98, "one cut for both fields, not 98 + 30")
})

test("CP-090 r2 M06: a revision where both fields changed advances only on proof for both", () => {
    const priced = (keys: string[]) => {
        const authority = facts()
        authority.commits.set(2, { revision: 2, authorSeq: 3, deltaStale: false, delta: { total: 0, pre: 0, post: 0, counter: counter.kind, inputTransitions: keys } })
        return restorationPricer({ facts: authority, inputs: priceAppliedInputs(authority, pairView("n".repeat(50), "r".repeat(200), false), reading, counter), reading, counter,
            covered: new Set(["author"]), pending: [] })([tool({ text: "a".repeat(100) }, "r".repeat(200))])
    }
    const input = transitionKey("author", "call", "old", null), output = transitionKey("author", "call", "oldOut", null, "tool.output")
    assert.equal(priced([input, output]), 0, "both proved: the restored pair is already in the delta")
    assert.equal(priced([input]), 98 + 150, "half the proof advances neither field")
    assert.equal(priced([]), 98 + 150)
})

test("CP-090 r2 M04: an ordinary takeover of a note is not charged again when accounting is rebuilt", async () => {
    const author = "msg_cp_author" as Reading["assistantMessageID"], anchor = "msg_cp_anchor" as typeof author, callID = "call_CP"
    const args = { topic: "t", content: { startId: "msg0001", endId: "msg0001", summary: "s".repeat(300) } }
    const note = "n".repeat(40), successor = "p".repeat(64)
    for (const proof of [true, false]) {
        const core = createFake([
            { seq: 1, message: decodeRow({ id: author, type: "assistant", agent: "build", model: coreFacts().model,
                time: { created: 100, completed: 101 }, content: [{ type: "tool", id: callID, name: "compress",
                    time: { created: 100, completed: 101 }, state: { status: "completed", input: args, content: [{ type: "text", text: "queued" }] } }] }) },
            { seq: 2, message: decodeRow({ id: "msg_cp_goal", type: "user", text: "goal", time: { created: 200 }, metadata: { source: "goal", goalID: "g" } }) },
            { seq: 4, message: decodeRow({ id: anchor, type: "assistant", agent: "build", model: coreFacts().model,
                time: { created: 400, completed: 401 }, content: [{ type: "text", text: "answer" }] }) },
        ], { sessionID: SESSION })
        await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true }); await core.drive.enroll(coreFacts())
        const initial = await core.domain.view(SESSION, { presented: false })
        const meta = { v: ICM_RECORD_META_VERSION, kind: "applied-call" as const }
        const pair = await core.domain.commit(SESSION, { base: initial.revision, author: { kind: "preparation" }, records: [
            { id: "ap_in", kind: "replace", field: "tool.input", target: { messageID: author, callID }, value: {}, meta },
            { id: "ap_out", kind: "replace", field: "tool.output", target: { messageID: author, callID }, value: note, meta },
        ] })
        assert.ok(pair.ok); if (!pair.ok) return
        await core.drive.prepared({ sessionID: SESSION, assistantMessageID: anchor, attempt: 0, revision: pair.revision,
            boundary: coreFacts().model, request: { messages: [], system: [], tools: [] } as any })
        core.drive.reading({ assistantMessageID: anchor, tokens: { input: 10000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } })
        const bound = (await core.domain.readings(SESSION, {})).find((r) => r.assistantMessageID === anchor)!
        const keys = [transitionKey(author, callID, "ap_in", null), transitionKey(author, callID, "ap_out", null, "tool.output")]
        const takeover = await core.domain.commit(SESSION, { base: pair.revision, author: { kind: "preparation" }, retire: ["ap_in", "ap_out"],
            records: [{ id: "prune", kind: "replace", field: "tool.output", target: { messageID: author, callID }, value: successor,
                meta: { v: ICM_RECORD_META_VERSION, kind: "tool", source: "prune", form: "prune" } }],
            ...(proof ? { delta: { total: 0, pre: 0, post: 0, counter: counter.kind, inputTransitions: keys } } : {}) })
        assert.ok(takeover.ok, JSON.stringify(takeover)); if (!takeover.ok) return
        const view = await core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
        const slot = { accounting: null as AccountingFacts | null, policy: null }
        refreshAccountingFacts(slot, view)
        const inputs = await readAppliedCallAccounting(core.domain, { sessionID: SESSION, revision: view.revision }, { afterRevision: bound.revision!, view })
        assert.equal(inputs.calls.find((call) => call.field === "tool.output")!.full, successor, "the field's no-head value is the ordinary successor")
        const restore = restorationPricer({ facts: slot.accounting!, pending: [], inputs: priceAppliedInputs(slot.accounting!, inputs, bound, counter),
            counter, reading: bound, covered: new Set([author]) })
        const shown = tool(args, successor); shown.info.id = author; (shown.parts[0] as any).callID = callID
        assert.equal(restore([shown]), proof ? 0 : JSON.stringify(args).length - 2 + successor.length - note.length,
            proof ? "a priced takeover is in its delta" : "an unpriced one is charged from the pair it removed")
    }
})

// CP-ctx-090 re-reviews r3 and r4 (review-r3-fixes.md R3-M2; review-r4-fixes.md R4-M1 to R4-S1).
test("CP-090 r3 M2, r4 M1-M3: the result's charge is its applied-call transitions alone; later ordinary edits are their own deltas'", async () => {
    const author = "msg_cp_author" as Reading["assistantMessageID"], anchor = "msg_cp_anchor" as typeof author, callID = "call_CP"
    const args = { topic: "t", content: { startId: "msg0001", endId: "msg0001", summary: "s".repeat(300) } }
    const note = "n".repeat(40), first = "p".repeat(64), second = "q".repeat(160), label = " <icm-id>msg0042</icm-id>"
    for (const proof of ["priced", "unpriced", "other currency"] as const) {
        const core = createFake([
            { seq: 1, message: decodeRow({ id: author, type: "assistant", agent: "build", model: coreFacts().model,
                time: { created: 100, completed: 101 }, content: [{ type: "tool", id: callID, name: "compress",
                    time: { created: 100, completed: 101 }, state: { status: "completed", input: args, content: [{ type: "text", text: "queued" }] } }] }) },
            { seq: 2, message: decodeRow({ id: "msg_cp_goal", type: "user", text: "goal", time: { created: 200 }, metadata: { source: "goal", goalID: "g" } }) },
            { seq: 4, message: decodeRow({ id: anchor, type: "assistant", agent: "build", model: coreFacts().model,
                time: { created: 400, completed: 401 }, content: [{ type: "text", text: "answer" }] }) },
        ], { sessionID: SESSION })
        await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true }); await core.drive.enroll(coreFacts())
        const initial = await core.domain.view(SESSION, { presented: false })
        const meta = { v: ICM_RECORD_META_VERSION, kind: "applied-call" as const }
        const pair = await core.domain.commit(SESSION, { base: initial.revision, author: { kind: "preparation" }, records: [
            { id: "ap_in", kind: "replace", field: "tool.input", target: { messageID: author, callID }, value: {}, meta },
            { id: "ap_out", kind: "replace", field: "tool.output", target: { messageID: author, callID }, value: note, meta },
        ] })
        assert.ok(pair.ok); if (!pair.ok) return
        await core.drive.prepared({ sessionID: SESSION, assistantMessageID: anchor, attempt: 0, revision: pair.revision,
            boundary: coreFacts().model, request: { messages: [], system: [], tools: [] } as any })
        core.drive.reading({ assistantMessageID: anchor, tokens: { input: 10000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } })
        const bound = (await core.domain.readings(SESSION, {})).find((r) => r.assistantMessageID === anchor)!
        const keys = [transitionKey(author, callID, "ap_in", null), transitionKey(author, callID, "ap_out", null, "tool.output")]
        const ordinary = { v: ICM_RECORD_META_VERSION, kind: "tool", source: "prune", form: "prune" }
        const takeover = await core.domain.commit(SESSION, { base: pair.revision, author: { kind: "preparation" }, retire: ["ap_in", "ap_out"],
            records: [{ id: "edit_a", kind: "replace", field: "tool.output", target: { messageID: author, callID }, value: first, meta: ordinary }],
            ...(proof === "unpriced" ? {} : { delta: { total: 0, pre: 0, post: 0,
                counter: proof === "priced" ? counter.kind : "another-counter", inputTransitions: keys } }) })
        assert.ok(takeover.ok, JSON.stringify(takeover)); if (!takeover.ok) return
        const pull = async () => {
            const view = await core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
            const slot = { accounting: null as AccountingFacts | null, policy: null }
            refreshAccountingFacts(slot, view)
            const inputs = await readAppliedCallAccounting(core.domain, { sessionID: SESSION, revision: view.revision }, { afterRevision: bound.revision!, view })
            return { slot, inputs, prices: priceAppliedInputs(slot.accounting!, inputs, bound, counter) }
        }
        const shown = (output: string, suffix?: string) => {
            const message = tool(args, output + (suffix ?? "")); message.info.id = author; (message.parts[0] as any).callID = callID
            if (suffix) (message.parts[0] as any).state.metadata = { icmFloorSuffix: suffix }
            return message
        }
        const charge = (state: Awaited<ReturnType<typeof pull>>, message: ReturnType<typeof shown>, unbound = false) =>
            restorationPricer({ facts: state.slot.accounting!, pending: [], counter, reading: unbound ? undefined : bound, covered: new Set([author]),
                inputs: unbound ? priceAppliedInputs(state.slot.accounting!, state.inputs, undefined, counter) : state.prices })([message])
        const owed = proof === "priced" ? 0 : JSON.stringify(args).length - 2 + first.length - note.length
        const warm = await pull()
        // R4-M1: the writer of a second edit A -> B values its before and after views with the same items (no applied-call
        // record changes), so the edit's own growth stays in its raw delta, labelled or not.
        for (const suffix of [undefined, label]) {
            assert.equal(charge(warm, shown(first, suffix)), owed, `before the second edit${suffix ? ", labelled" : ""}`)
            assert.equal(charge(warm, shown(second, suffix)), owed, `after it${suffix ? ", labelled" : ""}: the same term`)
        }
        // The ordinary graph edits the same result again: A -> B, superseding A. No applied-call record changes.
        const again = await core.domain.commit(SESSION, { base: takeover.revision, author: { kind: "preparation" },
            supersede: [{ by: "edit_b", ids: ["edit_a"] }],
            records: [{ id: "edit_b", kind: "replace", field: "tool.output", target: { messageID: author, callID }, value: second, meta: ordinary }] } as any)
        assert.ok(again.ok, JSON.stringify(again)); if (!again.ok) return
        const fresh = await pull()
        const out = fresh.inputs.calls.find((call) => call.field === "tool.output")!
        assert.equal(out.full, second, "now, the field's no-head value is B")
        assert.equal(out.transitions[0].afterBare, first, "at the takeover it was A")
        assert.deepEqual(fresh.prices, warm.prices, "a fresh pull prices exactly as the warm one (R4-M1, R4-M2)")
        assert.equal(charge(fresh, shown(second, label)), owed, proof === "priced" ? "the takeover was priced; B's growth is not the term's"
            : `${proof}: the pair the takeover removed, to A, not to B`)
        // R4-M3: with no bound reading the term still counts only applied-call transitions, never an ordinary state.
        assert.equal(charge(fresh, shown(second), true), JSON.stringify(args).length - 2 + first.length - note.length, "the earliest cut")
        // R4-M2: retiring B (A presented again) changes nothing the term reads.
        const undo = await core.domain.commit(SESSION, { base: again.revision, author: { kind: "preparation" }, records: [], retire: ["edit_b"] } as any)
        assert.ok(undo.ok, JSON.stringify(undo)); if (!undo.ok) return
        assert.deepEqual((await pull()).prices, warm.prices, "after B is retired")
    }
})

test("CP-090 r4 S1: overlapping ordinary siblings resolve to the later one, as Core presents them, without throwing", async () => {
    // Core can hold two live ordinary replacements of one field after a revert or fork (review-r4-fixes.md R4-S1) and applies
    // records in order, so the later one is presented (`present.ts`: each replace overwrites the call's field). This view adds
    // such a later sibling to a real C0 history, since only a revert of an intervening retirement produces one.
    const author = "msg_cp_author" as Reading["assistantMessageID"], anchor = "msg_cp_anchor" as typeof author, callID = "call_CP"
    const args = { topic: "t", content: { startId: "msg0001", endId: "msg0001", summary: "s".repeat(300) } }
    const core = createFake([
        { seq: 1, message: decodeRow({ id: author, type: "assistant", agent: "build", model: coreFacts().model,
            time: { created: 100, completed: 101 }, content: [{ type: "tool", id: callID, name: "compress",
                time: { created: 100, completed: 101 }, state: { status: "completed", input: args, content: [{ type: "text", text: "queued" }] } }] }) },
        { seq: 2, message: decodeRow({ id: "msg_cp_goal", type: "user", text: "goal", time: { created: 200 }, metadata: { source: "goal", goalID: "g" } }) },
        { seq: 4, message: decodeRow({ id: anchor, type: "assistant", agent: "build", model: coreFacts().model,
            time: { created: 400, completed: 401 }, content: [{ type: "text", text: "answer" }] }) },
    ], { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true }); await core.drive.enroll(coreFacts())
    const target = { messageID: author, callID }
    const meta = { v: ICM_RECORD_META_VERSION, kind: "applied-call" as const }
    const pair = await core.domain.commit(SESSION, { base: (await core.domain.view(SESSION, { presented: false })).revision, author: { kind: "preparation" },
        records: [{ id: "ap_in", kind: "replace", field: "tool.input", target, value: {}, meta },
            { id: "ap_out", kind: "replace", field: "tool.output", target, value: "n".repeat(40), meta }] })
    assert.ok(pair.ok); if (!pair.ok) return
    await core.drive.prepared({ sessionID: SESSION, assistantMessageID: anchor, attempt: 0, revision: pair.revision,
        boundary: coreFacts().model, request: { messages: [], system: [], tools: [] } as any })
    core.drive.reading({ assistantMessageID: anchor, tokens: { input: 10000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } })
    const bound = (await core.domain.readings(SESSION, {})).find((r) => r.assistantMessageID === anchor)!
    const takeover = await core.domain.commit(SESSION, { base: pair.revision, author: { kind: "preparation" }, retire: ["ap_in", "ap_out"],
        records: [{ id: "edit_a", kind: "replace", field: "tool.output", target, value: "A".repeat(64),
            meta: { v: ICM_RECORD_META_VERSION, kind: "tool", source: "prune", form: "prune" } }] })
    assert.ok(takeover.ok, JSON.stringify(takeover)); if (!takeover.ok) return
    const real = await core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" })
    const a = real.records.find((entry) => entry.id === "edit_a")!
    const w = { ...a, id: "w", createdSeq: a.createdSeq, meta: { v: ICM_RECORD_META_VERSION, kind: "withholding" },
        record: { ...(a.record as any), id: "w", value: "W".repeat(20), recoverable: true } }
    for (const order of [[a, w], [w, a]]) {
        const view = { ...real, records: [...real.records.filter((entry) => entry.id !== "edit_a"), ...order] }
        const inputs = await readAppliedCallAccounting(core.domain, { sessionID: SESSION, revision: real.revision }, { afterRevision: bound.revision!, view })
        const out = inputs.calls.find((call) => call.field === "tool.output")!
        const later = order[1].record as any
        assert.equal(out.full, later.value, "the later sibling, no competing-heads throw")
        assert.equal(out.transitions[0].afterBare, later.value)
    }
})
