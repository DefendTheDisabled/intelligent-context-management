import assert from "node:assert/strict"
import { test } from "node:test"
import type { Message } from "@opencode/ai/effect"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { ICM_RECORD_META_VERSION } from "../lib/host/v2/records/meta"
import { readAppliedCallAccounting } from "../lib/host/v2/applied-call-restorations"
import { priceAppliedInputs, restorationPricer } from "../lib/host/v2/restoration-pricing"
import { creditAfterReading } from "../lib/host/v2/accounting-facts"
import { mapRow } from "../lib/host/v2/evidence"
import type { Reading } from "../lib/host/v2/owner-contract"
import type { OverflowTokenCounter } from "../lib/token-utils"
import { setup, canonical, id, request, native, usage } from "./instruments/icm3-accounting-fixture"
import { pinnedV1, V1_PIN } from "./instruments/icm3-pinned-v1"

type Fixture = Awaited<ReturnType<typeof setup>>
const oracle = () => pinnedV1([
    "tests/cp077-fixture.ts", "tests/cp054-production-fixture.ts", "lib/hooks.ts",
    "lib/state/persistence.ts", "lib/token-utils.ts", "lib/messages/active-representation.ts",
    "lib/messages/journal-reconciliation.ts",
])
const actualBytes = (p: any): number => p.projected - p.components.messageIdTags - p.components.futureIcmInjection

/** Bind the one-tool canonical fixture to C0's actual presented value. This is
 * not a second renderer: only this fixture's single text-only local tool is admitted. */
async function loadTool(f: Fixture) {
    const rows = await f.fake.domain.bodies(SESSION, [id("body")], { presented: true, boundary: f.f.model })
    assert.equal(rows.length, 1)
    const row = rows[0]
    assert.equal(row.type, "assistant")
    if (row.type !== "assistant") throw new Error("single-tool fixture")
    assert.equal(row.content.length, 1)
    const part = row.content[0]
    assert.equal(part.type, "tool")
    if (part.type !== "tool" || part.state.status !== "completed") throw new Error("completed fixture tool")
    assert.equal(part.id, "call_body")
    assert.equal(part.state.content.length, 1)
    const text = part.state.content[0]
    assert.equal(text.type, "text")
    if (text.type !== "text") throw new Error("text-only fixture output")
    ;(f.a.content[0] as any).input = structuredClone(part.state.input)
    ;(f.b.content[0] as any).result.value = text.text
    return part
}

async function bindReading(f: Fixture, revision: number, messages: Message[], name = "reading", count = 10_000): Promise<Reading> {
    await f.fake.drive.prepared({ sessionID: SESSION, assistantMessageID: id(name), attempt: 0,
        revision, boundary: f.f.model, request: request(messages) })
    f.fake.drive.reading({ assistantMessageID: id(name), tokens: usage(count - 1) })
    const reading = (await f.fake.domain.readings(SESSION, {})).find((r) => r.assistantMessageID === id(name))!
    assert.equal(reading.revision, revision, "binding comes from C0 prepared/readings, not a supplied revision")
    return reading
}

async function project(f: Fixture, revision: number, reading: Reading, messages: Message[], sources = f.sources) {
    const facts = { ...f.f, revision, reading }
    await f.accounting.preRender(facts)
    const value = await f.project(messages, sources, facts)
    return { ...value, frame: f.accounting.getFrame(SESSION)! }
}

/** Independent pinned kernel, bound by the REAL reading row/finish. Only the
 * two approved presentation stand-ins are removed. Same canonical counting
 * population/counter is shared; this does not qualify the native converter. */
async function boundExpected(f: Fixture, reading: Reading, frame: ReturnType<Fixture["accounting"]["getFrame"]>, charge: number) {
    assert.ok(frame)
    const v1 = await oracle(), reference = v1.createSessionState()
    const raw = (await f.fake.domain.bodies(SESSION, [reading.assistantMessageID], { presented: false }))[0]
    const mapped = mapRow(SESSION, raw)!
    const finish = mapped.parts.find((p) => p.type === "step-finish")
    assert.ok(finish, "native reading row supplies the actual finish identity")
    reference.modelInputLimit = f.f.capacity.input
    reference.modelContextLimit = f.f.capacity.context
    reference.contextAwareness.lastTokenCount = reading.tokens.input + reading.tokens.output + reading.tokens.cache.read + reading.tokens.cache.write
    reference.contextAwareness.lastTokenCountProvenance = "measured"
    reference.overflowBoundEffects = { reading: { messageId: raw.id, timeCreated: mapped.info.time.created,
        stepFinishPartId: finish.id }, growthCharge: charge, suppressionCharge: 0 }
    const expected = v1.projectOverflow(reference, f.config, frame.view.messages, new Set(), frame.counter, { offCharge: 0 })
    assert.ok(expected)
    return actualBytes(expected)
}

function highCapacity(f: any) {
    f.state.contextAwareness.lastTokenCount = 150_000
    f.state.contextAwareness.usableCapacity = f.state.modelInputLimit = f.state.modelContextLimit = 1_000_000
    f.state.requestContext = { servingModel: { providerID: "openai", modelID: "gpt-5.5", apiModelID: "gpt-5.5" }, requestOnly: "refuse" }
}

test("A2 R64 real pinned compress/execute and cold feature-off charge reaches actual C0 AP pull and final figure", async (t) => {
    const v1 = await oracle(), old = v1.fixture()
    highCapacity(old)
    old.raw.find((m: any) => m.info.id === "R1").parts[0].text = v1.SUMMARY.repeat(45)
    await v1.compress(old, v1.SUMMARY.repeat(40)); await v1.execute(old)
    const on = v1.render(old, old.raw)
    const full = structuredClone(v1.findTool(old.raw, "compress-call").state.input)
    const ph = structuredClone(v1.findTool(on, "compress-call").state.input)
    assert.notDeepEqual(full, ph, "a public pinned application actually produced the PH value")
    await old.freshReading(60_000)
    assert.ok(await v1.saveSessionState(old.state, old.logger, old.raw))
    const cold = await v1.cold(old)
    cold.config = { ...cold.config, tools: { ...cold.config.tools, settings: {
        ...cold.config.tools.settings, appliedCallPlaceholders: false,
    } } }
    cold.state.modelInputLimit = cold.state.modelContextLimit = cold.state.contextAwareness.usableCapacity = 1_000_000
    cold.state.modelLimitsFor = { ...v1.IDENTITY }; cold.state.requestContext = old.state.requestContext
    const snapshot = v1.deriveCurrentCompressionSnapshot(cold.state, old.raw)
    v1.updateContextUsage(cold.state, cold.config, cold.logger, old.raw, snapshot.view.omittedMessageIds, false)
    v1.preflightOverflowAccounting(cold.state, cold.config, cold.logger, old.raw)
    const off = v1.render(cold, old.raw)
    assert.equal(v1.requiresAppliedCallFeatureOffCharge(cold.state, old.raw), true)

    // The v1-produced PH is an INPUT FIXTURE, not a claim to re-test qualification
    // or the M2c hide planner. Only author/call identity is remapped for the v2 row.
    const f = await setup({}, "queued", full, [], "compress")
    const head = await f.fake.domain.commit(SESSION, { base: f.f.revision, author: { kind: "preparation" }, records: [{
        id: "ap_head", kind: "replace", field: "tool.input", target: { messageID: id("body"), callID: "call_body" }, value: ph,
        meta: { v: ICM_RECORD_META_VERSION, kind: "applied-call" },
    }] })
    assert.ok(head.ok); if (!head.ok) return
    await loadTool(f)
    const reading = await bindReading(f, head.revision, [f.a, f.b])
    const before = await project(f, head.revision, reading, [f.a, f.b, f.r])
    assert.equal(before.frame.restoration(before.frame.view.messages), 0, "unchanged PH is not restored input")

    const removed = await f.fake.domain.commit(SESSION, { base: head.revision, author: { kind: "preparation" }, records: [], retire: ["ap_head"] })
    assert.ok(removed.ok); if (!removed.ok) return
    const actual = await loadTool(f)
    assert.deepEqual(actual.state.input, full)
    const after = await project(f, removed.revision, reading, [f.a, f.b, f.r])
    const counter = after.frame.counter
    const index = v1.deriveAppliedCallIndex(cold.state.outputAuthority, cold.state.manage.regionRevisions, snapshot.commitSurvives)
    assert.ok(index.size > 0, "real candidate-survival index admits the author")
    const pairs = [...v1.appliedCallInputRestorations(off, new Map(), index, snapshot.view.omittedMessageIds, { counter })]
    assert.equal(pairs.length, 1)
    assert.equal(pairs[0].full, JSON.stringify(full)); assert.equal(pairs[0].placeholdered, JSON.stringify(ph))
    const expectedCharge = v1.computeAppliedCallFeatureOffCharge(cold.state, cold.config, off,
        snapshot.view.omittedMessageIds, counter, snapshot.raw)
    assert.ok(expectedCharge > 1_000, "substantial positive source-produced input restoration")
    assert.equal(expectedCharge, counter.count(pairs[0].full) - counter.count(pairs[0].placeholdered))
    const view = await f.fake.domain.view(SESSION, { presented: false, bodies: true, boundary: f.f.model })
    const pulled = await readAppliedCallAccounting(f.fake.domain, { sessionID: SESSION, revision: view.revision }, { afterRevision: reading.revision!, view })
    assert.equal(pulled.calls.length, 1)
    assert.equal(pulled.calls[0].atReading?.recordID, "ap_head"); assert.equal(pulled.calls[0].current, null)
    assert.equal(pulled.calls[0].transitions[0].revision, removed.revision)
    const prices = priceAppliedInputs(f.slot.accounting!, pulled, reading, counter)
    assert.equal(prices[0].assumed, counter.count(JSON.stringify(ph)))
    const priced = restorationPricer({ facts: f.slot.accounting!, pending: [], reading, counter, inputs: prices,
        covered: new Set([id("body"), id("reading")]) })
    assert.equal(priced(after.frame.view.messages), expectedCharge)
    assert.equal(after.frame.restoration(after.frame.view.messages), expectedCharge)
    assert.equal(after.figure - before.figure, expectedCharge)
    assert.equal(after.figure, await boundExpected(f, reading, after.frame, expectedCharge))
    const absent = await project(f, removed.revision, reading, [f.r])
    assert.equal(absent.frame.restoration(absent.frame.view.messages), 0, "absent author is not restored")
    assert.equal(absent.figure, before.figure)
    ;(f.a.content[0] as any).input = ph
    const unchanged = await project(f, removed.revision, reading, [f.a, f.b, f.r])
    assert.equal(unchanged.frame.restoration(unchanged.frame.view.messages), 0, "same PH in final request earns no charge or forward relief")
    ;(f.a.content[0] as any).input = full
    const seq = f.fake.drive.snapshot().clock + 1
    f.fake.drive.append(native(seq, "ap_cover", [{ type: "text", text: "covering answer" }]))
    const covered = await bindReading(f, removed.revision, [f.a, f.b, f.r], "ap_cover")
    const reply = canonical("assistant", id("ap_cover"), [{ type: "text", text: "covering answer" }])
    const sources = new Map(f.sources); sources.set(reply, { row: id("ap_cover") })
    const final = await project(f, removed.revision, covered, [f.a, f.b, f.r, reply], sources)
    assert.equal(final.frame.restoration(final.frame.view.messages), 0)
    assert.equal(final.figure, before.figure, "first covering bound reading includes the restored input")
    t.diagnostic(`R64 pinned=${V1_PIN} counter=${counter.kind} full=${counter.count(JSON.stringify(full))} PH=${prices[0].assumed} charge=${expectedCharge} before=${before.figure} after=${after.figure} covering=${final.figure}; component input-transfer plus shared-population kernel, not whole v1/native-history equivalence`)
})

/** Produce an actual pinned prune, then remove its executor. The native
 * content-change trigger is v2-only (User111/R56); ONLY v1's restoration
 * arithmetic is borrowed, under the separately tested revision-relative scope. */
async function outputUndoCharge(body: string, counter: OverflowTokenCounter) {
    const v1 = await oracle(), f = v1.fixture()
    highCapacity(f)
    const staged = await f.body("prune", "bodyBB")
    assert.ok(!staged?.isError, JSON.stringify(staged)); await v1.execute(f, true)
    const reading = await f.freshReading(10_000)
    v1.findTool(f.raw, "bodyBB").state.output = body
    const messages = f.raw.filter((m: any) => m.info.id !== "prior-execute")
    const finish = reading.parts.find((p: any) => p.type === "step-finish")
    const journal = v1.computeJournalReconciliation({ state: f.state, messages, counter,
        cutoff: { messageId: reading.info.id, partId: finish.id }, appliedCallPlaceholders: false })
    assert.equal(journal.compressionUndoGrowth, 0)
    assert.equal(journal.restoredOutputGrowth, counter.count(body), "dead replacement has no reconstructible displaced-price credit")
    return journal.restoredOutputGrowth as number
}

for (const scope of ["bound", "post-anchor", "anchor-absent", "unbound"] as const)
test(`A2 R56 current output retirement -> first covering BOUND reading, pinned undo arithmetic (${scope})`, async (t) => {
    const f = await setup({}, "old raw body"), replacement = "vanished replacement"
    const applied = await f.fake.domain.commit(SESSION, { base: f.f.revision, author: { kind: "operator" }, records: [{
        id: "body_replacement", kind: "replace", field: "tool.output", value: replacement,
        target: { messageID: id("body"), callID: "call_body" },
    }] })
    assert.ok(applied.ok); if (!applied.ok) return
    await loadTool(f)
    const bound = await bindReading(f, applied.revision, [f.a, f.b])
    // A final-request position control, not a claim that source seqs changed.
    const messages = scope === "post-anchor" ? [f.r, f.a, f.b] : scope === "anchor-absent" ? [f.a, f.b] : [f.a, f.b, f.r]
    const reading = scope === "unbound" ? { ...bound, revision: undefined, attempt: undefined } : bound
    const before = await project(f, applied.revision, reading, messages)
    const body = "CURRENT changed output with evidence retained ".repeat(90)
    const raw = f.fake.drive.snapshot().rows.find((r) => r.message.id === id("body"))!.message as any
    raw.content[0].state.content[0].text = body
    await f.fake.drive.retire(["body_replacement"])
    const view = await f.fake.domain.view(SESSION, { presented: false, bodies: true, boundary: f.f.model })
    assert.equal(view.records[0].retired?.reason, "content-changed")
    assert.equal((await f.fake.domain.readings(SESSION, {})).find((r) => r.assistantMessageID === id("reading"))!.revision, applied.revision,
        "Core retirement did not rewrite the earlier reading binding")
    await loadTool(f)
    const after = await project(f, view.revision, reading, messages)
    const oracleCharge = await outputUndoCharge(body, after.frame.counter)
    // anchorfix (Director msg6222 A): with the anchor absent the request is counted whole, from no provider base, so the
    // current body is in the count once and no restoration is charged on top of it.
    const charge = scope === "post-anchor" || scope === "anchor-absent" ? 0 : oracleCharge
    assert.ok(oracleCharge > 1_000)
    assert.equal(after.frame.restoration(after.frame.view.messages), charge)
    if (scope === "anchor-absent") {
        // R-88's whole count of the same request: the same rows with the current body, the reading never admitted.
        const whole = await setup({}, body, undefined, undefined, undefined, { beforeEnrollment: true })
        const oracleWhole = await whole.project([whole.a, whole.b], whole.sources)
        assert.equal(whole.accounting.request(whole.slot)?.view?.anchorIndex, -1, "PREMISE: the R-88 oracle counts unanchored")
        assert.equal(after.figure, oracleWhole.figure, "the anchor-absent request is R-88's whole count of the same request")
    } else assert.equal(after.figure, await boundExpected(f, reading, after.frame, charge))
    assert.equal(after.frame.view.anchorIndex < 0, scope === "anchor-absent")
    assert.equal(creditAfterReading(f.slot.accounting!, reading, after.frame.counter.kind).pre, 0)
    if (scope === "bound" || scope === "unbound") {
        assert.equal(after.figure, 10_000 + oracleCharge, "current body charged; unavailable displaced price and vanished text earn zero credit")
        assert.notEqual(after.figure, 10_000 + oracleCharge - after.frame.counter.count(replacement))
    }
    if (scope === "anchor-absent") assert.ok(after.figure < 10_000 + oracleCharge,
        "counted whole: neither the reading's base nor an extra restoration term on top of v1's full-view fallback")
    if (scope === "post-anchor") assert.ok(after.figure > before.figure,
        "current suffix body is still priced by growth, without a second restoration term")
    const seq = f.fake.drive.snapshot().clock + 1
    f.fake.drive.append(native(seq, "ret_cover", [{ type: "text", text: "covering answer" }]))
    const covering = await bindReading(f, view.revision, messages, "ret_cover")
    const reply = canonical("assistant", id("ret_cover"), [{ type: "text", text: "covering answer" }])
    const sources = new Map(f.sources); sources.set(reply, { row: id("ret_cover") })
    const final = await project(f, view.revision, covering, [...messages, reply], sources)
    assert.equal(final.frame.restoration(final.frame.view.messages), 0)
    assert.equal(final.figure, 10_000)
    assert.deepEqual(f.slot.accounting!.restorations, [])
    t.diagnostic(`R56 ${scope} counter=${after.frame.counter.kind} v1Undo=${oracleCharge} scopedRestore=${charge} before=${before.figure} retired=${after.figure} covering=${final.figure}; no v1 content-change trigger/native/provider claim`)
})

test("A2 masked older ctx_carrier: genuine Core exposure reaches final figure, still-masked control stays zero", async (t) => {
    const v1 = await oracle(), old = v1.fixture(), summary = "older summary with retained qualifications ".repeat(60)
    highCapacity(old)
    await v1.compress(old, summary); await v1.execute(old)
    const storedSummary: string = v1.deriveCurrentCompressionSnapshot(old.state, old.raw).view.activeBlocks.get(1).summary
    assert.notEqual(storedSummary, summary, "the produced block includes v1's stored header, not just authored text")
    const args = { topic: "successor", content: { startId: "b1", endId: "b1", summary: "new summary" }, replace: ["b1"] }
    old.ready(); await old.own("compress-author")
    const staged = await v1.createCompressTool(old.context).execute(args, old.callContext("compress-author", "compress-second"))
    assert.ok(!staged?.isError, JSON.stringify(staged)); await v1.appendExecute(old, "successor-execute")
    const measured = await old.freshReading(10_000)

    const f = await setup()
    const first = await f.fake.domain.commit(SESSION, { base: f.f.revision, author: { kind: "operator" }, records: [
        { id: "old", kind: "carrier", anchor: id("body"), text: storedSummary },
    ] })
    assert.ok(first.ok); if (!first.ok) return
    const newer = await f.fake.domain.commit(SESSION, { base: first.revision, author: { kind: "operator" }, records: [
        { id: "new", kind: "carrier", anchor: id("body"), text: "new summary" },
    ], supersede: [{ by: "new", ids: ["old"] }] })
    assert.ok(newer.ok); if (!newer.ok) return
    const beforeBodies = await f.fake.domain.bodies(SESSION, undefined, { presented: true, boundary: f.f.model })
    assert.equal(beforeBodies.some((b) => b.id === "ctx_old"), false)
    const current = beforeBodies.find((b) => b.id === "ctx_new")!
    assert.equal(current.type, "synthetic"); if (current.type !== "synthetic") throw new Error("carrier fixture")
    const newerMessage = canonical("user", current.id, [{ type: "text", text: current.text }])
    const sources = new Map(f.sources)
    sources.set(newerMessage, { row: "ctx_new" }) // Core carrier source has NO item, and no invented seq.
    const reading = await bindReading(f, newer.revision, [f.a, f.b, newerMessage])
    const before = await project(f, newer.revision, reading, [f.a, f.b, newerMessage, f.r], sources)
    assert.equal(before.frame.restoration(before.frame.view.messages), 0)
    assert.equal(before.figure, 10_000)
    await f.fake.drive.retire(["new"])
    const view = await f.fake.domain.view(SESSION, { presented: false, bodies: true, boundary: f.f.model })
    const bodies = await f.fake.domain.bodies(SESSION, undefined, { presented: true, boundary: f.f.model })
    assert.equal(bodies.some((b) => b.id === "ctx_new"), false)
    const returned = bodies.find((b) => b.id === "ctx_old")!
    assert.equal(returned.type, "synthetic"); if (returned.type !== "synthetic") throw new Error("carrier fixture")
    const carrier = canonical("user", returned.id, [{ type: "text", text: returned.text }])
    const afterSources = new Map(f.sources); afterSources.set(carrier, { row: "ctx_old" })
    const after = await project(f, view.revision, reading, [f.a, f.b, carrier, f.r], afterSources)
    const journal = v1.computeJournalReconciliation({ state: old.state,
        messages: old.raw.filter((m: any) => m.info.id !== "successor-execute"), counter: after.frame.counter,
        cutoff: { messageId: measured.info.id, partId: measured.parts.find((p: any) => p.type === "step-finish").id }, appliedCallPlaceholders: false })
    assert.equal(returned.text, storedSummary)
    assert.equal(journal.compressionUndoGrowth, after.frame.counter.count(storedSummary), "pinned undo reactivates the real consumed predecessor, not its vanished successor")
    assert.equal(after.frame.restoration(after.frame.view.messages), journal.compressionUndoGrowth)
    assert.equal(after.figure, await boundExpected(f, reading, after.frame, journal.compressionUndoGrowth))
    assert.equal(after.figure - before.figure, journal.compressionUndoGrowth)
    assert.deepEqual(afterSources.get(carrier), { row: "ctx_old" })
    t.diagnostic(`masked carrier counter=${after.frame.counter.kind} oldCreated=${first.revision} measuredRevision=${reading.revision} retirement=${view.revision} v1Undo=${journal.compressionUndoGrowth} before=${before.figure} exposed=${after.figure}; actual C0 body/source fixture, not native converter or native retirement-trigger qualification`)
})

test("A2 genuine independent overlapping omits: first retirement stays hidden, last restores one row through the final figure", async (t) => {
    const body = "overlapping omissions preserve this source exactly ".repeat(40), input = { path: "overlap.txt" }
    const f = await setup({}, body, input)
    const first = await f.fake.domain.commit(SESSION, { base: f.f.revision, author: { kind: "operator" }, records: [
        { id: "overlap_first", kind: "omit", intervals: [{ lo: 1, hi: 1 }] },
    ] })
    assert.ok(first.ok); if (!first.ok) return
    const second = await f.fake.domain.commit(SESSION, { base: first.revision, author: { kind: "operator" }, records: [
        { id: "overlap_last", kind: "omit", intervals: [{ lo: 1, hi: 1 }] },
    ] })
    assert.ok(second.ok); if (!second.ok) return
    const both = await f.fake.domain.view(SESSION, { presented: false, bodies: true, boundary: f.f.model })
    assert.equal(both.records.length, 2)
    assert.ok(both.records.every((r) => !r.retired && !r.masked && r.targets.length === 1 && r.targets[0] === id("body")))
    assert.equal((await f.fake.domain.bodies(SESSION, [id("body")], { presented: true, boundary: f.f.model })).length, 0)
    const reading = await bindReading(f, second.revision, [])
    const hidden = await project(f, second.revision, reading, [f.r])
    assert.equal(hidden.figure, 10_000)
    await f.fake.drive.retire(["overlap_first"])
    const middleView = await f.fake.domain.view(SESSION, { presented: false, bodies: true, boundary: f.f.model })
    assert.equal(middleView.records.find((r) => r.id === "overlap_last")!.retired, undefined)
    assert.equal((await f.fake.domain.bodies(SESSION, [id("body")], { presented: true, boundary: f.f.model })).length, 0)
    const middle = await project(f, middleView.revision, reading, [f.r])
    assert.equal(middle.frame.restoration(middle.frame.view.messages), 0)
    assert.equal(middle.figure, hidden.figure, "retiring one independent owner does not expose or charge the shared row")
    assert.equal(middle.figure, await boundExpected(f, reading, middle.frame, 0))
    await f.fake.drive.retire(["overlap_last"])
    const lastView = await f.fake.domain.view(SESSION, { presented: false, bodies: true, boundary: f.f.model })
    await loadTool(f)
    const restored = await project(f, lastView.revision, reading, [f.a, f.b, f.r])

    // Core supplies the arbitrary independent-overlap/exposure semantics. Pinned
    // v1 supplies ONLY the price of one restored row, from a real public compress
    // and dead executor; this does not pretend v1 creates arbitrary Core overlaps.
    const v1 = await oracle(), old = v1.fixture()
    highCapacity(old)
    old.raw.find((m: any) => m.info.id === "P").parts = [v1.toolPart("overlap_source", "read", body, input)]
    const staged = await old.compress([], "P", "P", false, "one row was summarized")
    assert.ok(!staged?.isError, JSON.stringify(staged)); await v1.execute(old)
    const measured = await old.freshReading(10_000)
    const journal = v1.computeJournalReconciliation({ state: old.state,
        messages: old.raw.filter((m: any) => m.info.id !== "execute-author"), counter: restored.frame.counter,
        cutoff: { messageId: measured.info.id, partId: measured.parts.find((p: any) => p.type === "step-finish").id }, appliedCallPlaceholders: false })
    const source = old.raw.find((m: any) => m.info.id === "P")
    assert.deepEqual(v1.collectMessageContents(restored.frame.view.messages.find((m) => m.info.id === id("body"))), v1.collectMessageContents(source))
    const once = journal.compressionUndoGrowth
    assert.ok(once > 1_000)
    assert.equal(once, restored.frame.counter.countBatch(v1.collectMessageContents(source)), "whole-row restoration has no added framing stand-in")
    assert.equal(restored.frame.restoration(restored.frame.view.messages), once)
    assert.equal(restored.figure - hidden.figure, once, "two historical omissions restore the current row ONCE")
    assert.equal(restored.figure, await boundExpected(f, reading, restored.frame, once))
    const seq = f.fake.drive.snapshot().clock + 1
    f.fake.drive.append(native(seq, "overlap_cover", [{ type: "text", text: "covering overlap answer" }]))
    const covering = await bindReading(f, lastView.revision, [f.a, f.b, f.r], "overlap_cover")
    const reply = canonical("assistant", id("overlap_cover"), [{ type: "text", text: "covering overlap answer" }])
    const sources = new Map(f.sources); sources.set(reply, { row: id("overlap_cover") })
    const final = await project(f, lastView.revision, covering, [f.a, f.b, f.r, reply], sources)
    assert.equal(final.frame.restoration(final.frame.view.messages), 0)
    assert.equal(final.figure, hidden.figure)
    t.diagnostic(`overlapping omits counter=${restored.frame.counter.kind} hidden=${hidden.figure} firstRetirement=${middle.figure} lastRetirement=${restored.figure} pinnedWholeRow=${once} covering=${final.figure}; Core exposure plus pinned v1 arithmetic/shared canonical population, not a v1 native trigger`)
})

test("A2 integrated whole-row plus AP restoration retains pinned v1's deliberate conservative overlap", async (t) => {
    const v1 = await oracle(), old = v1.fixture()
    highCapacity(old)
    // One real staging call per author row makes the v1 and canonical row's
    // collected inputs/output identical without importing a second renderer.
    const author = old.raw.find((m: any) => m.info.id === "compress-author")
    author.parts = author.parts.filter((p: any) => p.callID === "compress-call")
    v1.findTool(old.raw, "compress-call").state.output = "queued"
    old.raw.find((m: any) => m.info.id === "R1").parts[0].text = v1.SUMMARY.repeat(45)
    await v1.compress(old, v1.SUMMARY.repeat(40)); await v1.execute(old)
    const full = structuredClone(v1.findTool(old.raw, "compress-call").state.input)
    const ph = structuredClone(v1.findTool(v1.render(old, old.raw), "compress-call").state.input)
    assert.notDeepEqual(full, ph)
    const earlier = await old.freshReading(60_000)
    const args = { topic: "outer", content: { startId: old.ref("compress-author"), endId: old.ref("compress-author"), summary: "temporary author envelope" } }
    const created = Math.max(...old.raw.map((m: any) => m.info.time.created)) + 1
    old.raw.push(v1.message("outer-author", created, [v1.toolPart("outer-call", "compress", "", args)]))
    Object.assign(old.raw.at(-1).info, { sessionID: old.state.sessionId, providerID: v1.IDENTITY.providerId, modelID: v1.IDENTITY.modelId })
    old.ready(); await old.own("outer-author")
    const staged = await v1.createCompressTool(old.context).execute(args, old.callContext("outer-author", "outer-call"))
    assert.ok(!staged?.isError, JSON.stringify(staged)); await v1.appendExecute(old, "outer-execute")
    assert.equal(v1.render(old, old.raw).some((m: any) => m.info.id === author.info.id), false)
    await old.freshReading(60_000) // Measure BEFORE undo, unlike CP077 U-1's after-undo reading.
    assert.ok(await v1.saveSessionState(old.state, old.logger, old.raw))
    const undone = old.raw.slice(0, old.raw.findIndex((m: any) => m.info.id === "outer-execute"))
    const cold = await v1.cold(old, undone)
    cold.config = { ...cold.config, tools: { ...cold.config.tools, settings: { ...cold.config.tools.settings, appliedCallPlaceholders: false } } }
    cold.state.modelInputLimit = cold.state.modelContextLimit = cold.state.contextAwareness.usableCapacity = 1_000_000
    cold.state.modelLimitsFor = { ...v1.IDENTITY }; cold.state.requestContext = old.state.requestContext
    const snapshot = v1.deriveCurrentCompressionSnapshot(cold.state, undone)
    v1.updateContextUsage(cold.state, cold.config, cold.logger, undone, snapshot.view.omittedMessageIds, false)
    v1.preflightOverflowAccounting(cold.state, cold.config, cold.logger, undone)
    const off = v1.render(cold, undone), returnedAuthor = off.find((m: any) => m.info.id === author.info.id)
    assert.ok(returnedAuthor, "undo returned the author while A's application still survives")
    assert.deepEqual(v1.findTool(off, "compress-call").state.input, full)
    assert.equal(v1.requiresAppliedCallFeatureOffCharge(cold.state, undone), true)

    const f = await setup({}, "queued", full, [], "compress")
    const applied = await f.fake.domain.commit(SESSION, { base: f.f.revision, author: { kind: "preparation" }, records: [
        { id: "overlap_ap", kind: "replace", field: "tool.input", target: { messageID: id("body"), callID: "call_body" }, value: ph,
            meta: { v: ICM_RECORD_META_VERSION, kind: "applied-call" } },
        { id: "overlap_author", kind: "omit", intervals: [{ lo: 1, hi: 1 }] },
    ] })
    assert.ok(applied.ok); if (!applied.ok) return
    assert.equal((await f.fake.domain.bodies(SESSION, [id("body")], { presented: true, boundary: f.f.model })).length, 0)
    const reading = await bindReading(f, applied.revision, [])
    const before = await project(f, applied.revision, reading, [f.r])
    assert.equal(before.frame.restoration(before.frame.view.messages), 0)
    await f.fake.drive.retire(["overlap_author", "overlap_ap"])
    const view = await f.fake.domain.view(SESSION, { presented: false, bodies: true, boundary: f.f.model })
    assert.ok(view.records.every((r) => r.retired?.reason === "content-changed" && r.retired.rev === view.revision))
    await loadTool(f)
    const after = await project(f, view.revision, reading, [f.a, f.b, f.r]), counter = after.frame.counter
    const index = v1.deriveAppliedCallIndex(cold.state.outputAuthority, cold.state.manage.regionRevisions, snapshot.commitSurvives)
    const pairs = [...v1.appliedCallInputRestorations(off, new Map(), index, snapshot.view.omittedMessageIds, { counter })]
    assert.equal(pairs.length, 1)
    assert.equal(pairs[0].full, JSON.stringify(full)); assert.equal(pairs[0].placeholdered, JSON.stringify(ph))
    const ap = v1.computeAppliedCallFeatureOffCharge(cold.state, cold.config, off, snapshot.view.omittedMessageIds, counter, snapshot.raw)
    assert.ok(ap > 1_000)
    const journal = v1.computeJournalReconciliation({ state: cold.state, messages: undone, counter,
        cutoff: { messageId: earlier.info.id, partId: earlier.parts.find((p: any) => p.type === "step-finish").id }, appliedCallPlaceholders: false })
    const whole = journal.compressionUndoGrowth
    assert.deepEqual(v1.collectMessageContents(after.frame.view.messages.find((m) => m.info.id === id("body"))), v1.collectMessageContents(returnedAuthor))
    assert.equal(whole, counter.countBatch(v1.collectMessageContents(returnedAuthor)))
    assert.ok(whole > ap, "whole CURRENT row already includes its full author input")
    const pull = await readAppliedCallAccounting(f.fake.domain, { sessionID: SESSION, revision: view.revision }, { afterRevision: reading.revision!, view })
    assert.equal(pull.calls.length, 1)
    assert.equal(pull.calls[0].atReading?.recordID, "overlap_ap"); assert.equal(pull.calls[0].current, null)
    const prices = priceAppliedInputs(f.slot.accounting!, pull, reading, counter)
    const apOnly = restorationPricer({ facts: f.slot.accounting!, inputs: prices, pending: [], reading, counter, covered: new Set([id("body")]) })
    assert.equal(apOnly(after.frame.view.messages), ap)
    assert.equal(after.frame.restoration(after.frame.view.messages), whole + ap, "R6b overlap is intentional, not subsumed under wholeRows")
    assert.equal(after.figure - before.figure, whole + ap)
    assert.equal(after.figure, await boundExpected(f, reading, after.frame, whole + ap))
    ;(f.a.content[0] as any).input = ph
    const unchanged = await project(f, view.revision, reading, [f.a, f.b, f.r])
    assert.equal(apOnly(unchanged.frame.view.messages), 0, "unchanged PH contributes only the current whole-row charge")
    const phAuthor = structuredClone(returnedAuthor)
    v1.findTool([phAuthor], "compress-call").state.input = ph
    const phWhole = counter.countBatch(v1.collectMessageContents(phAuthor))
    assert.equal(unchanged.frame.restoration(unchanged.frame.view.messages), phWhole)
    assert.equal(unchanged.figure, await boundExpected(f, reading, unchanged.frame, phWhole))
    ;(f.a.content[0] as any).input = full
    const seq = f.fake.drive.snapshot().clock + 1
    f.fake.drive.append(native(seq, "row_ap_cover", [{ type: "text", text: "covering row and input" }]))
    const covering = await bindReading(f, view.revision, [f.a, f.b, f.r], "row_ap_cover")
    const reply = canonical("assistant", id("row_ap_cover"), [{ type: "text", text: "covering row and input" }])
    const sources = new Map(f.sources); sources.set(reply, { row: id("row_ap_cover") })
    const final = await project(f, view.revision, covering, [f.a, f.b, f.r, reply], sources)
    assert.equal(final.frame.restoration(final.frame.view.messages), 0)
    assert.equal(final.figure, before.figure)
    t.diagnostic(`integrated row/AP counter=${counter.kind} full=${counter.count(JSON.stringify(full))} PH=${prices[0].assumed} whole=${whole} AP=${ap} summed=${whole + ap} hidden=${before.figure} restored=${after.figure} unchangedPH=${unchanged.figure} covering=${final.figure}; real pinned producers and C0 metadata, shared canonical arithmetic only, not native whole-history equivalence`)
})
