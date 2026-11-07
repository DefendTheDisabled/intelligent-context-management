/**
 * Cost fix D3 B4 (design section 11.2, review af8ab6ef/ff3edd5f): the floor applies a staged queue (tier zero)
 * only on a frame whose own preparation was established with its reading selected. On any other frame it keeps
 * the queue and withholds, with no wait. The ordinary-path lane found the hazard: a tier-zero install on a frame
 * whose preparation had not read its reading has no removal-guard baseline and overstated the next figure.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { createIcmV2Accounting } from "../lib/host/v2/accounting"
import type { ContextDomain } from "../lib/host/v2/owner-contract"
import { markIcmHookStart } from "../lib/host/v2/state-commit"
import { setup, logger, id, usage, request } from "./instruments/icm3-accounting-fixture"
import { createA3Fixture, tool } from "./host-v2-a3-phaseb-fixture"

const BIG = 120_000

test("B4: accounting marks a frame qualified only when its own preparation is established with a reading", async () => {
    // Established with a reading: qualified.
    const t = await setup({ tokens: usage(BIG) }, "x".repeat(BIG))
    const input = { ...t.f, assistantMessageID: id("next"), attempt: 0, request: request([t.a, t.b, t.r]), sources: t.sources }
    await t.accounting.preRender(t.f)
    await t.accounting.project(input)
    assert.equal(t.accounting.getFrame(SESSION)?.queueQualified, true)
    // Prepared with no reading: never qualified.
    await t.accounting.preRender({ ...t.f, reading: undefined })
    await t.accounting.project({ ...input, attempt: 1, reading: undefined })
    assert.equal(t.accounting.getFrame(SESSION)?.queueQualified, false)
    // Unestablished: project ran past its share while the preparation still read its reading.
    const u = await setup({ tokens: usage(BIG) }, "x".repeat(BIG))
    let release!: () => void, entered!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve }), inside = new Promise<void>((resolve) => { entered = resolve })
    let armed = true
    const context: ContextDomain = { ...u.fake.domain, bodies: async (...args) => {
        if (armed && args[1]?.includes(u.f.reading!.assistantMessageID)) { armed = false; entered(); await gate }
        return u.fake.domain.bodies(...args)
    } }
    const accounting = createIcmV2Accounting({ context, getSlot: () => u.slot, config: u.config, logger })
    const preparing = accounting.preRender(u.f)
    await inside
    const raced = { ...u.f, assistantMessageID: id("next"), attempt: 0, request: request([u.a, u.b, u.r]), sources: u.sources }
    markIcmHookStart(raced, performance.now() - 60) // the owner hook already spent its waiting share
    await accounting.project(raced)
    assert.equal(accounting.getFrame(SESSION)?.queueQualified, false, "an unestablished frame is not qualified")
    release(); await preparing
})

/** A staged queue over a request that needs the floor. `hold` keeps this request's reading read open, so its
 * preparation is not established when Core (budgets 50/100 ms) stops waiting and calls project and the floor. */
async function floorWithQueue(hold: boolean, supersede = false) {
    // `supersede`: the qualified frame is replaced by a newer preparation of the request whose reading read is held,
    // so the frame the floor actually plans from is unqualified (recheck 74e59741 section 3).
    const h = await createA3Fixture({ carrier: "allow", budgets: { preRender: 50, project: 100 },
        model: { providerID: "openai", id: "gpt-6.1-sol" } as any })
    await h.prepare("msg_b4_warm")
    const state = h.state()
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.managementPhaseShown = true
    state.managementPhaseActiveLastStep = true
    state.phaseReason = "optimization-checkpoint"
    await h.stage("Evidence retained as a compact summary.")
    const queue = [...state.stagedOps]
    await h.complete("msg_b4_large", undefined, [tool("call_recovery", "recoverable output ".repeat(40000))])
    h.window(40000)
    const reading = (await h.reading())!.assistantMessageID, original = h.core.domain.bodies
    let held = false, release = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const install = () => Object.assign(h.core.domain, { bodies: async (...args: Parameters<typeof original>) => {
        if (!held && args[1]?.includes(reading)) { held = true; await gate }
        return original(...args)
    } })
    if (hold) install()
    const safety = setTimeout(release, 2_000) // never deadlock the fixture
    const before = await h.prepare("msg_b4_floor", 0, { finish: false })
    const heldAtProject = held
    // Recheck 74e59741 section 3: a newer preparation replaces this frame before its floor runs.
    let newer: Awaited<ReturnType<typeof h.prepare>> | undefined
    if (supersede) { install(); newer = await h.prepare("msg_b4_floor", 1, { promote: false, finish: false }) }
    const outcome = await h.floor(before)
    release(); clearTimeout(safety)
    if (hold) Object.assign(h.core.domain, { bodies: original })
    // The floor's products are adopted by the next preparation (own-ID/author/delta proof), as in production.
    const after = await h.prepare("msg_b4_floor", 0, { promote: false, finish: false })
    return { h, state, queue, before, outcome, heldAtProject, after, newer, heldNewer: held }
}

test("B4: on a qualified frame the floor applies the staged queue (calibration)", async () => {
    const c = await floorWithQueue(false)
    try {
        assert.equal(c.before.projection.overTrigger, true)
        assert.equal(c.state.stagedOps.length, 0, `tier zero consumed the queue: ${JSON.stringify(c.outcome)}`)
        assert.ok(c.h.logs.some((log) => log.message === "Overflow queue-execution applied"))
        assert.ok(!c.h.logs.some((log) => log.message.startsWith("Overflow queue auto-apply deferred")))
    } finally { await c.h.close() }
})

test("B4: on a frame whose preparation has not read its reading, the floor keeps the queue and withholds, with no wait", async () => {
    const c = await floorWithQueue(true)
    try {
        assert.ok(c.heldAtProject, "project ran while the preparation still held its reading read")
        assert.equal(c.before.projection.overTrigger, true, "the request still sees its overflow (survival)")
        assert.equal(c.state.stagedOps.length, c.queue.length, "the queue is retained whole")
        c.queue.forEach((op, index) => assert.equal(c.state.stagedOps[index], op))
        assert.ok(!c.h.logs.some((log) => log.message === "Overflow queue-execution applied"), "no tier-zero install")
        assert.ok(c.h.logs.some((log) => log.message.startsWith("Overflow queue auto-apply deferred")))
        assert.ok(c.state.overflowWithheldCallIds.has("call_recovery"), `the floor withholds instead: ${JSON.stringify(c.outcome)}`)
        assert.equal(c.state.contextAwareness.managementPhaseActive, true, "the phase stays open with its retained queue (R-91)")
        // The next request's figure is counted on its own settled preparation: sendable, and not inflated by an
        // installation that had no baseline (the 12,796 vs 6,229 case).
        assert.ok(c.after.projection.figure < c.before.projection.figure)
        assert.ok(c.after.projection.figure <= 40000, `after figure ${c.after.projection.figure}`)
    } finally { await c.h.close() }
})

test("B4: a qualified frame superseded by an unqualified preparation does not apply the queue (recheck control)", async () => {
    const c = await floorWithQueue(false, true)
    try {
        assert.equal(c.before.projection.overTrigger, true)
        assert.ok(c.heldNewer, "the newer preparation held its reading read")
        assert.ok(c.h.logs.some((log) => log.message.startsWith("Overflow queue auto-apply deferred")), "the floor plans from the newer, unqualified frame")
        assert.ok(!c.h.logs.some((log) => log.message === "Overflow queue-execution applied"), `no tier zero from a superseded frame: ${JSON.stringify(c.outcome)}`)
        assert.equal(c.state.stagedOps.length, c.queue.length, "the queue is retained whole")
    } finally { await c.h.close() }
})