/**
 * Cost fix D3, first build item (director 2026-11-07, review af8ab6ef S1/F2):
 * - F1: the floor reads the active view by call ID through a lazy resolver that validates the
 *   whole state and raw identity once, then materializes only the calls asked about;
 * - F2: within one floor call, each counter prices an exact counted form once.
 * Floor-level differentials (both fixes against neither) are in host-v2-floor.test.ts.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createSessionState } from "../lib/state/state"
import { buildManagementActiveView, resolveManagementActiveOutputs } from "../lib/messages/target-classification"
import { floorLocalPricing, floorPricingStatsForTests, setFloorLocalPricingForTests } from "../lib/host/v2/floor"
import type { OverflowTokenCounter } from "../lib/token-utils"
import type { WithParts } from "../lib/state/types"

const toolPart = (callID: string, output = `output of ${callID}`): any =>
    ({ id: `prt_${callID}`, type: "tool", callID, tool: "read", state: { status: "completed", input: { path: callID }, output } })
const message = (id: string, created: number, parts: any[]): WithParts =>
    ({ info: { id, sessionID: "ses_d3", role: "assistant", time: { created } }, parts }) as any
const fixture = () => {
    const state: any = createSessionState()
    const messages = [message("m1", 1000, [toolPart("call_a")]), message("m2", 2000, [toolPart("call_b"), toolPart("call_c")]),
        message("m3", 3000, [toolPart("call_d")])]
    return { state, messages, calls: ["call_a", "call_b", "call_c", "call_d"] }
}
/** Logs which call streams materialization reads (validation's whole walk is cleared separately). */
const trapRevisions = (state: any) => {
    const reads: string[] = [], target = state.outputAuthority.outputs.revisions
    state.outputAuthority.outputs.revisions = new Proxy(target, { get(object, key, receiver) {
        if (typeof key === "string") reads.push(key)
        return Reflect.get(object, key, receiver)
    } })
    return reads
}

test("D3 F1: the lazy resolver answers every target exactly as the eager table, and nothing else", () => {
    const { state, messages, calls } = fixture()
    const table = buildManagementActiveView(state, messages, calls), lazy = resolveManagementActiveOutputs(state, messages, calls)
    for (const callID of calls) assert.deepEqual(lazy.get(callID), table.get(callID), callID)
    assert.equal(lazy.get("call_absent"), undefined)
    assert.equal(table.get("call_absent"), undefined)
    // A target outside the requested set is not answered, as the table does not hold it.
    const partial = resolveManagementActiveOutputs(state, messages, ["call_a"])
    assert.equal(partial.get("call_b"), undefined)
    assert.equal(buildManagementActiveView(state, messages, ["call_a"]).get("call_b"), undefined)
})

test("D3 F1: only the calls asked about are materialized; the eager table materializes all (calibration)", () => {
    const { state, messages, calls } = fixture()
    const reads = trapRevisions(state)
    buildManagementActiveView(state, messages, calls)
    assert.deepEqual(new Set(calls.filter((call) => reads.includes(call))), new Set(calls), "calibration: the eager table reads every target's stream")
    const lazy = resolveManagementActiveOutputs(state, messages, calls)
    reads.length = 0
    lazy.get("call_c")
    const once = reads.filter((key) => key.startsWith("call_"))
    assert.deepEqual(new Set(once), new Set(["call_c"]), "only the asked target is materialized")
    lazy.get("call_c")
    assert.equal(reads.filter((key) => key.startsWith("call_")).length, once.length, "and only once")
})

test("D3 F1: whole-state and raw-identity refusal precede any answer (malformed unrequested stream; duplicate IDs)", () => {
    const malformed = fixture()
    malformed.state.outputAuthority.outputs.revisions.call_zz = { not: "a stream" }
    assert.throws(() => buildManagementActiveView(malformed.state, malformed.messages, ["call_a"]), "calibration: the eager table refuses it")
    assert.throws(() => resolveManagementActiveOutputs(malformed.state, malformed.messages, ["call_a"]),
        "the resolver refuses before answering call_a, though call_zz is never asked for")
    const duplicate = fixture()
    duplicate.messages.push(message("m4", 4000, [toolPart("call_a")]))
    assert.throws(() => buildManagementActiveView(duplicate.state, duplicate.messages, ["call_b"]))
    assert.throws(() => resolveManagementActiveOutputs(duplicate.state, duplicate.messages, ["call_b"]), /ambiguous raw identity/)
})

test("D3 F1 review B1: a revision that conflicts with an unasked target's raw form refuses the snapshot before any answer", () => {
    const withStream = (representation: any, status: "completed" | "error") => {
        const f = fixture(), part = f.messages[1].parts[0] as any
        if (status === "error") part.state = { status: "error", input: part.state.input, error: "read failed" }
        f.state.outputAuthority.outputs.revisions.call_b = { renderFrom: 0,
            revisions: [{ representation, commit: { kind: "legacy-unanchored" }, source: "extract-distill" }] }
        return f
    }
    const distill = { kind: "extract-distill", text: "distilled b" }
    // Positive twin: on a completed read the revision applies, and lazy equals eager for every target.
    const ok = withStream(distill, "completed")
    const table = buildManagementActiveView(ok.state, ok.messages, ok.calls), lazy = resolveManagementActiveOutputs(ok.state, ok.messages, ok.calls)
    assert.equal(table.get("call_b")?.kind, "journal-body", "calibration: the revision is the selected representation")
    for (const callID of ok.calls) assert.deepEqual(lazy.get(callID), table.get(callID), callID)
    // The same schema-valid stream on a target whose current raw read is an error: the eager table
    // refuses the snapshot; the resolver refuses it too, before call_a (no revision) is answered.
    const bad = withStream(distill, "error")
    const refused = /extract-distill revision on form "ordinary-error"/
    assert.throws(() => buildManagementActiveView(bad.state, bad.messages, bad.calls), refused, "calibration: the eager table refuses it")
    assert.throws(() => resolveManagementActiveOutputs(bad.state, bad.messages, bad.calls), refused)
    // A legacy-opaque revision whose form disagrees with the target's family is refused the same way.
    const opaque = withStream({ kind: "legacy-opaque", form: "edit", text: "old edit" }, "completed")
    const mismatch = /legacy-opaque\{form:"edit"\} revision on target form "ordinary-completed"/
    assert.throws(() => buildManagementActiveView(opaque.state, opaque.messages, opaque.calls), mismatch)
    assert.throws(() => resolveManagementActiveOutputs(opaque.state, opaque.messages, opaque.calls), mismatch)
    // A target outside the requested set is not admitted, as the eager table does not build it.
    assert.equal(resolveManagementActiveOutputs(bad.state, bad.messages, ["call_a"]).get("call_a")?.kind,
        buildManagementActiveView(bad.state, bad.messages, ["call_a"]).get("call_a")?.kind)
})

const countingCounter = (fail?: (texts: readonly string[]) => number | undefined) => {
    const calls = { count: 0, batch: 0 }
    const counter: OverflowTokenCounter = { kind: "fake",
        count: (text) => { calls.count++; return text.length },
        countBatch: (texts) => { calls.batch++; const forced = fail?.(texts); if (forced !== undefined) return forced
            if (texts.includes("THROW")) throw new Error("fake failure"); return texts.join(" ").length } }
    return { counter, calls }
}

test("D3 F2: an exact batch is counted once per floor memo; element boundaries and count/countBatch stay distinct", () => {
    const { counter, calls } = countingCounter(), priced = floorLocalPricing(counter)
    assert.equal(priced.kind, "fake")
    assert.equal(priced.countBatch(["a b", "c"]), 5); assert.equal(priced.countBatch(["a b", "c"]), 5)
    assert.equal(calls.batch, 1, "the repeat is answered by the memo")
    assert.equal(priced.countBatch(["a", "b", "c"]), 5)
    assert.equal(calls.batch, 2, "the same join with other element boundaries is another counted form")
    // Separators inside a text cannot fake a boundary either: same element count, same joined bytes.
    priced.countBatch(["x\u0000", "y"]); priced.countBatch(["x", "\u0000y"])
    assert.equal(calls.batch, 4)
    calls.batch = 2
    assert.equal(priced.count("a b c"), 5); assert.equal(priced.count("a b c"), 5)
    assert.equal(calls.count, 1)
    assert.equal(priced.countBatch(["a b c"]), 5)
    assert.equal(calls.batch, 3, "count and a one-text batch are separate arithmetic")
    // A new memo (the next floor call) shares nothing.
    floorLocalPricing(counter).countBatch(["a b", "c"])
    assert.equal(calls.batch, 4)
})

test("D3 F2: a failed or invalid count is never kept, so it is asked again and never becomes zero", () => {
    let invalid = true
    const { counter, calls } = countingCounter((texts) => texts[0] === "bad" ? (invalid ? Number.NaN : 7) : undefined)
    const priced = floorLocalPricing(counter)
    assert.throws(() => priced.countBatch(["THROW"])); assert.throws(() => priced.countBatch(["THROW"]))
    assert.equal(calls.batch, 2, "a throw is not cached")
    assert.ok(Number.isNaN(priced.countBatch(["bad"])))
    invalid = false
    assert.equal(priced.countBatch(["bad"]), 7, "an invalid count is not cached")
    assert.equal(calls.batch, 4)
})

test("D3 F2: the test-only switch returns the counter itself; stats see misses and hits", () => {
    const { counter } = countingCounter()
    setFloorLocalPricingForTests(false)
    try { assert.equal(floorLocalPricing(counter), counter) } finally { setFloorLocalPricingForTests(true) }
    floorPricingStatsForTests(true)
    const priced = floorLocalPricing(counter)
    priced.countBatch(["x"]); priced.countBatch(["x"]); priced.countBatch(["y"])
    assert.deepEqual(floorPricingStatsForTests(true), { hits: 1, misses: 2, distinct: 2, countForms: 0, countHits: 0 })
})

test("gap Phase 2 M1: the count-form tally is independent of ':' in a counter kind", () => {
    for (const kind of ["fake", "profile:v5", "a:b:c"]) {
        const { counter } = countingCounter()
        floorPricingStatsForTests(true)
        const priced = floorLocalPricing({ ...counter, kind })
        // Batches whose first text starts with "c" must not be tallied as single-text counts.
        priced.countBatch(["c1", "x"]); priced.countBatch(["cat"]); priced.count("dog"); priced.count("dog"); priced.count("cow")
        assert.deepEqual(floorPricingStatsForTests(true), { hits: 1, misses: 4, distinct: 4, countForms: 2, countHits: 1 }, kind)
    }
})
