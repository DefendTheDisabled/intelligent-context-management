/**
 * CP-ctx-084 (Revision 3) section 8, the v2 consumer rows: T-3, T-3b, T-8 (a)-(c), T-9 (guard, floor and the
 * compress producer's wrapper fold), T-12 and T-13. The kernel rows are tests/claude-reasoning-removal-credit.test.ts
 * and the agent-facing preview is tests/claude-reasoning-preview.test.ts.
 *
 * The policy: on an Anthropic-family route, or an unknown one, a REMOVED reasoning part earns no removal credit
 * (`omitsReasoningCredit(resolveRemovalRoute(state, messages))`). A known non-Anthropic route (GPT, or the
 * fixtures' neutral `test` provider) is credited as before. Every policy assertion here is paired with such a
 * control, and every test is written to fail when the policy is reverted at the consumer it names
 * (scripts/cp084-v2-guard-controls.json).
 *
 * Routes in v2. Core's preRender always supplies the serving model (`accounting.ts` sets
 * `requestContext.servingModel` from the facts), and the policy view's user rows carry the boundary model as
 * well, so an assembled v2 session never resolves an UNKNOWN route. The unknown route is therefore exercised where
 * it can arise: the shared guard (`guardQueueApplication`, also v1's), and `priceApplicationChange` itself, which
 * produces the relief the floor spends.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { createA3Fixture, tool, type A3Fixture } from "./host-v2-a3-phaseb-fixture"
import { creditAfterReading, decodeAccountingDelta, pruneAccountingFacts, readingCount, type AccountingDelta, type AccountingFacts } from "../lib/host/v2/accounting-facts"
import type { ApplicationCountingObservation } from "../lib/host/v2/accounting-contract"
import type { Reading } from "../lib/host/v2/owner-contract"
import { applicationPartition, priceApplicationChange } from "../lib/host/v2/application-accounting"
import { createIcmV2Floor } from "../lib/host/v2/floor"
import { createSessionState } from "../lib/state/state"
import type { WithParts } from "../lib/state/types"
import type { OverflowTokenCounter } from "../lib/token-utils"
import { omitsReasoningCredit, resolveRemovalRoute } from "../lib/accounting/reasoning-credit"
import type { RemovalAdjustment, ScopedRemovalAccounting } from "../lib/accounting/removal-guard"
import { guardQueueApplication } from "../lib/tools/guarded-queue-accounting"
import { prepareStagedQueue, valueQueueApplication } from "../lib/state/staged-queue"
import { measureMessageTokensFor } from "../lib/tools/compress"
import { deriveCurrentCompressionSnapshot } from "../lib/messages/apply-management"
import { productionFixture } from "./cp054-production-fixture"
import { injectedModernRegistry, INJECTED_OPUS_ALIAS_IDENTITY } from "./cp058-injected-modern-registry"

const CLAUDE = { providerID: "anthropic", id: "claude-opus-5" } as A3Model
const GPT = { providerID: "openai", id: "gpt-6.1-sol" } as A3Model
type A3Model = NonNullable<Parameters<typeof createA3Fixture>[0]>["model"]
const REASONING = "private deliberation over the primary evidence ".repeat(120)
const CONCLUSION = "the conclusion carried forward with its rationale ".repeat(60)
const SUMMARY = "The deliberation concluded that the primary evidence is sufficient."
const quiet: any = { debug() {}, info() {}, warn() {}, error() {}, forSession() { return quiet } }

/** A call the test requires to succeed: a throw is a failed expectation, reported by assertion (the controls
 * runner counts only assertion failures as a kill). */
const ok = <T>(value: T | Promise<T>, label: string): Promise<T> =>
    Promise.resolve(value).catch((error) => assert.fail(`${label}: ${String(error)}`))

// ---------------------------------------------------------------------------------------------------------------
// The v2 scenario: an assistant row with reasoning BEFORE the reading anchor, compressed by the real tool and
// executed through the real records bridge (A3: actual C0 assembly, services and tool bridge).
// ---------------------------------------------------------------------------------------------------------------

/** Every reading is 15,000, so any usable window up to ~18.8K opens the capacity phase at the first request. */
const READING_TOTAL = 15_000
async function thinkingSession(model: A3Model | undefined, options: { reasoning?: boolean; usable?: number } = {}) {
    const h = await createA3Fixture({ ...(model ? { model } : {}), initialTotal: READING_TOTAL })
    h.window(options.usable ?? READING_TOTAL, 1_000_000)
    await ok(h.prepare("msg_think"), "prepare think")
    assert.equal(h.state().contextAwareness.managementPhaseActive, true, "premise: the capacity phase is open from the first request")
    await h.complete("msg_think", READING_TOTAL, [...(options.reasoning === false ? [] : [{ type: "reasoning", text: REASONING }]),
        { type: "text", text: CONCLUSION }])
    await ok(h.prepare("msg_anchor"), "prepare anchor")
    await h.complete("msg_anchor", READING_TOTAL, [{ type: "text", text: "anchor reply" }])
    const ref = h.state().messageRefs.byRawId.get("msg_think")
    assert.ok(ref, "the reasoning row is numbered")
    return { h, ref }
}

/** The stored application delta: the reading-relative valuation Core accepted, with its removal scope. */
async function appliedDelta(h: A3Fixture) {
    const view = await h.core.domain.view(h.sid, { presented: false })
    const commit = [...view.commits].reverse().find((entry) => (entry.delta as AccountingDelta | undefined)?.raw)
    assert.ok(commit, "the application stored its valuation")
    const delta = decodeAccountingDelta(commit.delta)!
    const scope = delta.scopes?.find((entry) => entry.removal)
    assert.ok(scope?.removal, "the stored valuation carries its removal scope")
    return { delta, removal: scope.removal }
}

async function stageAndExecute(h: A3Fixture, ref: string, suffix: string) {
    await ok(h.stage(SUMMARY, ref, suffix), "stage")
    const result = String(await ok(h.execute(suffix), "execute"))
    assert.match(result, /^Executed: 1 op/, result)
    assert.equal(h.state().stagedOps.length, 0)
    return result
}

// T-3, v2 half: `priceApplicationChange`'s installed reading-relative pre and the installation count. The
// differential arm runs the SAME session without the reasoning part: the rows after the reading (stage and
// execute) are identical, so the installation's post-reading growth is identical and the comparison isolates
// what the removed reasoning contributes.
for (const [route, model, policy] of [["Anthropic", CLAUDE, true], ["GPT control", GPT, false], ["neutral control", undefined, false]] as const)
    test(`T-3 v2 ${route}: installed pre and installation count ${policy ? "debit no reasoning" : "credit the removed reasoning as today"}`, async (t) => {
        const withReasoning = await thinkingSession(model)
        const without = await thinkingSession(model, { reasoning: false })
        try {
            assert.equal(omitsReasoningCredit(resolveRemovalRoute(withReasoning.h.state(), [])), policy, "premise: the route")
            await stageAndExecute(withReasoning.h, withReasoning.ref, "_t3")
            await stageAndExecute(without.h, without.ref, "_t3")
            const a = await appliedDelta(withReasoning.h), b = await appliedDelta(without.h)
            const reasoning = a.removal.pre.removed.reasoning
            assert.ok(reasoning > 500, "premise: the compress removes priced reasoning before the reading")
            assert.equal(b.removal.pre.removed.reasoning, 0, "premise: the differential arm has none")
            assert.deepEqual({ ordinary: a.removal.pre.removed.ordinary, framing: a.removal.pre.removed.framing, added: a.removal.pre.added },
                { ordinary: b.removal.pre.removed.ordinary, framing: b.removal.pre.removed.framing, added: b.removal.pre.added },
                "premise: the arms differ only by the reasoning part")
            const remaining = a.removal.pre.removed.ordinary + a.removal.pre.removed.framing - a.removal.pre.added
            assert.equal(a.delta.raw!.pre, remaining + reasoning, "raw valuation keeps the reasoning (statistics and logs)")
            assert.equal(a.delta.pre, policy ? remaining : remaining + reasoning,
                "installed reading-relative pre = ordinary + framing removed - additions, reasoning debit 0 on the policy route")
            const installed = withReasoning.h.state().contextAwareness.lastTokenCount!
            const control = without.h.state().contextAwareness.lastTokenCount!
            const reading = await withReasoning.h.reading()
            assert.equal(installed - control, policy ? 0 : -reasoning,
                "the installation count gains no credit from removed reasoning where the policy holds")
            assert.equal(installed, readingCount(reading!) - a.delta.pre + (control - (readingCount(reading!) - b.delta.pre)))
            t.diagnostic(JSON.stringify({ route, reasoning, remaining, pre: a.delta.pre, raw: a.delta.raw, installed, control }))
        } finally { await withReasoning.h.close(); await without.h.close() }
    })

// ---------------------------------------------------------------------------------------------------------------
// Unit construction for `priceApplicationChange`: a removed assistant message with 100 ordinary and 20 reasoning
// tokens before the anchor (plus the 4-token per-message framing), on a chosen route.
// ---------------------------------------------------------------------------------------------------------------

const ORDINARY_BODY = "ORDINARY-BODY", REASONING_BODY = "REASONING-BODY"
const unitCounter: OverflowTokenCounter = {
    kind: "cp084-unit",
    count: (text) => text.includes(ORDINARY_BODY) ? 100 : text.includes(REASONING_BODY) ? 20 : 0,
    countBatch: (texts) => texts.reduce((sum, text) => sum + unitCounter.count(text), 0),
}
type Route = { providerID: string; modelID: string }
/** v2's mapped user rows; the assistant rows are produced by the serving model (Claude where the route is unknown),
 * so no reasoning here is converted. */
const unitMessage = (id: string, role: "user" | "assistant", created: number, parts: object[], producer: Route): WithParts => ({
    info: { id, sessionID: "ses_cp084_unit", role, time: { created }, agent: "build",
        ...(role === "user" ? { model: { providerID: "", modelID: "" } } : producer) },
    parts: parts.map((part, index) => ({ id: `${id}#${index}`, sessionID: "ses_cp084_unit", messageID: id, ...part })),
}) as unknown as WithParts
function unitViews(serving?: Route) {
    const producer = serving ?? SERVING.anthropic
    const user = unitMessage("msg_u", "user", 1, [{ type: "text", text: "question" }], producer)
    const removed = unitMessage("msg_removed", "assistant", 2, [{ type: "text", text: ORDINARY_BODY }, { type: "reasoning", text: REASONING_BODY }], producer)
    const anchor = unitMessage("msg_anchor", "assistant", 3, [{ type: "text", text: "reading" }], producer)
    return { before: [user, removed, anchor], after: [user, anchor] }
}
function unitState(serving: Route | undefined) {
    const state = createSessionState()
    state.requestContext = { ...state.requestContext, servingModel: serving }
    return state
}
function unitPrice(serving: Route | undefined, base: number) {
    const { before, after } = unitViews(serving), state = unitState(serving)
    return priceApplicationChange(state, before, after, unitCounter,
        applicationPartition(before, { assistantMessageID: "msg_anchor" as Reading["assistantMessageID"], revision: 1 }), () => 0, base)
}
const SERVING = { anthropic: { providerID: "anthropic", modelID: "claude-opus-5" }, gpt: { providerID: "openai", modelID: "gpt-6.1-sol" } }

for (const [route, serving, policy] of [["Anthropic", SERVING.anthropic, true], ["unknown (T-9)", undefined, true], ["GPT control", SERVING.gpt, false]] as const)
    test(`T-3 priceApplicationChange ${route}: pre-anchor debit ${policy ? "excludes" : "includes"} the removed reasoning`, () => {
        assert.equal(omitsReasoningCredit(resolveRemovalRoute(unitState(serving), unitViews(serving).before)), policy, "premise: the route")
        const priced = unitPrice(serving, 1000)
        assert.deepEqual(priced.removal.pre.removed, { ordinary: 100, reasoning: 20, framing: 4 }, "premise: the removal")
        assert.equal(priced.delta.raw.pre, 124)
        assert.equal(priced.guard.preDelta, policy ? 104 : 124)
        assert.equal(priced.delta.pre, policy ? 104 : 124, "the reading-relative pre that the installation spends")
        assert.equal(priced.guard.withheldCredit, false, "the policy alone sets no omission mark")
        assert.equal(priced.guard.degraded, false)
    })

// T-3b, the C-5 arithmetic: the counts-only relief is the guard's own credited relief where the policy holds.
for (const [route, serving, policy] of [["Anthropic", SERVING.anthropic, true], ["unknown (T-9)", undefined, true], ["GPT control", SERVING.gpt, false]] as const)
    test(`T-3b counts-only relief ${route}: base 50/ordinary 100/reasoning 20 ${policy ? "relieves 0, not 100" : "keeps raw"}; healthy ${policy ? "excludes only the reasoning" : "keeps raw"}`, () => {
        const contradicted = unitPrice(serving, 50)
        assert.equal(contradicted.delta.raw.total, 124, "premise: the raw total")
        // Policy: the remaining ordinary + framing debit (104) exceeds its 50-token basis, so the guard withholds it
        // too; additions keep their sign (none here). Off-policy the relief stays today's raw total.
        assert.equal(contradicted.relief, policy ? 0 : 124)
        if (policy) {
            assert.notEqual(contradicted.relief, contradicted.delta.raw.total - contradicted.removal.pre.removed.reasoning,
                "never raw minus the reasoning alone: that would still spend the contradicted ordinary debit")
            assert.equal(contradicted.guard.degraded, true, "an ordinary contradiction still marks")
        }
        const healthy = unitPrice(serving, 1000)
        assert.equal(healthy.relief, policy ? healthy.delta.raw.total - 20 : healthy.delta.raw.total)
    })

// ---------------------------------------------------------------------------------------------------------------
// The v2 floor's tier zero over the staged compress. A floor built on the session's own accounting, so the test
// can observe the valuers and the offer; Core's own floor is untouched.
// ---------------------------------------------------------------------------------------------------------------

async function floorScenario(model: A3Model | undefined, options: { margins?: [number, number] } = {}) {
    const { h, ref } = await thinkingSession(model)
    h.config.contextAwareness.overflowProtection.safetyMargin = options.margins?.[0] ?? 0
    h.config.contextAwareness.overflowProtection.operationalRoom = options.margins?.[1] ?? 0
    await ok(h.stage(SUMMARY, ref, "_floor"), "stage")
    assert.equal(h.state().stagedOps.length, 1)
    await h.complete("msg_stage_floor", undefined, [tool("call_stage_floor", "staged", "compress", { topic: "primary evidence",
        content: { startId: ref, endId: ref, summary: SUMMARY } })])
    const step = await ok(h.prepare("msg_floor"), "prepare floor request")
    return { h, ref, step }
}

type Valuer = "token-quote" | "ordinary"
function observedFloor(h: A3Fixture, valuer: Valuer, strip = false) {
    const accounting = h.services.accounting
    const seen: ApplicationCountingObservation[] = []
    let quoteCounter: OverflowTokenCounter | undefined
    const forward = (observe?: (after: ApplicationCountingObservation) => void) => (after: ApplicationCountingObservation) => {
        seen.push(after)
        observe?.(strip ? { ...after, relief: undefined } : after)
    }
    const floor = createIcmV2Floor({ ...accounting, context: h.context, getSlot: () => h.entry(), config: h.config, logger: quiet, now: () => 0,
        valueFloorApplication: (input, observe, current) => accounting.valueFloorApplication(input, forward(observe), current),
        tokenQuote: async (slot, remaining, valid) => {
            const quote = await accounting.tokenQuote(slot, remaining, valid)
            if (!quote) return quote
            quoteCounter = quote.counter
            // The ordinary arm withholds the quote's own valuer, so the floor values tier zero through
            // `valueFloorApplication`, the other valuer C-5 names (`token?.valueApplication ?? valueFloorApplication`).
            return valuer === "ordinary" ? { ...quote, valueApplication: undefined as any } :
                { ...quote, valueApplication: (input, observe, guard) => quote.valueApplication(input, forward(observe), guard) }
        } })
    return { floor, seen, counter: () => quoteCounter }
}
const lateCounts = (h: A3Fixture, need: number) => ({ sessionID: h.sid, revision: h.core.drive.snapshot().revision, projected: 0, target: 0,
    tailSeq: h.core.drive.snapshot().rows.at(-1)!.seq, mode: "late" as const, rejected: { message: "fixture provider rejection" },
    counts: { input: 100_000 + need, limit: 100_000, unit: "tokens" as const } })
/** Tokens a withholding record saves, in the recovery counter (the selection's own currency). */
function withheldSavings(h: A3Fixture, records: readonly any[], counter: OverflowTokenCounter) {
    const view = h.services.accounting.getFrame(h.sid)!.view
    return records.filter((record) => record.meta?.kind === "withholding").map((record) => {
        const part = view.messages.flatMap((message) => message.parts).find((part: any) => part.type === "tool" && part.callID === record.target.callID) as any
        assert.ok(part?.state.status === "completed", `withheld call ${record.target.callID} is a completed output`)
        return counter.count(part.state.output) - counter.count(record.value + (part.state.metadata?.icmFloorSuffix ?? ""))
    })
}
const lastOffer = (h: A3Fixture) => h.entry().floor!.offers.at(-1)!.batches

/** The recovery counter's observation for the first pricing cut (the one C-5's relief rides on). */
function recoveryObservation(seen: readonly ApplicationCountingObservation[], recovery: OverflowTokenCounter) {
    const observation = seen.find((entry) => entry.delta.counter === recovery.kind)
    assert.ok(observation?.delta.raw, "the recovery counter was valued")
    return observation
}

// T-3b through both valuers, unknown projection (late round with Core's counts and no figure). The need is placed
// from guard-INDEPENDENT quantities, the raw valuation and the counter's own count of the reasoning text: halfway
// into the omitted reasoning on the policy route, so selection needs withholding exactly when the floor spends
// the guarded relief (the raw total would cover the need); just past the raw total on GPT.
for (const valuer of ["token-quote", "ordinary"] as const)
    for (const [route, model, policy] of [["Anthropic", CLAUDE, true], ["GPT control", GPT, false]] as const)
        test(`T-3b counts-only floor ${route}, ${valuer} valuer: selection covers need minus the ${policy ? "guarded" : "raw"} relief`, async (t) => {
            const probe = await floorScenario(model)
            let raw: number, reasoning: number
            try {
                const { floor, seen, counter } = observedFloor(probe.h, valuer)
                await ok(floor.floor(lateCounts(probe.h, 1)), "probe floor")
                raw = recoveryObservation(seen, counter()!).delta.raw!.total
                reasoning = counter()!.countBatch([REASONING])
                assert.ok(reasoning > 500 && raw > reasoning, "premise: the queue removes priced reasoning")
            } finally { await probe.h.close() }
            const expected = policy ? raw - reasoning : raw
            const need = policy ? expected + Math.floor(reasoning / 2) : raw + 50
            const run = await floorScenario(model)
            try {
                const { floor, seen, counter } = observedFloor(run.h, valuer)
                const offered = await ok(floor.floor(lateCounts(run.h, need)), "floor")
                assert.ok(offered.commit, "tier zero is offered")
                const commit = lastOffer(run.h).find((batch) => batch.name === "commit")!
                assert.ok(commit.products, "the offer applies the staged queue (tier zero)")
                const saved = withheldSavings(run.h, offered.commit.records, counter()!)
                assert.ok(saved.length > 0 && commit.census!.selectedCount === saved.length,
                    "the residual need (need minus the spent relief) is positive: withholding is selected")
                const observation = recoveryObservation(seen, counter()!)
                assert.equal(observation.delta.raw!.total, raw, "premise: the same raw valuation as the probe")
                assert.equal(observation.relief, expected, policy ? "healthy: the relief excludes only the reasoning" : "GPT relief is the raw total")
                const total = saved.reduce((sum, value) => sum + value, 0)
                assert.ok(expected + total >= need, "resulting occupancy at or below the target")
                t.diagnostic(JSON.stringify({ route, valuer, relief: observation.relief, raw, reasoning, need, saved }))
            } finally { await run.h.close() }
        })

test("T-3b a policy-on valuation that emits no counts-only relief is refused, never spent as the raw total", async () => {
    for (const [model, policy] of [[CLAUDE, true], [GPT, false]] as const) {
        const { h } = await floorScenario(model)
        try {
            const { floor } = observedFloor(h, "token-quote", true)
            const attempt = async () => floor.floor(lateCounts(h, 1))
            if (policy) await assert.rejects(attempt, /emitted no counts-only relief under the reasoning-credit policy/)
            else assert.ok((await ok(attempt(), "GPT floor")).commit, "off-policy, a missing relief falls back to the raw total")
        } finally { await h.close() }
    }
})

// T-13: the near-trigger floor, v2 tier zero with Core's projection (prepare mode). The recovery target is placed
// so that the need lies between the guarded relief and the raw relief: credit 0 leaves need > 0 and withholding is
// selected; raw credit would select none. Control far below the line: no withholding either way.
for (const near of [true, false])
    test(`T-13 prepare floor ${near ? "near the trigger: credit 0 leaves residual need and withholding is selected" : "CONTROL far below the line: no withholding"}`, async (t) => {
        // Probe: the raw valuation tier zero prices at this projection, in the projection counter (guard-independent).
        const probe = await floorScenario(CLAUDE, { margins: [0, 990_000] })
        let raw: number, reasoning: number, figure: number
        try {
            const frame = probe.h.services.accounting.getFrame(probe.h.sid)!
            figure = frame.figure
            const { floor, seen } = observedFloor(probe.h, "ordinary")
            await ok(floor.floor({ sessionID: probe.h.sid, revision: probe.h.core.drive.snapshot().revision, projected: figure,
                tailSeq: probe.h.core.drive.snapshot().rows.at(-1)!.seq, mode: "prepare" }), "probe floor")
            raw = recoveryObservation(seen, frame.counter).delta.raw!.total
            reasoning = frame.counter.countBatch([REASONING])
            assert.ok(reasoning > 500 && raw > reasoning, "premise: the queue removes priced reasoning")
        } finally { await probe.h.close() }
        // Credit 0: tier zero relieves raw - reasoning. Near: the need sits halfway into the omitted reasoning.
        const relief = raw - reasoning
        const need = near ? relief + Math.floor(reasoning / 2) : 1
        // recoveryTarget = boundary - safetyMargin - operationalRoom; the boundary is read from the probe's frame.
        const run = await floorScenario(CLAUDE, { margins: [0, 0] })
        try {
            const boundary = run.h.services.accounting.getFrame(run.h.sid)!.projection!.recoveryTarget
            run.h.config.contextAwareness.overflowProtection.operationalRoom = boundary - (figure - need)
            const step = await ok(run.h.prepare("msg_floor", 1), "re-project with the placed target")
            const frame = run.h.services.accounting.getFrame(run.h.sid)!
            assert.equal(frame.figure, figure, "premise: the same request figure")
            assert.equal(step.projection.figure - frame.projection!.recoveryTarget, need, "premise: the placed need")
            const { floor, seen } = observedFloor(run.h, "ordinary")
            const offered = await ok(floor.floor({ sessionID: run.h.sid, revision: run.h.core.drive.snapshot().revision, projected: figure,
                tailSeq: run.h.core.drive.snapshot().rows.at(-1)!.seq, mode: "prepare" }), "floor")
            assert.ok(offered.commit && lastOffer(run.h).find((batch) => batch.name === "commit")!.products, "tier zero is offered")
            const withheld = offered.commit.records.filter((record: any) => record.meta?.kind === "withholding")
            if (near) assert.ok(withheld.length > 0, "credit 0 leaves need > 0: withholding is selected")
            else assert.equal(withheld.length, 0, "far below the line nothing is withheld")
            // The known-projection relief tier zero spent: the request figure less the after-application figure.
            const after = recoveryObservation(seen, frame.counter)
            assert.equal(figure - after.figure!, relief, "tier zero's after-figure keeps the omitted reasoning")
            t.diagnostic(JSON.stringify({ near, relief, raw, reasoning, need, figure, withheld: withheld.length }))
        } finally { await run.h.close() }
    })

// ---------------------------------------------------------------------------------------------------------------
// T-8: stored credit across the update (`creditAfterReading`). Stored facts are built as v2 stores them.
// ---------------------------------------------------------------------------------------------------------------

const READING = (revision: number, input = 9999): Reading => ({ assistantMessageID: "msg_r" as Reading["assistantMessageID"], seq: 8, revision, attempt: 0,
    tokens: { input, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } })
function storedFacts(delta: AccountingDelta): AccountingFacts {
    return { expectedRevision: 3, commits: new Map([[3, { revision: 3, authorSeq: 9, deltaStale: false, delta }]]), carriers: new Map(), retired: new Set() }
}
const scoped = (removed: { ordinary: number; reasoning: number; framing: number }, added = 0): AccountingDelta => {
    const raw = removed.ordinary + removed.reasoning + removed.framing - added
    return { total: raw, pre: raw, post: 0, counter: "cp084-unit", raw: { total: raw, pre: raw, post: 0 },
        scopes: [{ assistantMessageID: "msg_r", revision: 2, pre: raw, post: 0, beforePost: 0, restoration: { before: 0, after: 0 },
            removal: { pre: { removed, added }, post: { removed: { ordinary: 0, reasoning: 0, framing: 0 }, added: 0 } } }] }
}
const ROUTES = { anthropic: SERVING.anthropic, unknown: undefined, gpt: SERVING.gpt }

test("T-8 (a) a pre-update scoped removal with removed reasoning, re-guarded where the policy holds, earns reasoning credit 0", () => {
    // Stored before the update: its pre (1000) credited 600 of reasoning.
    const facts = storedFacts(scoped({ ordinary: 300, reasoning: 600, framing: 100 }))
    assert.equal(creditAfterReading(facts, READING(2), "cp084-unit", undefined, undefined, undefined, "current", ROUTES.anthropic).pre, 400)
    assert.equal(creditAfterReading(facts, READING(2), "cp084-unit", undefined, undefined, undefined, "current", ROUTES.unknown).pre, 400,
        "an absent route is unknown, which omits")
    assert.equal(creditAfterReading(facts, READING(2), "cp084-unit", undefined, undefined, undefined, "current", ROUTES.gpt).pre, 1000,
        "CONTROL: a known non-Anthropic route keeps the stored credit")
})

test("T-8 (b) a pre-update converted-as-ordinary removal stays credited, and the reading covering its revision prunes it", () => {
    // Converted reasoning was priced as ORDINARY before the update; re-guarding cannot tell it from ordinary content.
    const facts = storedFacts(scoped({ ordinary: 900, reasoning: 0, framing: 100 }))
    for (const route of Object.values(ROUTES))
        assert.equal(creditAfterReading(facts, READING(2), "cp084-unit", undefined, undefined, undefined, "current", route).pre, 1000)
    pruneAccountingFacts(facts, READING(3))
    assert.equal(facts.commits.size, 0, "the covering reading prunes it")
    assert.equal(creditAfterReading(facts, READING(3), "cp084-unit", undefined, undefined, undefined, "current", ROUTES.anthropic).pre, 0)
})

test("T-8 (c) an unscoped stored pre keeps its value until the reading that covers it", () => {
    const facts = storedFacts({ total: 700, pre: 700, post: 0, counter: "cp084-unit", raw: { total: 700, pre: 700, post: 0 } })
    for (const route of Object.values(ROUTES))
        assert.equal(creditAfterReading(facts, READING(2), "cp084-unit", undefined, undefined, undefined, "current", route).pre, 700)
    pruneAccountingFacts(facts, READING(3))
    assert.equal(creditAfterReading(facts, READING(3), "cp084-unit", undefined, undefined, undefined, "current", ROUTES.anthropic).pre, 0)
})

// ---------------------------------------------------------------------------------------------------------------
// T-3 kernel half and T-9: `guardQueueApplication` and `prepareApplicationBaseline` (the HOLD baseline execute
// installs), shared by the v2 execute path, on the cp054 production fixture.
// ---------------------------------------------------------------------------------------------------------------

type KernelRoute = "anthropic" | "unknown" | "neutral"
async function kernelFixture(route: KernelRoute) {
    const modern = route === "anthropic" ? await injectedModernRegistry() : undefined
    const f = modern ? productionFixture({ identity: INJECTED_OPUS_ALIAS_IDENTITY, ordinaryCounters: modern.registry }) : productionFixture()
    f.raw.find((m) => m.info.id === "R1")!.parts.push({ id: "reason", type: "reasoning", text: REASONING } as any)
    // Unknown: no serving model, and the latest eligible user message has no model.
    if (route === "unknown") for (const m of f.raw.filter((m) => m.info.role === "user")) delete (m.info as any).model
    assert.equal(omitsReasoningCredit(resolveRemovalRoute(f.state, f.raw)), route !== "neutral", "premise: the route")
    if (route === "unknown") assert.equal(resolveRemovalRoute(f.state, f.raw), null)
    await ok(f.compress([f.outputRef("keepAA")]), "stage compress")
    assert.equal(f.state.stagedOps.length, 1)
    return f
}
function kernelGuard(f: Awaited<ReturnType<typeof kernelFixture>>) {
    const omitted = deriveCurrentCompressionSnapshot(f.state, f.raw).view.omittedMessageIds
    const prepared = prepareStagedQueue(f.state, f.raw, f.logger, measureMessageTokensFor(f.state, omitted))
    const effects = guardQueueApplication(f.state, prepared, valueQueueApplication(prepared), f.raw)
    return { accounting: effects.removalAccounting!, guard: effects.removalGuard! }
}

type Scope = ScopedRemovalAccounting["pre"]
const debit = (scope: Scope, policy: boolean) => scope.removed.ordinary + scope.removed.framing + (policy ? 0 : scope.removed.reasoning) - scope.added
const KERNEL_BASE = 10_001 // the cp054 fixture's accepted reading: input 10,000 + output 1

/** Execute through the real tool, capturing the effects the commit seam receives: `guardQueueApplication`'s
 * accounting and guard, after `prepareApplicationBaseline` has set the HOLD baseline (execute.ts persist step). */
async function executeCaptured(f: Awaited<ReturnType<typeof kernelFixture>>) {
    let effects: any
    const commit = f.context.commitPolicyGraph!
    f.context.commitPolicyGraph = async (input: any) => { effects = input.effects; return commit(input) }
    await ok(f.execute(), "execute")
    assert.equal(f.state.stagedOps.length, 0, "the queue applied")
    assert.ok(effects?.removalAccounting && effects.removalGuard, "the commit seam received the guarded effects")
    return { accounting: effects.removalAccounting as ScopedRemovalAccounting, guard: effects.removalGuard as RemovalAdjustment }
}

for (const route of ["anthropic", "unknown", "neutral"] as const)
    test(`T-3 guardQueueApplication + HOLD ${route}: ${route === "neutral" ? "CONTROL credits the reasoning" : "base - (ordinary + framing) + additions, reasoning debit 0"}`, async (t) => {
        const f = await kernelFixture(route)
        const policy = route !== "neutral"
        // The guard itself, valued on the staged queue.
        const unit = kernelGuard(f)
        assert.ok(unit.accounting.pre.removed.reasoning > 500, "premise: reasoning removed before the reading")
        assert.equal(unit.guard.preDelta, debit(unit.accounting.pre, policy))
        assert.equal(unit.guard.postDelta, debit(unit.accounting.post, policy))
        assert.equal(unit.guard.preCount, KERNEL_BASE - debit(unit.accounting.pre, policy))
        assert.equal(unit.guard.withheldCredit, false, "the policy alone sets no mark")
        // Execute: the same rule on the bound application, and the HOLD it installs.
        const { accounting, guard } = await executeCaptured(f)
        assert.ok(accounting.pre.removed.reasoning > 500)
        assert.equal(guard.preDelta, debit(accounting.pre, policy), "installed pre: ordinary + framing - additions, reasoning debit 0")
        assert.equal(guard.postDelta, debit(accounting.post, policy))
        assert.equal(guard.preCount, KERNEL_BASE - debit(accounting.pre, policy))
        assert.equal(guard.withheldCredit, false)
        assert.equal(f.state.contextAwareness.lastTokenCount, guard.count, "the installed figure is the guarded count")
        assert.equal(f.state.contextAwareness.postManagementBaseline!.baselineCount, guard.baselineCount,
            "prepareApplicationBaseline's HOLD baseline")
        t.diagnostic(JSON.stringify({ route, accounting, guard }))
    })

test("T-9 unknown route vs known neutral route, same counter and content: the producer folds the wrapper, the guard and HOLD credit no reasoning", async () => {
    const unknown = await kernelFixture("unknown"), known = await kernelFixture("neutral")
    const a = unknown.state.stagedOps[0], b = known.state.stagedOps[0]
    assert.ok(a.tool === "compress" && b.tool === "compress")
    const x = a.removedComponents!, y = b.removedComponents!
    assert.equal(x.ordinary, y.ordinary)
    assert.equal(x.reasoning, y.reasoning + 12, "one reasoning block's 12-token wrapper moves with the reasoning (C-7)")
    assert.equal(x.framing, y.framing - 12)
    assert.equal(a.liveRemoved, b.liveRemoved, "the total never changes")
    await executeCaptured(unknown); await executeCaptured(known)
    assert.equal(unknown.state.contextAwareness.lastTokenCount! - known.state.contextAwareness.lastTokenCount!, y.reasoning + 12,
        "the unknown route's installed figure keeps the reasoning and its wrapper that the known route credits")
})

// ---------------------------------------------------------------------------------------------------------------
// T-12: near-threshold phase close (optimize, capacity phase, close line 80% of the usable window).
// ---------------------------------------------------------------------------------------------------------------

async function executedPhase(usable: number) {
    const { h, ref } = await thinkingSession(CLAUDE, { usable })
    const result = await stageAndExecute(h, ref, "_t12")
    await h.complete("msg_execute_t12", undefined, [tool("call_execute_t12", result, "execute-management", {})])
    const after = await ok(h.prepare("msg_after_t12"), "first request after the application")
    return { h, after }
}

for (const placement of ["near", "both-below"] as const)
    test(`T-12 ${placement === "near" ? "near the close line: credit 0 keeps the phase open until a qualifying reading falls below it" : "CONTROL both figures below the line: the phase closes as today"}`, async (t) => {
        // Probe at a window that keeps the phase open either way, for the post-application figure and the omission.
        const probe = await executedPhase(READING_TOTAL)
        let figure: number, reasoning: number, remaining: number
        try {
            const { delta, removal } = await appliedDelta(probe.h)
            reasoning = removal.pre.removed.reasoning
            remaining = removal.pre.removed.ordinary + removal.pre.removed.framing - removal.pre.added
            assert.ok(reasoning > 500 && remaining > 500, "premise: both reasoning and ordinary content are removed")
            assert.equal(probe.h.state().contextAwareness.managementPhaseActive, true, "premise: the probe phase is open")
            // The credit-0 figure, from guard-independent quantities: the probe's figure plus whatever its installed pre
            // credited beyond ordinary + framing - additions (zero when the policy holds).
            figure = probe.h.state().contextAwareness.lastTokenCount! + (delta.pre - remaining)
        } finally { await probe.h.close() }
        // The line: between the credit-0 figure and the raw-credit figure (near), or between the credit-0 figure and
        // the pre-application figure (both below).
        const line = placement === "near" ? figure - reasoning / 2 : figure + remaining / 2
        const usable = Math.round(line / 0.795)
        const { h } = await executedPhase(usable)
        try {
            const count = () => h.state().contextAwareness.lastTokenCount!
            const pct = () => Math.round((count() / usable) * 100)
            t.diagnostic(JSON.stringify({ placement, figure, reasoning, remaining, line, usable, count: count(), pct: pct() }))
            if (placement === "both-below") {
                assert.equal(h.state().contextAwareness.managementPhaseActive, false, "below the line, execute closes the phase")
                assert.ok(pct() < 80, "premise: the credit-0 figure is below the line")
                return
            }
            assert.equal(h.state().contextAwareness.managementPhaseActive, true, "credit 0 stays above the line: the phase stays open")
            assert.ok(pct() >= 80 && Math.round(((count() - reasoning) / usable) * 100) < 80,
                "premise: placed between the credit-0 figure and the raw-credit figure")
            // A usage-less completion, and a retry after a rejected attempt, supply no qualifying reading.
            await h.complete("msg_after_t12", undefined, [{ type: "text", text: "no usage" }], { finish: "stop" })
            await ok(h.prepare("msg_retry_t12"), "prepare")
            await ok(h.prepare("msg_retry_t12", 1), "retry after a rejected attempt")
            assert.equal(h.state().contextAwareness.managementPhaseActive, true, "no qualifying reading: no forced closure")
            // A qualifying reading still above the line keeps it open, even across a turn end.
            const above = Math.ceil(usable * 0.81)
            await h.complete("msg_retry_t12", above, [{ type: "text", text: "above" }], { finish: "stop" })
            await ok(h.prepare("msg_above_t12"), "prepare")
            assert.equal(h.state().contextAwareness.managementPhaseActive, true, "a reading above the line keeps the phase open")
            // A qualifying reading below the line closes it, at the same ordinary exit (a turn end) that could not close
            // it above the line. The execute signal was spent while the figure stood above the line, so closure below
            // it follows the exit hierarchy (turn end, sunset or another execute), not the reading by itself.
            await h.complete("msg_above_t12", Math.floor(usable * 0.7), [{ type: "text", text: "below" }], { finish: "stop" })
            await ok(h.prepare("msg_below_t12"), "prepare")
            assert.ok(pct() < 80, "premise: the reading is below the line")
            assert.equal(h.state().contextAwareness.managementPhaseActive, false, "a qualifying reading below the line closes the phase")
        } finally { await h.close() }
    })
