/**
 * Reasoning-only readings (Director msg6639, defect B; trace outer b6f2549). ICM's render-time figure counts the
 * context event's messages, which carry no row labels yet (Core appends them after the hook, llm.ts appendLabels).
 * A reply that ended its turn on reasoning alone (finish stop, no text, no tool call) then had nothing the anchor rule
 * accepted, so the reading was present but unanchored and ICM 88218dd0 counted reading base + whole view: the
 * first-of-turn status, threshold directives, capacity-phase entry and overflowPending read about 2x. The sent request
 * anchored, because Core's label is text there.
 *
 * The rule under test: a reading whose reasoning Core sends anchors on its own unit, in the render view as in the
 * sent one, so the render figure is the request's own figure on the reading's base. Units Core never sends (empty,
 * blank text, reasoning with neither text nor metadata) still do not anchor, and are counted whole (anchor-absent).
 *
 * Fixtures: tests/instruments/icm3-accounting-fixture.ts (C0 fake) and the A3 fixture (Core's own conversion and
 * labels); synthetic rows only.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { setup, canonical, id, usage } from "./instruments/icm3-accounting-fixture"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { getCapacityFigure } from "../lib/state/context-count"
import { applicationCountingView } from "../lib/host/v2/application-accounting"
import { createA3Fixture } from "./host-v2-a3-phaseb-fixture"

const D = 100_000 // the reading's usage (input 99,999 + output 1): above the whole view, so base, whole and both differ
const BODY = "primary recoverable evidence ".repeat(1_500)
const THINKING = [{ type: "reasoning", text: "Weighing the evidence before the next step." }]

/** The render figure (unlabelled, no sources) and the sent request's figure of the same request, plus R-88's whole
 * count of it as the double-count discriminator. */
async function figures(content: any[], stored: any[] = content) {
    const t = await setup({ content: stored, finish: "stop", tokens: usage(D - 1) }, BODY)
    const r = canonical("assistant", id("reading"), content)
    const user = canonical("user", "msg_turn", [{ type: "text", text: "And the next question." }])
    const render = await t.accounting.policyFigure(SESSION, { messages: [t.a, t.b, r, user],
        system: [{ type: "text", text: "header" }], tools: [] } as any)
    const status = getCapacityFigure(t.slot.policy!)?.count
    const sources = new Map(t.sources); sources.set(r, { row: id("reading") }); sources.set(user, { row: "msg_turn" } as any)
    const sent = await t.project([t.a, t.b, r, user], sources)
    const view = t.accounting.request(t.slot)!.view!
    const o = await setup({ content: stored, finish: "stop", tokens: usage(D - 1) }, BODY, { path: "a" }, [], "read", { beforeEnrollment: true })
    const whole = (await o.project([o.a, o.b, r, user], sources)).figure
    return { render, status, sent: sent.figure, anchored: view.messages[view.anchorIndex]?.info.id === id("reading"), whole }
}

test("B: after a reasoning-only reply, the next turn's render figure stands on the reading's base, not base + whole view", async () => {
    const f = await figures(THINKING)
    assert.ok(f.whole > 2_000, `PREMISE: the view is large enough to discriminate (${f.whole})`)
    assert.equal(f.anchored, true, "the sent request anchors on the reading")
    assert.ok(f.render! >= D, `the provider base is used (${f.render})`)
    assert.ok(f.render! - D < f.whole / 2, `not on top of the whole view (${f.render} vs base ${D} + whole ${f.whole})`)
    assert.equal(f.render, f.sent, "the render figure is the sent request's own figure")
    assert.equal(f.status, f.render, "and it is the status figure")
})

test("control: a reasoning-plus-text reply is anchored as before, render equal to sent", async () => {
    const f = await figures([...THINKING, { type: "text", text: "answer" }])
    assert.equal(f.anchored, true)
    assert.ok(f.render! >= D && f.render! - D < f.whole / 2, `anchored on the base (${f.render})`)
    assert.equal(f.render, f.sent)
    assert.equal(f.status, f.render)
})

test("a reasoning part Core would not send does not anchor: counted whole, never base + whole view", async () => {
    const f = await figures([{ type: "reasoning", text: "" }])
    assert.equal(f.anchored, false)
    assert.ok(f.render! < D, `counted whole, no base (${f.render})`)
    assert.equal(f.render, f.whole, "exactly R-88's whole count")
    assert.equal(f.sent, f.whole)
})

test("signed or encrypted reasoning with no readable text is sent, so it anchors", async () => {
    for (const metadata of [{ anthropic: { signature: "sig" } }, { openai: { reasoningEncryptedContent: "SECRET" } }]) {
        // Stored rows keep provider state as `native`; Core's canonical request carries it as providerMetadata.
        const f = await figures([{ type: "reasoning", text: "", providerMetadata: metadata }], [{ type: "reasoning", text: "" }])
        assert.equal(f.anchored, true, JSON.stringify(metadata))
        assert.ok(f.render! >= D && f.render! - D < f.whole / 2, `${JSON.stringify(metadata)}: ${f.render}`)
        assert.equal(f.render, f.sent)
    }
})

test("application view without a request frame: R anchors on reasoning Core keeps, not on reasoning it drops", () => {
    const row = (dropped: boolean) => ({ info: { id: "msg_r", role: "assistant", time: { created: 2 } },
        parts: [{ id: "msg_r#0", type: "reasoning", text: "thinking" }], host: { row: { id: "msg_r", type: "assistant", reasoningDropped: dropped } } }) as any
    const user = { info: { id: "msg_u", role: "user", time: { created: 1 } }, parts: [{ id: "msg_u#0", type: "text", text: "q" }] } as any
    const reading = { assistantMessageID: "msg_r" } as any
    assert.equal(applicationCountingView(undefined, [], [user, row(false)], false, reading).anchorIndex, 1)
    assert.equal(applicationCountingView(undefined, [], [user, row(true)], false, reading).anchorIndex, -1)
    const blank = { ...row(false), parts: [{ id: "msg_r#0", type: "reasoning", text: "" }] }
    assert.equal(applicationCountingView(undefined, [], [user, blank], false, reading).anchorIndex, -1)
})

/** B end to end: Core's own conversion, its labels after the hook, the render's early figure read where the status
 * line is written (after the context hook, before project). */
for (const [name, content] of [
    ["B (A3)", THINKING],
    ["control (A3)", [...THINKING, { type: "text", text: "Here is the answer." }]],
] as const)
test(`${name}: the next turn's early figure is the sent request's figure`, async () => {
    const h = await createA3Fixture()
    try {
        await h.prepare("msg_think")
        await h.complete("msg_think", 50_000, content as any[], { finish: "stop" })
        h.append({ id: "msg_turn", type: "user", text: "And the next question." })
        let early: number | undefined
        const step = await h.prepare("msg_next", 0, { mutate: () => { early = h.state().nextRequestEstimate?.count } })
        const frame = h.services.accounting.getFrame(h.sid)!
        assert.equal(frame.view.messages[frame.view.anchorIndex]?.info.id, "msg_think", "PREMISE: the sent request anchors on the reply")
        assert.ok(step.projection.figure >= 50_000)
        assert.ok(early! >= 50_000, `${name}: the early figure stands on the reading's base (${early})`)
        // Core's row labels are appended after the render, so the sent request carries a few more tokens.
        assert.ok(Math.abs(step.projection.figure - early!) <= 64, `${name}: early ${early} vs sent ${step.projection.figure}`)
    } finally { await h.close() }
})
