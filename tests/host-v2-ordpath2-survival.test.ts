// ordpath2 survival (context-management:2552): Core stops waiting for preRender at its 50 ms budget and
// calls project. If this request's preparation is still inside its reading read (accounting.ts
// readAccountingReading), project must not answer a figure that hides overflow while the window is known.
import assert from "node:assert/strict"
import { test } from "node:test"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { createIcmV2Accounting } from "../lib/host/v2/accounting"
import { ICM_HOOK_BUDGETS, type ContextDomain } from "../lib/host/v2/owner-contract"
import { ICM_HOOK_WAIT_SHARE, icmHookWaitRemaining, markIcmHookStart } from "../lib/host/v2/state-commit"
import { setup, logger, id, usage, request } from "./instruments/icm3-accounting-fixture"
import { createA3Fixture } from "./host-v2-a3-phaseb-fixture"

const BIG = 120_000

/** A session whose request is genuinely over the trigger, and an accounting instance whose reading read
 * can be held inside preRender, as when Core has stopped waiting for it. */
async function heldReading(options: { readingTokens?: number } = {}) {
    const t = await setup({ tokens: usage(options.readingTokens ?? BIG) }, "x".repeat(BIG))
    let release!: () => void, entered!: () => void, armed = true
    const gate = new Promise<void>((resolve) => { release = resolve })
    const inside = new Promise<void>((resolve) => { entered = resolve })
    const context: ContextDomain = { ...t.fake.domain, bodies: async (...args) => {
        if (armed && args[1]?.includes(t.f.reading!.assistantMessageID)) { armed = false; entered(); await gate }
        return t.fake.domain.bodies(...args)
    } }
    const accounting = createIcmV2Accounting({ context, getSlot: () => t.slot, config: t.config, logger })
    const input = () => ({ ...t.f, assistantMessageID: id("next"), attempt: 0, request: request([t.a, t.b, t.r]), sources: t.sources })
    return { t, accounting, release, inside, input }
}

test("survival: inside the waiting share, project waits for the preparation and answers its settled figure", async () => {
    const h = await heldReading()
    const preparing = h.accounting.preRender(h.t.f)
    await h.inside
    const input = h.input()
    markIcmHookStart(input, performance.now() + 60_000) // the share cannot expire before the release below
    let answered = false
    const raced = h.accounting.project(input).then((answer) => { answered = true; return answer })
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
    markIcmHookStart(input, performance.now() - 60) // the owner hook already spent more than its share
    // Returns while the reading read is still held: an unbounded wait would never resolve before the release.
    const raced = await h.accounting.project(input)
    h.release(); await preparing
    // Reference: the same request, prepared with no reading (R-54/R-88's complete-view walk).
    const r = await setup({ tokens: usage(BIG) }, "x".repeat(BIG))
    await r.accounting.preRender({ ...r.f, reading: undefined })
    const reference = await r.accounting.project({ ...r.f, reading: undefined, assistantMessageID: id("next"), attempt: 0,
        request: request([r.a, r.b, r.r]), sources: r.sources })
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

test("survival native: Core's fake abandons a preRender held past 50 ms; the owner's project still sees the overflow", async () => {
    const h = await createA3Fixture({ budgets: { preRender: 50 } })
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
    console.log(`raced=${JSON.stringify(raced)} settled=${JSON.stringify(settled)}`)
    assert.equal(settled.overTrigger, true, "the request is over the trigger")
    assert.equal(raced.overTrigger, true, `a held reading read must not hide overflow (raced figure ${raced.figure})`)
})
