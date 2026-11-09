// ordpath2 survival (context-management:2552): Core stops waiting for preRender at its 50 ms budget and calls
// project. If this request's preparation has not completed, project must not answer a figure that hides overflow
// while the window is known, nor bind on what that preparation has published so far. The review's discriminators
// (Artifacts_Agents/relay-files/2026-11-07T02-03_review_icm3-ordpath2-lane.md, F1-F4) are kept here with their controls.
import assert from "node:assert/strict"
import { test } from "node:test"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { createIcmV2Accounting } from "../lib/host/v2/accounting"
import { ICM_HOOK_BUDGETS, type ContextDomain } from "../lib/host/v2/owner-contract"
import { ICM_HOOK_WAIT_SHARE, icmHookWaitRemaining, markIcmHookStart } from "../lib/host/v2/state-commit"
import { readPolicyView } from "../lib/host/v2/policy-view"
import type { RecordApplicationValuation } from "../lib/host/v2/records/tool-bridge"
import { createReadingProvenanceHandler, restoreAcceptedReadingBinding } from "../lib/state/reading-provenance"
import { createSessionState } from "../lib/state/state"
import { getCapacityFigure } from "../lib/state/context-count"
import { pendingRestorations } from "../lib/host/v2/restoration-facts"
import { setup, logger, id, usage, request, canonical, native } from "./instruments/icm3-accounting-fixture"
import { createA3Fixture } from "./host-v2-a3-phaseb-fixture"

const BIG = 120_000
const past = (input: object) => markIcmHookStart(input, performance.now() - 60) // the owner hook already spent its share

/** A gate on one read: `arm()` holds the next matching call until `release()`; `inside` resolves when it is held. */
function hold() {
    let armed = false, release!: () => void, entered!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const inside = new Promise<void>((resolve) => { entered = resolve })
    return { arm: () => { armed = true }, release: () => release(), inside,
        async pass(matches: boolean) { if (armed && matches) { armed = false; entered(); await gate } } }
}

/** A session whose request is genuinely over the trigger, and an accounting instance whose reading read
 * can be held inside preRender, as when Core has stopped waiting for it. */
async function heldReading(options: { readingTokens?: number } = {}) {
    const t = await setup({ tokens: usage(options.readingTokens ?? BIG) }, "x".repeat(BIG))
    const h = hold()
    h.arm()
    const context: ContextDomain = { ...t.fake.domain, bodies: async (...args) => {
        await h.pass(!!args[1]?.includes(t.f.reading!.assistantMessageID))
        return t.fake.domain.bodies(...args)
    } }
    const accounting = createIcmV2Accounting({ context, getSlot: () => t.slot, config: t.config, logger })
    const input = () => ({ ...t.f, assistantMessageID: id("next"), attempt: 0, request: request([t.a, t.b, t.r]), sources: t.sources })
    return { t, accounting, release: h.release, inside: h.inside, input }
}

/** The same request, prepared with no reading: R-54/R-88's complete-view walk, the fallback's reference. */
async function noReadingReference(accounting: ReturnType<typeof createIcmV2Accounting>, input: Parameters<ReturnType<typeof createIcmV2Accounting>["project"]>[0]) {
    const { assistantMessageID: _id, attempt: _attempt, request: _request, sources: _sources, ...facts } = input
    await accounting.preRender({ ...facts, reading: undefined })
    const answer = await accounting.project({ ...input, reading: undefined })
    return { answer, frame: accounting.getFrame(SESSION)! }
}

test("survival: inside the waiting share, project waits for the preparation and answers its settled figure", async () => {
    const h = await heldReading()
    const preparing = h.accounting.preRender(h.t.f)
    await h.inside
    const input = h.input()
    markIcmHookStart(input, performance.now() + 60_000) // the share cannot expire before the release below
    let answered = false
    const raced = Promise.resolve(h.accounting.project(input)).then((answer) => { answered = true; return answer })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(answered, false, "project waits while the preparation reads its reading")
    h.release(); const figure = await raced; await preparing
    await h.accounting.preRender(h.t.f)
    assert.deepEqual(figure, await h.accounting.project(h.input()))
})

test("survival: past the waiting share, project counts the request as sent, as the existing no-reading path does", async () => {
    const h = await heldReading()
    const preparing = h.accounting.preRender(h.t.f)
    await h.inside
    const input = h.input()
    past(input)
    // Returns while the reading read is still held: an unbounded wait would never resolve before the release.
    const raced = await h.accounting.project(input)
    h.release(); await preparing
    const r = await setup({ tokens: usage(BIG) }, "x".repeat(BIG))
    const reference = (await noReadingReference(r.accounting, { ...r.f, assistantMessageID: id("next"), attempt: 0,
        request: request([r.a, r.b, r.r]), sources: r.sources })).answer
    assert.ok(reference.figure >= BIG && reference.overTrigger)
    assert.deepEqual(raced, reference)
})

test("survival: the waiting share is the hook's, measured from the owner hook's start", () => {
    const input = {}, now = performance.now()
    assert.equal(icmHookWaitRemaining("project", input, now), ICM_HOOK_BUDGETS.project * ICM_HOOK_WAIT_SHARE)
    markIcmHookStart(input, now - 30)
    assert.equal(icmHookWaitRemaining("project", input, now), ICM_HOOK_BUDGETS.project * ICM_HOOK_WAIT_SHARE - 30)
    markIcmHookStart(input, now - 80)
    assert.ok(icmHookWaitRemaining("project", input, now) < 0)
})

test("survival native: at Core's production 50/100 ms budgets, a preRender held past 50 ms still leaves project seeing the overflow", async () => {
    const h = await createA3Fixture({ budgets: { preRender: 50, project: 100 } })
    try {
        h.config.contextAwareness.overflowProtection.safetyMargin = 8000
        h.config.contextAwareness.overflowProtection.operationalRoom = 12000
        h.window(12000)
        const ordinary = await h.prepare("msg_seed")
        assert.equal(ordinary.projection.overTrigger, true, "the request is over the trigger")
        const reading = (await h.reading())!.assistantMessageID, original = h.core.domain.bodies
        let held = false, released = false, release!: () => void
        const gate = new Promise<void>((resolve) => { release = () => { released = true; resolve() } })
        Object.assign(h.core.domain, { bodies: async (...args: Parameters<typeof original>) => {
            if (!held && args[1]?.includes(reading)) { held = true; await gate }
            return original(...args)
        } })
        const safety = setTimeout(release, 2_000) // never deadlock the fixture
        const raced = await h.prepare("msg_raced")
        const racedWhileHeld = held && !released
        release(); clearTimeout(safety)
        assert.ok(racedWhileHeld, "project and prepared ran while the abandoned preparation still held its reading read")
        assert.ok(h.core.drive.warnings().some((warning) => warning.hook === "preRender"), "Core stopped waiting for preRender")
        assert.ok(!h.core.drive.warnings().some((warning) => warning.hook === "project"), "project stayed inside its 100 ms budget")
        assert.equal(h.core.drive.status().status, "active")
        assert.equal(raced.projection.overTrigger, true, `figure ${raced.projection.figure}`)
    } finally { await h.close() }
})

test("survival reproduction: project during a held reading read answers a figure that hides overflow", async () => {
    const h = await heldReading()
    const preparing = h.accounting.preRender(h.t.f) // Core has stopped waiting for this
    await h.inside
    const raced = await h.accounting.project(h.input())
    h.release(); await preparing
    // The same request once its preparation has completed.
    await h.accounting.preRender(h.t.f)
    const settled = await h.accounting.project(h.input())
    assert.equal(settled.overTrigger, true, "the request is over the trigger")
    assert.equal(raced.overTrigger, true, `a held reading read must not hide overflow (raced figure ${raced.figure})`)
})

// F1: the fallback counts with this request's own counter and window, never the previous request's.
test("survival F1: after a model switch, an unfinished preparation is counted with this request's counter", async () => {
    const h = await heldReading() // its held read is the second preparation's: the first runs on an unheld instance
    const old = { ...h.t.f, model: { providerID: "openai", id: "gpt-5" } as any, apiModelID: "gpt-5",
        capacity: { ...h.t.f.capacity, context: 100_000, input: 100_000, ceiling: 100_000 } }
    const unheld = createIcmV2Accounting({ context: h.t.fake.domain, getSlot: () => h.t.slot, config: h.t.config, logger })
    await unheld.preRender(old)
    await unheld.project({ ...old, assistantMessageID: id("old"), attempt: 0, request: request([h.t.a, h.t.b, h.t.r]), sources: h.t.sources })
    assert.equal(unheld.getFrame(SESSION)!.counter.kind, "o200k", "the previous request bound o200k")
    const fresh = { ...old, model: h.t.f.model, apiModelID: h.t.f.apiModelID }
    const preparing = h.accounting.preRender(fresh)
    await h.inside
    const input = { ...fresh, assistantMessageID: id("switch"), attempt: 0, request: request([h.t.a, h.t.b, h.t.r]), sources: h.t.sources }
    past(input)
    const raced = await h.accounting.project(input), racedCounter = h.accounting.getFrame(SESSION)!.counter.kind
    assert.equal(h.t.slot.policy!.nextRequestEstimate?.currency, racedCounter, "the estimate's currency is this request's, not the live transaction's")
    h.release(); await preparing
    const reference = await noReadingReference(h.accounting, input)
    assert.equal(reference.frame.counter.kind, "bytelen", "this request's own counter")
    assert.equal(racedCounter, reference.frame.counter.kind)
    assert.ok(reference.answer.overTrigger)
    assert.deepEqual(raced, reference.answer, "the same final request must not hide overflow behind a previous model's counter")
})

for (const previous of [90_000, 1_000_000])
test(`survival F1: an unfinished preparation is counted against this request's window, not the previous one (${previous})`, async () => {
    const t = await setup({ tokens: usage(BIG) }, "x".repeat(BIG))
    const h = hold()
    const f = { ...t.f, model: { ...t.f.model, id: "new-model" as typeof t.f.model.id }, apiModelID: "new-model",
        capacity: { ...t.f.capacity, context: 100_000, input: 100_000, ceiling: 100_000 } }
    // Held before the preparation binds capacity: the population read for the new model's boundary.
    const context: ContextDomain = { ...t.fake.domain, view: async (...args) => {
        await h.pass(typeof args[1].boundary === "object" && args[1].boundary?.id === "new-model")
        return t.fake.domain.view(...args)
    } }
    const accounting = createIcmV2Accounting({ context, getSlot: () => t.slot, config: t.config, logger })
    await accounting.preRender({ ...t.f, capacity: { ...t.f.capacity, context: previous, input: previous, ceiling: previous } })
    h.arm()
    const preparing = accounting.preRender(f)
    await h.inside
    const input = { ...f, assistantMessageID: id("next"), attempt: 0, request: request([t.a, t.b, t.r]), sources: t.sources }
    past(input)
    const raced = await accounting.project(input), racedFrame = accounting.getFrame(SESSION)!
    h.release(); await preparing
    const reference = await noReadingReference(accounting, input)
    assert.equal(racedFrame.counter.kind, reference.frame.counter.kind, "the counter is unchanged: this isolates the window")
    // This request's own window: 100,000 less its reply-room reserve (CP-ctx-074 R-118; catalog output 10,000 plus
    // Core's 1% headroom 1,000), never the previous request's (90,000 would give 79,100; 1,000,000 would give 980,000).
    assert.equal(racedFrame.projection!.effectiveBoundary, 89_000)
    assert.deepEqual(raced, reference.answer)
})

test("survival control: with the same counter and window, the unfinished projection equals the settled no-reading one", async () => {
    const t = await setup({ tokens: usage(BIG) }, "x".repeat(BIG))
    const h = hold()
    const context: ContextDomain = { ...t.fake.domain, bodies: async (...args) => {
        await h.pass(!!args[1]?.includes(t.f.reading!.assistantMessageID))
        return t.fake.domain.bodies(...args)
    } }
    const accounting = createIcmV2Accounting({ context, getSlot: () => t.slot, config: t.config, logger })
    await accounting.preRender(t.f)
    const input = { ...t.f, assistantMessageID: id("next"), attempt: 0, request: request([t.a, t.b, t.r]), sources: t.sources }
    await accounting.project(input)
    h.arm()
    const preparing = accounting.preRender(t.f)
    await h.inside
    past(input)
    const raced = await accounting.project(input)
    h.release(); await preparing
    assert.deepEqual(raced, (await noReadingReference(accounting, input)).answer)
})

// F2: no consumer binds on a selection whose continuity evidence has not been read.
for (const raced of [false, true]) for (const disagree of [false, true])
test(`survival F2: ${raced ? "a projection" : "no projection"} during the continuity read, ${disagree ? "a foreign-model reading vetoes" : "an agreeing reading keeps"} the saved API identity`, async () => {
    const c = await continuity(disagree)
    if (raced) { await c.accounting.project(c.input) }
    c.release(); await c.preparing
    assert.equal(c.t.slot.policy!.ordinaryReadingIdentity?.apiModelId, disagree ? null : c.savedAPI,
        "the stored foreign-model reading vetoes saved API continuity, as v1's guard does")
})

test("survival F2: while the continuity read is held, policyFigure gives no figure, and the veto still stands", async () => {
    const c = await continuity(true)
    assert.equal(await c.accounting.policyFigure(SESSION, c.input.request), null)
    c.release(); await c.preparing
    assert.equal(c.t.slot.policy!.ordinaryReadingIdentity?.apiModelId, null)
    assert.notEqual(await c.accounting.policyFigure(SESSION, c.input.request), null, "control: established, it gives one")
})

/** A restored saved API binding whose restart continuity is still being established: the selected reading is published,
 * and the unscoped read of every stored reading (the guard's v1 domain) is held. */
async function continuity(disagree: boolean) {
    const t = await setup()
    await createReadingProvenanceHandler(new Map([[SESSION, t.slot.policy!]]))({ sessionID: SESSION,
        assistantMessageID: id("reading"), model: { ...t.f.model, api: { id: t.f.apiModelID } } })
    await t.accounting.preRender(t.f)
    const binding = t.slot.policy!.acceptedReadingBinding!, epoch = t.slot.policy!.ordinaryCounterEpoch!
    assert.ok(binding.identity.apiModelId)
    const stored = (name: string, modelID: string, created: number) => native(t.fake.drive.snapshot().clock + 1, name,
        [{ type: "text", text: "work" }], { model: { providerID: t.f.model.providerID, id: modelID },
            tokens: usage(9000), time: { created, completed: created + 1 } })
    t.fake.drive.append(stored("between", disagree ? "another-model" : t.f.model.id, 250))
    await t.fake.drive.prepared({ sessionID: SESSION, assistantMessageID: id("selected"), attempt: 0,
        revision: t.f.revision, boundary: t.f.model, request: request([]) })
    t.fake.drive.append(stored("selected", t.f.model.id, 300))
    t.fake.drive.reading({ assistantMessageID: id("selected"), tokens: usage(9000) })
    const reading = (await t.fake.domain.readings(SESSION, {})).find((r) => r.assistantMessageID === id("selected"))!
    assert.ok(reading)
    const fresh = createSessionState(); fresh.sessionId = SESSION
    assert.ok(await restoreAcceptedReadingBinding(fresh, binding, epoch, SESSION))
    t.slot.policy = fresh
    const h = hold()
    h.arm()
    const context: ContextDomain = { ...t.fake.domain, bodies: async (...args) => {
        await h.pass(args[1] === undefined)
        return t.fake.domain.bodies(...args)
    } }
    const accounting = createIcmV2Accounting({ context, getSlot: () => t.slot, config: t.config, logger })
    const f = { ...t.f, reading }
    const preparing = accounting.preRender(f)
    await h.inside
    const between = canonical("assistant", id("between"), [{ type: "text", text: "work" }])
    const selected = canonical("assistant", id("selected"), [{ type: "text", text: "work" }])
    const sources = new Map([...t.sources, [between, { row: id("between") }], [selected, { row: id("selected") }]] as any)
    const input = { ...f, assistantMessageID: id("next"), attempt: 0, request: request([t.a, t.b, t.r, between, selected]), sources } as any
    past(input)
    return { t, accounting, preparing, input, release: h.release, savedAPI: binding.identity.apiModelId }
}

// F3: the abandoned preparation's late completion keeps the estimate its own request's projection published.
for (const writer of ["none", "another writer"] as const)
test(`survival F3: completing after its request was projected, the preparation ${writer === "none" ? "keeps that projection's estimate" : "does not reinstate an estimate another writer replaced"}`, async () => {
    const h = await heldReading({ readingTokens: 10_000 })
    const preparing = h.accounting.preRender(h.t.f)
    await h.inside
    const tail = canonical("user", id("new-tail"), [{ type: "text", text: "x".repeat(BIG) }])
    const input = { ...h.input(), request: request([h.t.a, h.t.b, h.t.r, tail]) }
    past(input)
    const projected = await h.accounting.project(input)
    const policy = h.t.slot.policy!
    assert.equal(policy.nextRequestEstimate?.count, projected.figure)
    if (writer === "another writer") policy.nextRequestEstimate = { ...policy.nextRequestEstimate! }
    h.release(); await preparing
    if (writer === "none") {
        assert.equal(policy.nextRequestEstimate?.count, projected.figure, "the final request's growth is kept")
        assert.equal(getCapacityFigure(policy)?.count, projected.figure)
        assert.equal(h.accounting.getFrame(SESSION)!.figure, projected.figure)
    } else assert.equal(policy.nextRequestEstimate, null, "a later count supersedes an estimate this projection did not publish")
})

// F4: a projection whose preparation was replaced while it waited writes nothing. Under fix4 it is
// answered whole as sent (never thrown into Core), still without touching the replacement.
test("survival F4: a projection whose preparation was replaced while it waited answers whole without touching the replacement", async () => {
    const h = await heldReading()
    const oldPreparation = Promise.resolve(h.accounting.preRender(h.t.f))
    const preparationRefusal = assert.rejects(oldPreparation, /superseded/)
    await h.inside
    const oldInput = { ...h.input(), assistantMessageID: id("old") }
    markIcmHookStart(oldInput, performance.now() + 60_000) // waits until its preparation ends
    const projectRefusal = Promise.resolve(h.accounting.project(oldInput)).then((late) =>
        assert.ok(late.figure > 0, "the superseded projection is counted whole, never 0 or a throw"))
    await new Promise((resolve) => setTimeout(resolve, 10))
    await h.accounting.preRender(h.t.f)
    const replacement = await h.accounting.project({ ...oldInput, assistantMessageID: id("replacement") })
    const frame = h.accounting.getFrame(SESSION), before = snapshot(h.t.slot.policy)
    h.release(); await preparationRefusal; await projectRefusal
    assert.equal(h.accounting.getFrame(SESSION), frame)
    assert.equal(h.t.slot.policy!.nextRequestEstimate?.count, replacement.figure)
    assert.equal(snapshot(h.t.slot.policy), before, "the replacement's policy is untouched")
})

const snapshot = (value: unknown) => JSON.stringify(value, (key, item) => key === "ordinaryCounters" ? undefined :
    item instanceof Map ? [...item] : item instanceof Set ? [...item] : item)

// Every consumer of an unestablished preparation counts the complete view: the floor's own valuation included.
const effects: RecordApplicationValuation["effects"] = { representation: "bound-real", totalDelta: 0, preAnchorDelta: 0,
    postAnchorDelta: 0, credit: 0, perIntentSummaryAfter: new Map(), perIntentSiblingDelta: new Map() }
test("survival: the floor's valuation of an unestablished preparation is a complete view, whether or not its selection is published", async () => {
    const after: Record<string, number | undefined> = {}
    for (const where of ["reading", "dependencies"] as const) {
        const t = await setup({}, "source ".repeat(4000))
        const capacity = { ...t.f.capacity, input: 100_000, ceiling: 100_000, context: 100_000 }
        const h = hold()
        // The counter registry is frozen; a copy whose dependency preparation (after the selection is published) can be held.
        const registry: any = t.slot.policy!.ordinaryCounters
        t.slot.policy!.ordinaryCounters = { ...registry, prepareFor: async (identity: any) => {
            await h.pass(where === "dependencies")
            return registry.prepareFor(identity)
        } }
        const context: ContextDomain = { ...t.fake.domain, bodies: async (...args) => {
            await h.pass(where === "reading" && !!args[1]?.includes(t.f.reading!.assistantMessageID))
            return t.fake.domain.bodies(...args)
        } }
        const accounting = createIcmV2Accounting({ context, getSlot: () => t.slot, config: t.config, logger })
        // The previous request bound another model's counter: a stale live base would show.
        const old = { ...t.f, model: { providerID: "openai", id: "gpt-5" } as any, apiModelID: "gpt-5", capacity }
        await accounting.preRender(old)
        await accounting.project({ ...old, assistantMessageID: id("old"), attempt: 0, request: request([t.a, t.b, t.r]), sources: t.sources })
        h.arm()
        const fresh = { ...t.f, capacity }, preparing = accounting.preRender(fresh)
        await h.inside
        const input = { ...fresh, assistantMessageID: id("next"), attempt: 0, request: request([t.a, t.b, t.r]), sources: t.sources }
        past(input)
        await accounting.project(input)
        const current = await readPolicyView(t.fake.domain, SESSION, t.slot, t.config, logger)
        const graph = structuredClone(t.slot.policy!.outputAuthority)
        graph.outputs.revisions.call_body = { renderFrom: 0, revisions: [{ source: "extract-distill",
            representation: { kind: "extract-distill", text: "small replacement" }, commit: { kind: "legacy-unanchored" } }] } as any
        await accounting.valueFloorApplication({ basis: current.basis, finished: { graph, regions: t.slot.policy!.manage.regionRevisions,
            state: t.slot.ownerState }, effects, counter: accounting.getFrame(SESSION)!.counter, beforeInputs: [], afterInputs: [] },
            (observation) => { after[where] = observation.figure })
        h.release(); await preparing
    }
    assert.ok(after.reading !== undefined && after.reading > 0, JSON.stringify(after))
    assert.equal(after.dependencies, after.reading, "a published but unestablished selection must not anchor the floor's after-figure")
})

// R-88's rule for the complete view it counts: raw bytes already in the request owe no restoration debt. The fixture is
// host-v2-accounting-kernel.test.ts's real omit/retire (R88 full-view quote), with an admitted current reading.
test("survival: an unestablished preparation's quote owes no restoration debt; once established, the same reading owes it", async () => {
    const t = await setup({}, "current raw evidence ".repeat(1600), { path: "source" }, [], "read", {})
    const head = (await t.fake.domain.view(SESSION, { presented: false })).revision
    const omitted = await t.fake.domain.commit(SESSION, { base: head, author: { kind: "operator" },
        records: [{ id: "r88_omit", kind: "omit", intervals: [{ lo: 1, hi: 1 }] }] })
    assert.ok(omitted.ok, JSON.stringify(omitted))
    await t.fake.drive.retire(["r88_omit"])
    const f = { ...t.f, revision: (await t.fake.domain.view(SESSION, { presented: false })).revision }
    const h = hold()
    const context: ContextDomain = { ...t.fake.domain, bodies: async (...args) => {
        await h.pass(!!args[1]?.includes(t.f.reading!.assistantMessageID))
        return t.fake.domain.bodies(...args)
    } }
    const accounting = createIcmV2Accounting({ context, getSlot: () => t.slot, config: t.config, logger })
    const input = { ...f, assistantMessageID: id("next"), attempt: 0, request: request([t.a, t.b, t.r]), sources: t.sources }
    h.arm()
    const preparing = accounting.preRender(f)
    await h.inside
    past(input)
    await accounting.project(input)
    const unfinished = await accounting.quote(t.slot, accounting.getFrame(SESSION)!.counter, 10_000)
    assert.ok(unfinished)
    const owedUnfinished = unfinished.restoration(unfinished.view.messages)
    h.release(); await preparing
    await accounting.preRender(f); await accounting.project(input)
    const frame = accounting.getFrame(SESSION)!, established = await accounting.quote(t.slot, frame.counter, 10_000)
    assert.ok(established)
    assert.equal(pendingRestorations(t.slot.accounting!, frame.reading).length, 1, "a genuine retirement is pending")
    assert.ok(established.restoration(established.view.messages) > 0, "control: the established, admitted reading owes the exposed bytes")
    assert.equal(owedUnfinished, 0)
})

test("survival native: the floor withholds during an unfinished preparation, and the next request credits that relief as an unheld run does", async () => {
    const runs: Record<string, { selected: number; pre: number; after: number }> = {}
    for (const held of [false, true]) {
        const h = await createA3Fixture({ budgets: { preRender: 50, project: 100 } })
        let release: () => void = () => {}
        try {
            h.config.contextAwareness.overflowProtection.safetyMargin = 8000
            h.config.contextAwareness.overflowProtection.operationalRoom = 12000
            h.window(12000)
            await h.floor(await h.prepare("msg_seed"))
            await h.prepare("msg_seed")
            const reading = (await h.reading())!.assistantMessageID, original = h.core.domain.bodies
            let armed = held
            const gate = new Promise<void>((resolve) => { release = resolve })
            Object.assign(h.core.domain, { bodies: async (...args: Parameters<typeof original>) => {
                if (armed && args[1]?.includes(reading)) { armed = false; await gate }
                return original(...args)
            } })
            const safety = setTimeout(() => release(), 3_000)
            const raced = await h.prepare("msg_raced")
            assert.equal(raced.projection.overTrigger, true)
            const outcome = await h.floor(raced)
            const stillHeld = held && !armed
            release(); clearTimeout(safety)
            if (held) assert.ok(stillHeld, "the floor ran while the preparation still held its reading read")
            assert.equal(outcome.floor.accepted, "commit")
            const batch = h.entry().floor!.offers[0].batches.find((offer: any) => offer.name === "commit")!
            await new Promise((resolve) => setTimeout(resolve, 50))
            runs[String(held)] = { selected: batch.census!.selectedCount, pre: (batch.batch.delta as any).pre,
                after: (await h.prepare("msg_raced")).projection.figure }
        } finally { release(); await h.close() }
    }
    assert.ok(runs.true.selected > 0)
    assert.deepEqual(runs.true, runs.false, JSON.stringify(runs))
})

test("survival control: an unknown window still has no overflow trigger while the reading is held", async () => {
    const h = await heldReading()
    const f = { ...h.t.f, capacity: { ...h.t.f.capacity, input: 0, context: 0, ceiling: 0 } }
    const preparing = h.accounting.preRender(f)
    await h.inside
    const input = { ...h.input(), capacity: f.capacity }
    past(input)
    const answer = await h.accounting.project(input)
    const frame = h.accounting.getFrame(SESSION)!
    h.release(); await preparing
    assert.ok(answer.figure > 0)
    assert.equal(frame.projection!.triggerThreshold, Infinity)
    assert.equal(answer.overTrigger, false)
    assert.equal(h.t.slot.policy!.modelInputLimit, undefined)
    assert.equal(h.t.slot.policy!.modelContextLimit, undefined)
})

test("survival control: a settled preparation with unusable reading evidence keeps the old zero answer", async () => {
    const t = await setup()
    const context: ContextDomain = { ...t.fake.domain, bodies: async (...args) =>
        args[1]?.includes(t.f.reading!.assistantMessageID) ? [] : t.fake.domain.bodies(...args) }
    const accounting = createIcmV2Accounting({ context, getSlot: () => t.slot, config: t.config, logger })
    await accounting.preRender(t.f)
    assert.deepEqual(await accounting.project({ ...t.f, assistantMessageID: id("next"), attempt: 0,
        request: request([t.a, t.b, t.r]), sources: t.sources }), { figure: 0, overTrigger: false })
})
