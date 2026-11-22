/**
 * Reasoning-only readings (Director msg6639, defect B; trace outer b6f2549). ICM's render-time figure counts the
 * context event's messages, which carry no row labels yet (Core appends them after the hook: identity.ts `apply`).
 * A reply that ended its turn on reasoning alone (finish stop, no text, no tool call) then had nothing the anchor rule
 * accepted, so the reading was present but unanchored and ICM 88218dd0 counted reading base + whole view: the
 * first-of-turn status, threshold notices, capacity-phase entry and overflowPending read about 2x. The sent request
 * anchored, because Core's trailing label is text there.
 *
 * The rule under test: in the render view, under a label template that emits, the reading's own row anchors, because
 * Core will label it (labels.ts `plan`: a trailing label for an assistant with no tool call that is converted, or its
 * empty placeholder), so the sent request holds it at least as that label. The reasoning itself is NOT the evidence:
 * a provider adapter can drop it (an unsigned Claude thinking block after a model switch; a Responses item with no
 * encrypted content), so with labels off a reasoning-only reading is still counted whole (82d8a2d6's rule), and the
 * transport view anchors only on what it carries. Round-4 review: outer 09c1738f.
 *
 * Fixtures: tests/instruments/icm3-accounting-fixture.ts (C0 fake) and the A3 fixture (Core's own conversion and
 * labels); synthetic rows only.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { setup, canonical, id, usage, request } from "./instruments/icm3-accounting-fixture"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { getCapacityFigure } from "../lib/state/context-count"
import { observeAccountingTemplate } from "../lib/host/v2/accounting-facts"
import { icmLabelTemplate } from "../lib/host/v2/labels"
import { createA3Fixture } from "./host-v2-a3-phaseb-fixture"

const D = 100_000 // the reading's usage (input 99,999 + output 1): above the whole view, so base, whole and both differ
const BODY = "primary recoverable evidence ".repeat(1_500)
const THINKING = [{ type: "reasoning", text: "Weighing the evidence before the next step." }]
const LABEL = 32 // the row label Core appends to the sent request's R, which the render copy does not carry yet
const A3_BASE = 150_000 // the A3 reply's usage: above that fixture's whole request (~56K), so the arithmetics separate

type Labels = "on" | "off" | "none"
async function session(stored: any[], labels: Labels, history: { beforeEnrollment?: true } = {}, base = D) {
    const t = await setup({ content: stored, finish: "stop", tokens: usage(base - 1) }, BODY, { path: "a" }, [], "read", history)
    const template = icmLabelTemplate(t.config)
    if (labels !== "none") observeAccountingTemplate(t.slot.accounting!, { ...template, emit: labels === "on" }, t.f.revision)
    const suffix = template.separator + template.open + template.prefix + "2".padStart(template.minDigits, "0") + template.close
    return { t, suffix }
}

/** The render figure (unlabelled, no sources), the status it publishes, the sent request's figure (R labelled by Core
 * when labels are on) and R-88's whole count of the same render request as the double-count discriminator. */
async function figures(content: any[], labels: Labels, options: { sentLabel?: boolean; after?: boolean; stored?: any[] } = {}) {
    const stored = options.stored ?? content
    const { t, suffix } = await session(stored, labels)
    const r = canonical("assistant", id("reading"), content)
    const user = canonical("user", "msg_turn", [{ type: "text", text: "And the next question." }])
    const tail = options.after === false ? [] : [user]
    const render = await t.accounting.policyFigure(SESSION, request([t.a, t.b, r, ...tail]))
    const status = getCapacityFigure(t.slot.policy!)?.count
    const labelled = options.sentLabel ?? labels === "on"
    const sentR = labelled ? canonical("assistant", id("reading"), [...content, { type: "text", text: suffix }]) : r
    const sources = new Map(t.sources); sources.set(sentR, { row: id("reading") }); sources.set(user, { row: "msg_turn" } as any)
    const sent = (await t.project([t.a, t.b, sentR, ...tail], sources)).figure
    const view = t.accounting.request(t.slot)!.view!
    const o = (await session(stored, labels, { beforeEnrollment: true })).t
    const whole = (await o.project([o.a, o.b, r, ...tail], sources)).figure
    return { render: render!, status, sent, sentAnchored: view.messages[view.anchorIndex]?.info.id === id("reading"), whole }
}
const onBase = (figure: number, whole: number) => figure >= D && figure - D < whole / 2

test("B: labels on, after a reasoning-only reply the next turn's render figure stands on the reading's base", async () => {
    const f = await figures(THINKING, "on")
    assert.ok(f.whole > 2_000, `PREMISE: the view is large enough to discriminate (${f.whole})`)
    assert.equal(f.sentAnchored, true, "PREMISE: the sent request anchors on R's label")
    assert.ok(onBase(f.render, f.whole), `on the base, not base + whole view, nor the whole count (${f.render}; whole ${f.whole})`)
    assert.ok(f.sent - f.render >= 0 && f.sent - f.render <= LABEL, `the sent figure adds only R's label (${f.render} -> ${f.sent})`)
    assert.equal(f.status, f.render, "and it is the status figure")
})

test("B: a reply that converted to Core's empty placeholder anchors on the label Core will give it", async () => {
    const f = await figures([], "on")
    assert.equal(f.sentAnchored, true)
    assert.ok(onBase(f.render, f.whole), `${f.render}`)
    assert.ok(f.sent - f.render >= 0 && f.sent - f.render <= LABEL)
})

test("a placeholder with nothing after it is stripped by Core, so it does not anchor: counted whole", async () => {
    const { t } = await session([], "on")
    const r = canonical("assistant", id("reading"), [])
    const render = await t.accounting.policyFigure(SESSION, request([t.a, t.b, r]))
    const o = (await session([], "on", { beforeEnrollment: true })).t
    const whole = (await o.project([o.a, o.b, r], new Map([...o.sources, [r, { row: id("reading") }]]))).figure
    assert.ok(render! < D, `no base (${render})`)
    assert.equal(render, whole)
})

// Round-5 review (outer c4aa723a): Core labels the LAST message it converts from a row. A resumed snapshot's
// recovery notice is an idless user message Core emits from the reply's own row, so the label lands on it and the
// sent request does not anchor on R. The render view cannot see sources, so an idless user message right after R
// leaves the recipient unestablished: counted whole, in both views.
test("a recovery notice from the same reply takes its label: R does not anchor on it, counted whole", async () => {
    const { t, suffix } = await session(THINKING, "on")
    const r = canonical("assistant", id("reading"), THINKING)
    const recovery = canonical("user", undefined, [{ type: "text", text: "recovered snapshot" }])
    const user = canonical("user", "msg_turn", [{ type: "text", text: "And the next question." }])
    const render = await t.accounting.policyFigure(SESSION, request([t.a, t.b, r, recovery, user]))
    const labelledRecovery = canonical("user", undefined, [{ type: "text", text: "recovered snapshot" + suffix }])
    const sources = new Map(t.sources); sources.set(r, { row: id("reading") }); sources.set(labelledRecovery, { row: id("reading") })
    sources.set(user, { row: "msg_turn" } as any)
    const sent = (await t.project([t.a, t.b, r, labelledRecovery, user], sources)).figure
    const view = t.accounting.request(t.slot)!.view!
    assert.equal(view.anchorIndex, -1, "PREMISE: the sent request does not anchor on R (its label is on the recovery)")
    const o = (await session(THINKING, "on", { beforeEnrollment: true })).t
    const whole = (await o.project([o.a, o.b, r, recovery, user], sources)).figure
    assert.ok(render! < D, `no base (${render})`)
    assert.equal(render, whole, "exactly R-88's whole count")
    assert.ok(sent - render! >= 0 && sent - render! <= LABEL, `${render} -> ${sent}`)
    // Control: the same render without the recovery notice anchors on R's label.
    const plain = await t.accounting.policyFigure(SESSION, request([t.a, t.b, r, user]))
    assert.ok(plain! >= D, `${plain}`)
})

// Round-6 review (outer cda275e0): an EARLIER peer context hook that replaces R with a same-ID copy (or edits the
// recovery notice's identity) leaves R unlabelled, which this hook cannot see: the early figure anchors on the reading
// while the sent request is counted whole. No such co-tenant is installed (CP-ctx-074 2.8). This is a control, not a
// bound: with a matched, unchanged prefix and matching arithmetic (the reading measured exactly what precedes R, no
// HOLD, media or replay difference) the two differ by R's own part. Round 7 (outer 6ed397ed) shows a changed current
// prefix, media, reasoning replay or a HOLD can make them differ by much more; that residual needs such a peer hook.
test("matched-prefix control: if R's label is lost after the render, an unchanged prefix differs only by R's own part", async (context) => {
    const r = canonical("assistant", id("reading"), THINKING)
    const user = canonical("user", "msg_turn", [{ type: "text", text: "And the next question." }])
    const o = (await session(THINKING, "on", { beforeEnrollment: true })).t
    const prefix = (await o.project([o.a, o.b], o.sources)).figure // what R's own request measured: everything before R
    const { t } = await session(THINKING, "on", {}, prefix)
    const early = await t.accounting.policyFigure(SESSION, request([t.a, t.b, r, user]))
    const sources = new Map(t.sources); sources.set(r, { row: id("reading") }); sources.set(user, { row: "msg_turn" } as any)
    const sent = (await t.project([t.a, t.b, r, user], sources)).figure // R unlabelled: the sent request counts whole
    assert.equal(t.accounting.request(t.slot)!.view!.anchorIndex, -1, "PREMISE: the sent request does not anchor")
    const own = (await o.project([o.a, o.b, r], o.sources)).figure - prefix // R's own part of a whole count
    context.diagnostic(JSON.stringify({ prefix, early, sent, own }))
    assert.ok(Math.abs(early! - sent) <= own + 32, `early ${early} vs sent ${sent}: within R's own ${own}`)
})

test("labels off: a reasoning-only reading is counted whole in both views (its reasoning may not be sent)", async () => {
    for (const labels of ["off", "none"] as const) {
        const f = await figures(THINKING, labels)
        assert.equal(f.sentAnchored, false, labels)
        assert.ok(f.render < D, `${labels}: no base (${f.render})`)
        assert.equal(f.render, f.whole, `${labels}: exactly R-88's whole count`)
        assert.equal(f.sent, f.whole)
        // Signed or encrypted reasoning is no different: the adapter, not this view, decides whether it is sent.
        // Stored rows keep provider state as `native`; only Core's canonical request carries providerMetadata.
        const signed = await figures([{ type: "reasoning", text: "", providerMetadata: { anthropic: { signature: "sig" } } }], labels,
            { stored: [{ type: "reasoning", text: "" }] })
        assert.equal(signed.render, signed.whole, `${labels}: signed reasoning alone is not evidence`)
    }
})

test("the sent request anchors only on what it carries: labels on but no label on R there, counted whole", async () => {
    const f = await figures(THINKING, "on", { sentLabel: false })
    assert.equal(f.sentAnchored, false)
    assert.ok(f.sent < D, `${f.sent}`)
})

test("control: a reasoning-plus-text reply anchors as before, labels on or off", async () => {
    const content = [...THINKING, { type: "text", text: "answer" }]
    const on = await figures(content, "on"), off = await figures(content, "off")
    for (const [name, f] of [["on", on], ["off", off]] as const) {
        assert.equal(f.sentAnchored, true, name)
        assert.ok(onBase(f.render, f.whole), `${name}: ${f.render}`)
        assert.equal(f.status, f.render)
    }
    assert.equal(off.render, off.sent, "off: render and sent are the same request")
    assert.ok(on.sent - on.render >= 0 && on.sent - on.render <= LABEL)
})

/** B end to end: Core's own conversion, its labels after the hook, the render's early figure read where the status
 * line is written (after the context hook, before project). */
for (const [name, content, labels] of [
    ["B (A3)", THINKING, "on"],
    ["control (A3)", [...THINKING, { type: "text", text: "Here is the answer." }], "on"],
    ["labels off (A3)", THINKING, "off"],
] as const)
test(`${name}: the next turn's early figure is the sent request's figure`, async () => {
    const h = await createA3Fixture(labels === "off" ? { change: (config: any) => { config.tools.compress.permission = "deny" } } : {})
    try {
        await h.prepare("msg_think")
        await h.complete("msg_think", A3_BASE, content as any[], { finish: "stop" })
        h.append({ id: "msg_turn", type: "user", text: "And the next question." })
        let early: number | undefined
        const step = await h.prepare("msg_next", 0, { mutate: () => { early = h.state().nextRequestEstimate?.count } })
        const frame = h.services.accounting.getFrame(h.sid)!
        const anchored = frame.view.messages[frame.view.anchorIndex]?.info.id === "msg_think"
        const sent = step.projection.figure
        if (labels === "off") {
            assert.equal(anchored, false, "PREMISE: with no label the sent request does not anchor on the reply")
            assert.ok(sent < A3_BASE && early! < A3_BASE, `${name}: both whole (${early}, ${sent})`)
            // Whole counts: the early figure prices ICM's own system prompt, appended after the render, and the offered
            // tool definitions, which this fixture's sent request omits (its tools are []).
            assert.ok(early! - sent >= 0 && early! - sent <= 512, `${name}: early ${early} vs sent ${sent}`)
        } else {
            assert.equal(anchored, true, "PREMISE: the sent request anchors on the reply")
            assert.ok(early! >= A3_BASE, `${name}: the early figure stands on the reading's base (${early})`)
            assert.ok(Math.abs(sent - early!) <= 64, `${name}: early ${early} vs sent ${sent}`)
        }
    } finally { await h.close() }
})
