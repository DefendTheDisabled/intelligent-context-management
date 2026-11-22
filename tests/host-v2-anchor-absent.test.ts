/**
 * Anchor-absent readings (Director msg6222 A). Core's `ContextReadings.latest` offers the newest assistant row with
 * usage, with no finish filter, while Core never converts a refused attempt (to-llm-message.ts refused rows) or an
 * assistant with nothing to send. So on a content-filter retry, and on the first request of a fallback model after a
 * refusal, the reading's row is absent from the request. Its usage measured a request whose every message is in
 * this one too; ICM 88218dd0 kept that base AND walked the whole view as growth, about 2x the request (the v2 lead's
 * retries: 1,081,829 projected on a ~555K request, Core then cut max_tokens to 1,024).
 *
 * The rule under test: with the anchor absent, the request is counted whole, base 0, in the serving route's
 * whole-request currency (F-3), exactly as R-88 counts a request with no admitted reading. The oracle is that R-88
 * count of the same request (a session whose reading is not admitted), plus the absolute bound figure < base.
 * The control is the same session's anchored request, whose figure still stands on the reading's base.
 *
 * Fixture: tests/instruments/icm3-accounting-fixture.ts on the C0 fake; synthetic rows only.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { setup, usage, canonical, logger, id } from "./instruments/icm3-accounting-fixture"
import { armPostManagementBaseline } from "../lib/state/post-management-baseline"
import { CLAUDE_UTOK_V5_OPUS_DESCRIPTOR, loadClaudeUtokV5OpusCounter } from "../lib/accounting/claude-utok-all-family"
import { createA3Fixture, usage as a3usage } from "./host-v2-a3-phaseb-fixture"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter"

const D = 400_000
/** A refused attempt as Core stores it: usage recorded, finish content-filter, the provider's error. */
const refused = (model?: object) => ({ tokens: usage(D - 1), finish: "content-filter", rawFinish: "refusal",
    error: { type: "provider.content-filter", message: "refused" }, ...(model ? { model } : {}) })
const OPUS = { providerID: "anthropic", id: "claude-opus-5" } as any
const FABLE = { providerID: "anthropic", id: "claude-fable-5-1" }
const QUALIFIED = CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId

/** R-88's whole count of the same request: the same rows, the reading never admitted (it precedes enrollment). */
async function r88Figure(messages: (h: Awaited<ReturnType<typeof setup>>) => any[], model?: { model: any; apiModelID: string }) {
    const h = await setup(refused(model ? FABLE : undefined), "body", { path: "a" }, [], "read", { beforeEnrollment: true })
    if (model) {
        h.slot.policy!.ordinaryCounters = await createOrdinaryCounterRegistry({ legacyCounter: LEGACY_BODY_COUNTER, logger })
        await h.accounting.preRender({ ...h.f, ...model })
    }
    const result = await h.project(messages(h), h.sources, model ?? {})
    assert.equal(h.accounting.request(h.slot)?.view?.anchorIndex, -1, "R-88 oracle counts unanchored")
    return result.figure
}

test("anchor-absent: a content-filter retry is counted whole, never reading base + whole view", async () => {
    const h = await setup(refused())
    // The retry's request: Core dropped the refused row, so the reading's anchor is not in it.
    const retry = await h.project([h.a, h.b])
    const frame = h.accounting.request(h.slot)!
    assert.equal(frame.view!.anchorIndex, -1)
    assert.ok(retry.figure > 0)
    assert.ok(retry.figure < D / 4, `counted whole (${retry.figure}), not the ${D} base plus the view`)
    assert.equal(retry.figure, await r88Figure((o) => [o.a, o.b]), "the same count R-88 gives this request")
    // Its estimate is that whole count, and no staged queue applies on it (B4: the figure ignores the reading).
    assert.equal(h.slot.policy!.nextRequestEstimate?.count, retry.figure)
    assert.equal(frame.queueQualified, false)
})

test("anchor-absent: the first request on a fallback model after a refusal is counted whole in the fallback's currency", async () => {
    const h = await setup(refused(FABLE))
    // The registry qualifies the serving (fallback) Claude route, so F-3 names its qualified counter.
    h.slot.policy!.ordinaryCounters = await createOrdinaryCounterRegistry({ legacyCounter: LEGACY_BODY_COUNTER, logger })
    const serving = { model: OPUS, apiModelID: "claude-opus-5" }
    await h.accounting.preRender({ ...h.f, ...serving })
    const first = await h.project([h.a, h.b], h.sources, serving)
    const frame = h.accounting.request(h.slot)!
    assert.equal(frame.view!.anchorIndex, -1)
    assert.ok(first.figure < D / 4, `counted whole (${first.figure})`)
    assert.equal(first.figure, await r88Figure((o) => [o.a, o.b], serving))
    // F-3: the serving route's qualified whole-request counter, for the figure and for the floor's frame alike.
    assert.equal(frame.counter!.kind, QUALIFIED)
    assert.equal(h.slot.policy!.nextRequestEstimate?.currency, QUALIFIED)
})

test("anchor-absent: any omitted reading row, refused or not, is counted whole", async () => {
    // An ordinary finished reading whose row a request omits (any other absence) takes the same rule.
    const h = await setup()
    const figure = (await h.project([h.a, h.b])).figure
    assert.equal(h.accounting.request(h.slot)!.view!.anchorIndex, -1)
    assert.ok(figure < 10_000 / 4, `counted whole (${figure}), not the 10,000 base plus the view`)
})

test("control: the anchored request still stands on the reading's base, unchanged", async () => {
    const h = await setup(refused())
    // Same session, same reading, but its row IS in this request: the provider base is admitted as before. A refused
    // or errored row's usage is not rejected for its finish: if a request carries the row, its usage still measures
    // what precedes it (decision b).
    const anchored = await h.project([h.a, h.b, h.r])
    const frame = h.accounting.request(h.slot)!
    assert.ok(frame.view!.anchorIndex >= 0)
    assert.ok(anchored.figure >= D, `the base is used (${anchored.figure})`)
    assert.ok(anchored.figure - D < 10_000, "only post-reading allowances are added")
    assert.equal(frame.queueQualified, true)
    // And the plain fixture's anchored request: the reading base plus allowances, as at 88218dd0.
    const plain = await setup()
    const figure = (await plain.project([plain.a, plain.b, plain.r])).figure
    assert.ok(figure >= 10_000 && figure < 20_000, `anchored on the 10,000 base (${figure})`)
})

test("anchor-absent: a later user turn after the omitted row is still counted, once", async () => {
    const h = await setup(refused())
    const user = canonical("user", "msg_user_after", [{ type: "text", text: "x".repeat(4_000) }])
    const sources = new Map(h.sources)
    sources.set(user, { row: "msg_user_after" } as any)
    const small = (await h.project([h.a, h.b], sources)).figure
    const grown = (await h.project([h.a, h.b, user], sources)).figure
    assert.ok(grown > small, "the new user text is counted")
    assert.ok(grown < D / 4, "and never on top of the reading's base")
})

/** The v2 lead's case end to end on Core's own conversion (A3 fixture: C0 presentation, the pinned host's
 * to-llm-message.ts, its `SessionRecentText.refused`): a refused attempt with usage, then the retry. */
test("anchor-absent (A3, Core's conversion): the retry after a refused attempt is counted at its real size, not about 2x", async () => {
    await loadClaudeUtokV5OpusCounter()
    const h = await createA3Fixture({ model: OPUS })
    await h.prepare("msg_attempt", 0)
    assert.ok(h.services.accounting.getFrame(h.sid)!.view.anchorIndex >= 0, "PREMISE: the ordinary request anchors on its reading")
    // ORACLE: the retry's own request counted whole with no reading offered (R-88's path), before the refusal exists.
    const probe = await h.prepare("msg_retry", 0, { reading: null, finish: false, promote: false })
    assert.equal(h.services.accounting.getFrame(h.sid)!.view.anchorIndex, -1)
    const whole = probe.projection!.figure
    // Core stores the refused attempt with the usage of the request it measured: that request's whole size.
    const seq = h.core.drive.snapshot().clock + 1
    const tokens = a3usage(whole)
    h.append({ id: "msg_refused", type: "assistant", agent: "build", model: OPUS, content: [{ type: "text", text: "partial" }],
        time: { created: seq * 100, completed: seq * 100 + 1 }, tokens, finish: "content-filter",
        error: { type: "provider.content-filter", message: "Output blocked by content filtering policy" } })
    h.core.drive.reading({ assistantMessageID: "msg_refused" as any, tokens })
    const offered = await h.reading()
    assert.equal(offered?.assistantMessageID, "msg_refused", "PREMISE: Core offers the refused row as the reading")
    const retry = await h.prepare("msg_retry", 1, { promote: false })
    assert.ok(!retry.request.messages.some((message) => message.id === "msg_refused"),
        "PREMISE: Core's conversion never sends the refused attempt")
    assert.deepEqual(retry.request.messages.map((m) => m.id), probe.request.messages.map((m) => m.id), "PREMISE: the same request")
    const frame = h.services.accounting.getFrame(h.sid)!
    assert.equal(frame.view.anchorIndex, -1)
    const figure = retry.projection!.figure
    assert.ok(figure < whole * 1.5, `the retry counts its real size (${figure} vs ${whole} whole), not the ~${2 * whole} double count`)
    assert.equal(figure, whole, "exactly R-88's whole count of the same request")
    assert.equal(frame.counter.kind, QUALIFIED, "in the serving route's whole-request currency (F-3)")
})

test("anchor-absent under a legacy HOLD: the frame and the estimate take the whole count's currency, not the HOLD's P", async () => {
    const h = await setup({ tokens: usage(4000) }, "held evidence ".repeat(800))
    h.slot.policy!.ordinaryCounters = await createOrdinaryCounterRegistry({ legacyCounter: LEGACY_BODY_COUNTER, logger })
    await h.accounting.preRender(h.f)
    await h.project([h.a, h.b, h.r])
    // A management estimate held over the reading: the bound transaction's P is E's legacy arithmetic (§5.2 row 4).
    armPostManagementBaseline(h.slot.policy!, [{ info: { id: id("reading"), role: "assistant", time: { created: 200 } }, parts: [] } as any], 3000, 0)
    await h.accounting.preRender(h.f)
    await h.project([h.a, h.b, h.r])
    const held = h.slot.policy!.overflowBoundEffects.transaction!
    assert.equal(held.origin, "legacy-hold", "PREMISE: a HOLD whose P is not the route's whole-request currency")
    assert.notEqual(held.currency.identity, "bytelen")
    // The same reading's row then leaves the request: the figure is a whole count, in the route's incumbent.
    await h.accounting.preRender(h.f)
    const absent = await h.project([h.a, h.b])
    const frame = h.accounting.request(h.slot)!
    assert.equal(frame.view!.anchorIndex, -1)
    assert.equal(frame.counter!.kind, "bytelen", "the floor quotes in the figure's own currency")
    assert.equal(h.slot.policy!.nextRequestEstimate?.currency, "bytelen")
    assert.equal(h.slot.policy!.nextRequestEstimate?.count, absent.figure)
    // Oracle: R-88's whole count of the same request in the same registry (the reading never admitted).
    const o = await setup({ tokens: usage(4000) }, "held evidence ".repeat(800), { path: "a" }, [], "read", { beforeEnrollment: true })
    o.slot.policy!.ordinaryCounters = await createOrdinaryCounterRegistry({ legacyCounter: LEGACY_BODY_COUNTER, logger })
    await o.accounting.preRender(o.f)
    const whole = (await o.project([o.a, o.b])).figure
    assert.equal(o.accounting.request(o.slot)!.view!.anchorIndex, -1)
    assert.equal(absent.figure, whole, "exactly the whole count, not the held base plus the view")
})

test("anchor-absent under a legacy HOLD on a qualified Claude route: the late token quote uses the whole count's currency", async () => {
    await loadClaudeUtokV5OpusCounter()
    const h = await setup({ tokens: usage(4000) }, "held evidence ".repeat(800))
    h.slot.policy!.ordinaryCounters = await createOrdinaryCounterRegistry({ legacyCounter: LEGACY_BODY_COUNTER, logger })
    const serving = { model: OPUS, apiModelID: "claude-opus-5" }
    await h.accounting.preRender({ ...h.f, ...serving })
    await h.project([h.a, h.b, h.r], h.sources, serving)
    armPostManagementBaseline(h.slot.policy!, [{ info: { id: id("reading"), role: "assistant", time: { created: 200 } }, parts: [] } as any], 3000, 0)
    await h.accounting.preRender({ ...h.f, ...serving })
    await h.project([h.a, h.b, h.r], h.sources, serving)
    const held = h.slot.policy!.overflowBoundEffects.transaction!
    assert.equal(held.origin, "legacy-hold", "PREMISE: the step's bound P is a legacy HOLD's")
    assert.notEqual(held.currency.identity, QUALIFIED)
    await h.accounting.preRender({ ...h.f, ...serving })
    await h.project([h.a, h.b], h.sources, serving)
    const frame = h.accounting.request(h.slot)!
    assert.equal(frame.view!.anchorIndex, -1)
    assert.equal(frame.counter!.kind, QUALIFIED, "PREMISE: counted whole in the route's qualified currency")
    // A late floor with no figure from Core quotes the request through its counter: the figure's, not the HOLD's P.
    const quote = await h.accounting.tokenQuote(h.slot, 10_000)
    assert.deepEqual([quote?.basis, quote?.counter.kind], ["profile", QUALIFIED])
})

/** The context hook's own shape (Core session/model-request.ts): tools offered as a name-keyed map of
 * { description, input }, where the request Core sends carries an array of definitions. Two identical anchor-absent
 * retries, one offering an extra large tool: the early policy figure (published at the context hook, before project)
 * differs by that definition's count. Read as a map, it was never counted (the difference was 0). */
test("anchor-absent: the early policy figure counts the offered tool definitions", async () => {
    const counter = await loadClaudeUtokV5OpusCounter()
    const description = "Searches the evidence corpus by phrase and returns ranked passages with their sources. ".repeat(120)
    const input = { type: "object", properties: { query: { type: "string", description: "The phrase." } }, required: ["query"] }
    const early = async (eventTools?: object) => {
        const h = await createA3Fixture({ model: OPUS })
        await h.prepare("msg_attempt", 0)
        const seq = h.core.drive.snapshot().clock + 1, tokens = a3usage(40_000)
        h.append({ id: "msg_refused", type: "assistant", agent: "build", model: OPUS, content: [{ type: "text", text: "partial" }],
            time: { created: seq * 100, completed: seq * 100 + 1 }, tokens, finish: "content-filter",
            error: { type: "provider.content-filter", message: "Output blocked by content filtering policy" } })
        h.core.drive.reading({ assistantMessageID: "msg_refused" as any, tokens })
        let figure: number | undefined
        await h.prepare("msg_retry", 0, { promote: false, ...(eventTools ? { eventTools } : {}),
            mutate: () => { figure = h.state().nextRequestEstimate?.count } } as any)
        assert.equal(h.services.accounting.getFrame(h.sid)!.view.anchorIndex, -1, "PREMISE: the retry's reading anchor is absent")
        return figure!
    }
    const without = await early(), withTool = await early({ search_evidence: { description, input } })
    const definition = counter.count(JSON.stringify([{ name: "search_evidence", description, inputSchema: input }]))
    assert.ok(without > 0 && withTool > without, `the offered definition is counted (${withTool} vs ${without})`)
    assert.ok(Math.abs(withTool - without - definition) <= Math.max(16, definition * 0.02),
        `by its own count: +${withTool - without} vs ${definition}`)
})