// fix4 (context-management:2552 survival, epochq rulings 3-4): ICM's own timing never fails Core's project, and project
// never answers 0 while the window is known. The 100-session restart burst threw 38 times from `check` (accounting.ts):
// each a cold session whose own preparation committed after Core rendered the request, so its accounting had moved
// past the request's presentation. Those, a newer preparation or projection, ICM's own application and a missing
// preparation are all answered with the whole request as sent; a floor quote past its budget is no quote.
import assert from "node:assert/strict"
import { test } from "node:test"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { createIcmV2Accounting } from "../lib/host/v2/accounting"
import { ensureAccountingFacts } from "../lib/host/v2/accounting-facts"
import type { ContextDomain } from "../lib/host/v2/owner-contract"
import { beginIcmApplication, markIcmHookStart } from "../lib/host/v2/state-commit"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import type { RecordsSession } from "../lib/host/v2/policy-view"
import { createSessionState } from "../lib/state/state"
import { setup, logger, id, usage, request } from "./instruments/icm3-accounting-fixture"

const BIG = 120_000

/** The request counted whole as sent: a fresh session's no-reading projection (R-54/R-88), the survival reference. */
async function wholeReference() {
    const r = await setup({ tokens: usage(BIG) }, "x".repeat(BIG))
    const input = { ...r.f, assistantMessageID: id("next"), attempt: 0, request: request([r.a, r.b, r.r]), sources: r.sources }
    const { assistantMessageID: _id, attempt: _attempt, request: _request, sources: _sources, ...facts } = input
    await r.accounting.preRender({ ...facts, reading: undefined })
    const answer = await r.accounting.project({ ...input, reading: undefined })
    assert.ok(answer.figure >= BIG && answer.overTrigger, "reference: the request is over its trigger")
    return answer
}

/** A Core commit after the request's revision: what a cold preparation's own restoration or label commit does. */
async function moveRevision(t: Awaited<ReturnType<typeof setup>>, base: number) {
    const moved = await t.fake.domain.commit(SESSION, { base, author: { kind: "preparation" }, records: [{ id: "rec_fix4_moved",
        kind: "replace", field: "tool.output", target: { messageID: id("body"), callID: "call_body" }, value: "moved" }] })
    assert.ok(moved.ok, JSON.stringify(moved))
    return moved.revision
}

/** A gate on one read: `arm()` holds the next call until `release()`; `inside` resolves when it is held. */
function hold() {
    let armed = false, release!: () => void, entered!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const inside = new Promise<void>((resolve) => { entered = resolve })
    return { arm: () => { armed = true }, release: () => release(), inside,
        async pass() { if (armed) { armed = false; entered(); await gate } } }
}

test("fix4 superseded presentation: the burst's case is counted whole as sent and published, never thrown", async () => {
    const t = await setup({ tokens: usage(BIG) }, "x".repeat(BIG))
    const sent = t.f.revision
    await moveRevision(t, sent)
    // A cold accounting, as in the restart burst: its preparation reads Core's latest view for facts Core sent earlier.
    const slot = createIcmV2SessionState() as RecordsSession
    slot.policy = createSessionState(); slot.policy.sessionId = SESSION; slot.policy.agentName = "build"
    const accounting = createIcmV2Accounting({ context: t.fake.domain, getSlot: () => slot, config: t.config, logger })
    await accounting.preRender(t.f)
    assert.ok((slot.accounting!.presentationRevision ?? 0) > sent, "precondition: the accounting is past the request's presentation")
    const input = { ...t.f, assistantMessageID: id("next"), attempt: 0, request: request([t.a, t.b, t.r]), sources: t.sources }
    const answer = await accounting.project(input)
    assert.deepEqual(answer, await wholeReference())
    // This request still owns its preparation: its whole figure is its frame and estimate, as the survival path publishes.
    const frame = accounting.getFrame(SESSION)!
    assert.equal(frame.request, input.request)
    assert.equal(frame.figure, answer.figure)
    assert.equal(frame.queueQualified, false, "no queue installs on a whole figure")
    assert.equal(frame.canWithhold("prt_any"), false, "no withholding at a presentation the accounting no longer has")
    // Review S2: the whole estimate's full contract. The live transaction is the reading's (here requiring P-valuation):
    // none of its terms may reach a figure that ignored the reading.
    assert.deepEqual(slot.policy.nextRequestEstimate, { count: answer.figure, currency: frame.counter!.kind,
        requiresPValuation: false, imageMediaTokens: frame.projection?.components.imageMediaTokens ?? 0 })
})

// Review B3: the established branch's reads are real awaits. Held past project's waiting share, the request is counted
// whole while the read is still held, well inside Core's budget; the late work, once released, publishes nothing over it.
test("fix4 B3: a refresh read held past project's waiting share is answered whole in time; its late work publishes nothing", async () => {
    const t = await setup({ tokens: usage(BIG) }, "x".repeat(BIG))
    const h = hold()
    let reads = 0
    const context: ContextDomain = { ...t.fake.domain,
        view: async (...args) => { reads++; await h.pass(); return t.fake.domain.view(...args) },
        bodies: async (...args) => { reads++; return t.fake.domain.bodies(...args) },
        readings: async (...args) => { reads++; return t.fake.domain.readings(...args) } }
    const accounting = createIcmV2Accounting({ context, getSlot: () => t.slot, config: t.config, logger })
    await accounting.preRender(t.f)
    const later = await moveRevision(t, t.f.revision)
    h.arm()
    const started = performance.now()
    const projecting = accounting.project({ ...t.f, revision: later, assistantMessageID: id("held"), attempt: 0,
        request: request([t.a, t.b, t.r]), sources: t.sources })
    await h.inside
    const answer = await Promise.race([projecting, new Promise<"held">((resolve) => setTimeout(resolve, 5_000, "held"))])
    assert.notEqual(answer, "held", "answered while its read is still held")
    if (answer === "held") return
    assert.ok(performance.now() - started < 5_000)
    assert.ok(answer.figure > 0, "counted whole, never 0")
    const frame = accounting.getFrame(SESSION)!, estimate = t.slot.policy!.nextRequestEstimate
    assert.equal(frame.figure, answer.figure, "its own preparation still current: the whole figure is published")
    assert.equal(frame.queueQualified, false)
    assert.equal(estimate?.count, answer.figure)
    const data = accounting.request(t.slot)!, shown = data.view, facts = data.reading
    assert.equal(shown, frame.view, "the floor's request data counts the same whole view")
    const answeredReads = reads
    h.release()
    // Long enough for unfenced late work to finish its counting and pricing (review M22 shows it would write).
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(accounting.getFrame(SESSION), frame, "the released late work installs no frame over the answer")
    assert.equal(t.slot.policy!.nextRequestEstimate, estimate, "nor an estimate")
    assert.equal(accounting.request(t.slot), data)
    assert.equal(data.view, shown, "nor rewrites the floor's request view")
    assert.equal(data.reading, facts, "nor its reading")
    // Nor any further read. (Its expiry fence also stops it at its next check, saving CPU in a loaded process; in this
    // fixture that is not observable, since its remaining work reads nothing and writes only what the frame shadows.)
    assert.equal(reads, answeredReads, "the abandoned work reads nothing after its held read returns")
})

// Review R2-S1: the expiry fence is what keeps an abandoned refresh, holding the older view it captured, from publishing
// it after a later genuine refresh has advanced the live accounting.
test("fix4 B3: an expired refresh's captured view never rolls back the live accounting a later refresh advanced", async () => {
    const t = await setup({ tokens: usage(BIG) }, "x".repeat(BIG))
    const h = hold()
    const context: ContextDomain = { ...t.fake.domain, view: async (...args) => { const view = await t.fake.domain.view(...args); await h.pass(); return view } }
    const accounting = createIcmV2Accounting({ context, getSlot: () => t.slot, config: t.config, logger })
    await accounting.preRender(t.f)
    const later = await moveRevision(t, t.f.revision)
    h.arm()
    const projecting = accounting.project({ ...t.f, revision: later, assistantMessageID: id("captured"), attempt: 0,
        request: request([t.a, t.b, t.r]), sources: t.sources })
    await h.inside
    const answer = await Promise.race([projecting, new Promise<"held">((resolve) => setTimeout(resolve, 5_000, "held"))])
    assert.notEqual(answer, "held", "premise: answered past the waiting share while its refresh is still held")
    if (answer === "held") { h.release(); return }
    assert.ok(answer.figure > 0, "premise: answered whole")
    const newer = await t.fake.domain.commit(SESSION, { base: later, author: { kind: "preparation" }, records: [] })
    assert.ok(newer.ok)
    await ensureAccountingFacts(t.fake.domain, t.slot, { ...t.f, revision: newer.revision }, () => {}, () => true)
    const advanced = t.slot.accounting!.expectedRevision
    assert.ok(advanced >= newer.revision, "premise: a later genuine refresh advanced the live accounting")
    h.release()
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(t.slot.accounting!.expectedRevision, advanced, "the released refresh does not roll the accounting back")
})

test("fix4 superseded by a newer preparation: answered whole, and the newer preparation's state is untouched", async () => {
    const t = await setup({ tokens: usage(BIG) }, "x".repeat(BIG))
    const h = hold()
    const context: ContextDomain = { ...t.fake.domain, view: async (...args) => { await h.pass(); return t.fake.domain.view(...args) } }
    const accounting = createIcmV2Accounting({ context, getSlot: () => t.slot, config: t.config, logger })
    await accounting.preRender(t.f)
    const later = await moveRevision(t, t.f.revision)
    h.arm()
    // The older request's projection refreshes its facts for the moved revision and is held inside that read.
    const olderInput = { ...t.f, revision: later, assistantMessageID: id("older"), attempt: 0, request: request([t.a, t.b, t.r]), sources: t.sources }
    // Keep project's waiting share open, so the held projection is overtaken (this test), not timed out (B3's).
    markIcmHookStart(olderInput, performance.now() + 60_000)
    const older = accounting.project(olderInput)
    await h.inside
    await accounting.preRender({ ...t.f, revision: later })
    const sentinel = { count: 7, currency: "sentinel", requiresPValuation: false, imageMediaTokens: 0 }
    t.slot.policy!.nextRequestEstimate = sentinel
    h.release()
    const answer = await older
    assert.deepEqual(answer, await wholeReference())
    assert.equal(t.slot.policy!.nextRequestEstimate, sentinel, "the superseded projection publishes nothing")
    assert.equal(accounting.getFrame(SESSION), undefined, "nor a frame on the newer preparation")
})

test("fix4 declined behind ICM's own application: the request is counted whole, not 0, and its frame stays dropped", async () => {
    const t = await setup({ tokens: usage(BIG) }, "x".repeat(BIG))
    const application = beginIcmApplication(t.fake.domain, SESSION, t.slot)
    try {
        const answer = await t.project([t.a, t.b, t.r])
        assert.deepEqual(answer, await wholeReference())
        assert.equal(t.accounting.getFrame(SESSION), undefined, "F1: a declined projection has no frame")
        assert.equal(t.accounting.request(t.slot), undefined, "F1: nor request data for the floor")
    } finally { application.finish() }
})

test("fix4 no preparation in this process: the request is counted whole, not thrown", async () => {
    const t = await setup({ tokens: usage(BIG) }, "x".repeat(BIG))
    const accounting = createIcmV2Accounting({ context: t.fake.domain, getSlot: () => t.slot, config: t.config, logger })
    const answer = await accounting.project({ ...t.f, assistantMessageID: id("next"), attempt: 0,
        request: request([t.a, t.b, t.r]), sources: t.sources })
    assert.deepEqual(answer, await wholeReference())
})

// A guard, true before fix4 too: the neutral answer must not swallow a session ICM is not managing.
test("fix4 a genuine failure still throws: a session ICM is not managing", async () => {
    const t = await setup({ tokens: usage(BIG) }, "x".repeat(BIG))
    const slot = createIcmV2SessionState() as RecordsSession // no lifecycle-owned policy
    const accounting = createIcmV2Accounting({ context: t.fake.domain, getSlot: () => slot, config: t.config, logger })
    await assert.rejects(async () => accounting.project({ ...t.f, assistantMessageID: id("next"), attempt: 0,
        request: request([t.a, t.b, t.r]), sources: t.sources }))
})

test("fix4 floor quote: past its budget, or for a request that moved, it is no quote rather than a throw", async () => {
    const t = await setup({ tokens: usage(BIG) }, "x".repeat(BIG))
    let clock = 0
    const accounting = createIcmV2Accounting({ context: t.fake.domain, getSlot: () => t.slot, config: t.config, logger, now: () => clock })
    await accounting.preRender(t.f)
    await accounting.project({ ...t.f, assistantMessageID: id("next"), attempt: 0, request: request([t.a, t.b, t.r]), sources: t.sources })
    const counter = accounting.getFrame(SESSION)!.counter!
    // The floor's own validity holds; only the budget runs out between the quote's start and its check.
    assert.equal(await accounting.quote(t.slot, counter, 50, () => { clock += 1000; return true }), null)
    assert.equal(await accounting.quote(t.slot, counter, 50, () => false), null, "a moved request")
    clock = 0
    assert.ok(await accounting.quote(t.slot, counter, 50, () => true), "control: inside its budget the quote is given")
})
