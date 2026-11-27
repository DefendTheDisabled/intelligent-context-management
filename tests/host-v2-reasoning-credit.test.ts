/**
 * CP-ctx-084 (Revision 3) section 8, the v2 consumer rows: T-3, T-3b, T-8 (a)-(c), T-9 (guard, floor and the
 * compress producer's wrapper fold), T-12 and T-13. The kernel rows are tests/claude-reasoning-removal-credit.test.ts
 * and the agent-facing preview is tests/claude-reasoning-preview.test.ts.
 *
 * Review 2026-11-13T20-15 (findings 1-3) added: the five `creditAfterReading` callers' route wiring, each driven to
 * a pending stored reasoning credit that changes its figure ("T-8 consumer"); zero and negative relief at the floor
 * consumer ("T-3b counts-only consumer"); and T-13 across the actual overflow trigger.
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
import { buildOverflowDirectiveText } from "../lib/messages/overflow-protection"
import { createSessionState } from "../lib/state/state"
import type { WithParts } from "../lib/state/types"
import type { OverflowTokenCounter } from "../lib/token-utils"
import { omitsReasoningCredit, resolveRemovalRoute } from "../lib/messages/reasoning-credit"
import { GUARDED_STRUCTURE_REVISION, REMOVAL_GUARD_QUALIFIER, type RemovalAdjustment, type ScopedRemovalAccounting } from "../lib/accounting/removal-guard"
import { guardQueueApplication } from "../lib/tools/guarded-queue-accounting"
import { prepareStagedQueue, valueQueueApplication } from "../lib/state/staged-queue"
import { createCompressTool, measureMessageTokensFor } from "../lib/tools/compress"
import { createPruneTool } from "../lib/tools/prune"
import { createExecuteTool } from "../lib/tools/execute"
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
async function thinkingSession(model: A3Model | undefined, options: { reasoning?: boolean; usable?: number; total?: number } = {}) {
    // `total` is the synthetic reading every response reports (the fixture's readings are not derived from content),
    // which is how the contradiction tests below place the reading-relative base.
    const total = options.total ?? READING_TOTAL
    const h = await createA3Fixture({ ...(model ? { model } : {}), initialTotal: total })
    h.window(options.usable ?? total, 1_000_000)
    await ok(h.prepare("msg_think"), "prepare think")
    assert.equal(h.state().contextAwareness.managementPhaseActive, true, "premise: the capacity phase is open from the first request")
    await h.complete("msg_think", total, [...(options.reasoning === false ? [] : [{ type: "reasoning", text: REASONING }]),
        { type: "text", text: CONCLUSION }])
    await ok(h.prepare("msg_anchor"), "prepare anchor")
    await h.complete("msg_anchor", total, [{ type: "text", text: "anchor reply" }])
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

async function floorScenario(model: A3Model | undefined, options: { margins?: [number, number]; summary?: string } = {}) {
    const { h, ref } = await thinkingSession(model)
    const summary = options.summary ?? SUMMARY
    h.config.contextAwareness.overflowProtection.safetyMargin = options.margins?.[0] ?? 0
    h.config.contextAwareness.overflowProtection.operationalRoom = options.margins?.[1] ?? 0
    await ok(h.stage(summary, ref, "_floor"), "stage")
    assert.equal(h.state().stagedOps.length, 1)
    await h.complete("msg_stage_floor", undefined, [tool("call_stage_floor", "staged", "compress", { topic: "primary evidence",
        content: { startId: ref, endId: ref, summary } })])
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
                // CP-ctx-094 C-4: the overflow directive reports the guard's credited relief, here also the relief spent.
                assert.equal(commit.queueApplied?.totalDelta, observation.credited, "the applied queue's reported figure is the credited relief")
                assert.equal(observation.credited, observation.relief, "premise: no contradicted debit, so credited and spent agree")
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

/**
 * Re-project request `id` with the overflow TRIGGER moved onto it: `safetyMargin` lowers the trigger to
 * `figure - need` (operational room 0, so the recovery target is the trigger), and the prepare-mode need is
 * exactly `need`. The re-projection is a retry of the same row, so the figure is unchanged.
 */
async function placeTrigger(h: A3Fixture, id: string, attempt: number, need: number) {
    const before = h.services.accounting.getFrame(h.sid)!
    const cfg = h.config.contextAwareness.overflowProtection
    cfg.operationalRoom = 0
    cfg.safetyMargin = before.projection!.effectiveBoundary - (before.figure - need)
    const step = await ok(h.prepare(id, attempt), "re-project with the trigger placed")
    const frame = h.services.accounting.getFrame(h.sid)!
    assert.equal(frame.figure, before.figure, "premise: the same request figure")
    assert.equal(frame.projection!.triggerThreshold, before.figure - need, "premise: the placed trigger")
    assert.equal(frame.projection!.recoveryTarget, before.figure - need, "premise: the recovery target is the trigger")
    return { step, frame }
}
const prepareFloor = (h: A3Fixture, figure: number) => ({ sessionID: h.sid, revision: h.core.drive.snapshot().revision, projected: figure,
    tailSeq: h.core.drive.snapshot().rows.at(-1)!.seq, mode: "prepare" as const })

// T-13: the near-trigger floor, v2 tier zero with Core's projection (prepare mode). Near: the request is placed
// ACROSS the actual overflow trigger (`overTrigger`), with the need between the guarded relief and the raw relief:
// credit 0 leaves need > 0 and withholding is selected; raw credit would select none. Control: the same request
// genuinely below the trigger, where the floor has no need and withholds nothing, either way.
for (const near of [true, false])
    test(`T-13 prepare floor ${near ? "across the trigger: credit 0 leaves residual need and withholding is selected" : "CONTROL below the trigger: no withholding"}`, async (t) => {
        // Probe (guard-independent): the raw valuation tier zero prices, in the projection counter, for a request
        // just over the trigger (need 1).
        const probe = await floorScenario(CLAUDE)
        let raw: number, reasoning: number, figure: number
        try {
            const { frame } = await placeTrigger(probe.h, "msg_floor", 1, 1)
            figure = frame.figure
            const { floor, seen } = observedFloor(probe.h, "ordinary")
            await ok(floor.floor(prepareFloor(probe.h, figure)), "probe floor")
            raw = recoveryObservation(seen, frame.counter).delta.raw!.total
            reasoning = frame.counter.countBatch([REASONING])
            assert.ok(reasoning > 500 && raw > reasoning, "premise: the queue removes priced reasoning")
        } finally { await probe.h.close() }
        // Credit 0: tier zero relieves raw - reasoning. Near: the need sits halfway into the omitted reasoning.
        const relief = raw - reasoning
        const need = relief + Math.floor(reasoning / 2)
        const run = await floorScenario(CLAUDE)
        try {
            if (!near) {
                const step = run.step, frame = run.h.services.accounting.getFrame(run.h.sid)!
                assert.equal(step.projection.overTrigger, false, "the control request is below the trigger")
                assert.ok(frame.figure < frame.projection!.triggerThreshold)
                const { floor } = observedFloor(run.h, "ordinary")
                assert.deepEqual(await ok(floor.floor(prepareFloor(run.h, frame.figure)), "floor"), {}, "no need: no batch, so nothing withheld")
                return
            }
            const { step, frame } = await placeTrigger(run.h, "msg_floor", 1, need)
            assert.equal(frame.figure, figure, "premise: the probe's request figure")
            assert.equal(step.projection.overTrigger, true, "the request is across the actual overflow trigger")
            const { floor, seen } = observedFloor(run.h, "ordinary")
            const offered = await ok(floor.floor(prepareFloor(run.h, figure)), "floor")
            assert.ok(offered.commit && lastOffer(run.h).find((batch) => batch.name === "commit")!.products, "tier zero is offered")
            const withheld = offered.commit.records.filter((record: any) => record.meta?.kind === "withholding")
            assert.ok(withheld.length > 0, "credit 0 leaves need > 0: withholding is selected (raw credit would cover the need)")
            // The known-projection relief tier zero spent: the request figure less the after-application figure.
            const after = recoveryObservation(seen, frame.counter)
            assert.equal(figure - after.figure!, relief, "tier zero's after-figure keeps the omitted reasoning")
            // CP-ctx-094 C-4: the directive reports that projected relief, not the raw total the valuation also carries.
            assert.equal(lastOffer(run.h).find((batch) => batch.name === "commit")!.queueApplied?.totalDelta, relief,
                "the applied queue's reported figure is the projected relief, not the raw total")
            assert.ok(raw >= need && relief < need, "premise: raw relief would cover the need; the credit-0 relief does not")
            t.diagnostic(JSON.stringify({ near, relief, raw, reasoning, need, figure, trigger: frame.projection!.triggerThreshold, withheld: withheld.length }))
        } finally { await run.h.close() }
    })

// CP-ctx-094 C-4: a summary longer than the conclusion it replaces but shorter than the conclusion and reasoning together.
// The raw content change is positive on both routes. On the policy route the removed reasoning earns no credit, so the
// queue recovered nothing and the directive says so; reporting the raw total would say capacity was recovered. GPT
// credits the reasoning: the same queue recovers capacity and the directive states it.
const CP094_LONG_SUMMARY = "The deliberation weighed the primary evidence and carried its conclusion forward with the rationale. ".repeat(40)
for (const [route, model, policy] of [["Anthropic", CLAUDE, true], ["GPT control", GPT, false]] as const)
    test(`CP-ctx-094 C-4 ${route}: a queue whose ${policy ? "uncredited reasoning was its only net removal recovered no capacity" : "credited reasoning removal recovered capacity"}`, async (t) => {
        const run = await floorScenario(model, { summary: CP094_LONG_SUMMARY })
        try {
            const { floor, seen, counter } = observedFloor(run.h, "token-quote")
            await ok(floor.floor(lateCounts(run.h, 1)), "floor")
            const commit = lastOffer(run.h).find((batch) => batch.name === "commit")!
            assert.ok(commit?.products, "the offer applies the staged queue (tier zero)")
            const observation = recoveryObservation(seen, counter()!)
            const raw = observation.delta.raw!.total, reasoning = counter()!.countBatch([REASONING])
            assert.ok(raw > 0, `premise: the raw content change is a removal (${raw})`)
            assert.ok(raw < reasoning, `premise: without the reasoning the summary outweighs what it replaced (${raw} < ${reasoning})`)
            const reported = commit.queueApplied!.totalDelta
            assert.equal(reported, observation.credited, "the reported figure is the guard's credited relief")
            const state = run.h.state()
            state.overflowQueueAppliedThisStep = commit.queueApplied
            const text = buildOverflowDirectiveText(state, run.h.config, "refuse")
            if (policy) {
                assert.ok(reported !== null && reported <= 0, `the policy route credits no reasoning: nothing recovered (${reported})`)
                assert.match(text, /\(1 operation, no capacity recovered\) was applied first/)
            } else {
                assert.equal(reported, raw, "GPT credits the reasoning: the relief is the raw total")
                assert.match(text, /\(1 operation, ~\S+ tokens recovered\) was applied first/)
            }
            t.diagnostic(JSON.stringify({ route, raw, reasoning, reported }))
        } finally { await run.h.close() }
    })

// ---------------------------------------------------------------------------------------------------------------
// C-5 at the floor CONSUMER (`countsOnlyRelief`, floor.ts): an observed relief of exactly 0 is spent as 0 (never
// mistaken for a missing one), and a negative relief raises the selection need by its absolute value.
// ---------------------------------------------------------------------------------------------------------------

/** Stage a prune of `ids` from a fresh assistant row, as the fixture's `stage` does for compress. */
async function stagePrune(h: A3Fixture, model: A3Model, ids: string[], suffix: string) {
    const id = `msg_stage${suffix}`, call = `call_stage${suffix}`, args = { ids }
    await ok(h.prepare(id), "prepare the staging row")
    const created = (h.core.drive.snapshot().clock + 1) * 100
    h.append({ id, type: "assistant", agent: "build", model, time: { created, completed: created + 1 },
        content: [tool(call, "staged", "prune", args)], finish: "tool-calls" })
    const result = String(await ok(createPruneTool(h.toolContext).execute(args, h.invocation(id, call)), "stage prune"))
    assert.equal(h.state().stagedOps.length, 1, `the prune is staged: ${result}`)
    return result
}
const settleExecute = (h: A3Fixture, suffix: string) =>
    h.complete(`msg_execute${suffix}`, undefined, [tool(`call_execute${suffix}`, "Executed.", "execute-management", {})])

/** A remaining-debit contradiction that adds nothing: a prune of the compressed block that a later 10-token reading
 * wholly covers. The block's debit exceeds that reading, so on the policy route the guard withholds the whole debit
 * and the relief is exactly 0, while the raw total stays positive. */
const LOW_READING = 10
async function zeroReliefScenario() {
    const { h, ref } = await thinkingSession(CLAUDE)
    try {
        h.config.contextAwareness.overflowProtection.safetyMargin = 0
        h.config.contextAwareness.overflowProtection.operationalRoom = 0
        await stageAndExecute(h, ref, "_z1")
        await settleExecute(h, "_z1")
        await ok(h.prepare("msg_low"), "prepare low")
        await h.complete("msg_low", LOW_READING, [{ type: "text", text: "low reading" }])
        h.window(LOW_READING, 1_000_000)
        await stagePrune(h, CLAUDE, ["b1"], "_zero")
        await h.complete("msg_stage_zero", undefined, [tool("call_stage_zero", "staged", "prune", { ids: ["b1"] })])
        await ok(h.prepare("msg_zero"), "prepare the floor request")
        assert.equal((await h.reading())!.assistantMessageID, "msg_low", "premise: the low reading covers the compress")
        return h
    } catch (error) { await h.close(); throw error }
}

for (const valuer of ["token-quote", "ordinary"] as const)
    test(`T-3b counts-only consumer, ${valuer} valuer: an observed relief of exactly 0 is spent as 0, not refused as missing`, async (t) => {
        const h = await zeroReliefScenario()
        try {
            const { floor, seen, counter } = observedFloor(h, valuer)
            const offered = await ok(floor.floor(lateCounts(h, 1)), "floor with a zero relief")
            const observation = recoveryObservation(seen, counter()!)
            assert.ok(observation.delta.raw!.total > 0, "premise: the raw total is positive")
            assert.equal(observation.relief, 0, "the guarded relief is exactly 0 (remaining-debit contradiction, no additions)")
            assert.ok(offered.commit && lastOffer(h).find((batch) => batch.name === "commit")!.products, "tier zero is offered")
            const saved = withheldSavings(h, offered.commit.records, counter()!)
            assert.ok(saved.length > 0, "the whole need remains: withholding is selected")
            t.diagnostic(JSON.stringify({ valuer, relief: observation.relief, raw: observation.delta.raw, saved }))
        } finally { await h.close() }
        // CONFUSABLE CONTROL: the same scene with the observation withheld is the missing-relief refusal.
        const control = await zeroReliefScenario()
        try {
            const { floor } = observedFloor(control, valuer, true)
            await assert.rejects(async () => floor.floor(lateCounts(control, 1)), /emitted no counts-only relief under the reasoning-credit policy/)
        } finally { await control.close() }
    })

/** An additive queue: the summary is longer than the guarded debit it replaces, so the relief is negative. */
const LONG_SUMMARY = "The deliberation weighed each item of the primary evidence in turn and recorded why it mattered. ".repeat(140)
for (const valuer of ["token-quote", "ordinary"] as const)
    test(`T-3b counts-only consumer, ${valuer} valuer: a negative relief raises the selection need by its absolute value`, async (t) => {
        // Probe: the relief and the first (most recent) candidate's saving, at need 1.
        const probe = await floorScenario(CLAUDE, { summary: LONG_SUMMARY })
        let relief: number, first: number
        try {
            const { floor, seen, counter } = observedFloor(probe.h, valuer)
            const offered = await ok(floor.floor(lateCounts(probe.h, 1)), "probe floor")
            relief = recoveryObservation(seen, counter()!).relief!
            assert.ok(relief < 0, `premise: the queue is additive (relief ${relief})`)
            const saved = withheldSavings(probe.h, offered.commit!.records, counter()!)
            assert.equal(saved.length, 1, "premise: one candidate covers 1 + |relief|")
            first = saved[0]
            assert.ok(first > -relief, "premise: that candidate alone covers 1 + |relief|")
        } finally { await probe.h.close() }
        // The need is covered by the first candidate alone, but not once the negative relief is added to it.
        const need = first - Math.floor(-relief / 2)
        const run = await floorScenario(CLAUDE, { summary: LONG_SUMMARY })
        try {
            const { floor, seen, counter } = observedFloor(run.h, valuer)
            const offered = await ok(floor.floor(lateCounts(run.h, need)), "floor")
            assert.equal(recoveryObservation(seen, counter()!).relief, relief, "premise: the same relief")
            const saved = withheldSavings(run.h, offered.commit!.records, counter()!)
            const total = saved.reduce((sum, value) => sum + value, 0)
            assert.ok(total >= need - relief, `selection covers need + |relief| (${need} + ${-relief}); withheld ${JSON.stringify(saved)}`)
            assert.ok(saved.length > 1, "need alone would be covered by one candidate; need + |relief| takes another")
            t.diagnostic(JSON.stringify({ valuer, relief, first, need, saved }))
        } finally { await run.h.close() }
    })

// ---------------------------------------------------------------------------------------------------------------
// C-3's five `creditAfterReading` callers pass the request's route (review finding 1). Each scene leaves a SCOPED
// stored removal with reasoning PENDING (no newer reading covers it) where that caller re-guards it, so on a known
// GPT route the caller must keep the stored reasoning credit (an absent route is unknown and would omit it). The
// Anthropic arm is the policy-on control.
// ---------------------------------------------------------------------------------------------------------------

/** All stored application valuations, oldest first. */
async function appliedDeltas(h: A3Fixture) {
    const view = await h.core.domain.view(h.sid, { presented: false })
    return view.commits.filter((entry) => (entry.delta as AccountingDelta | undefined)?.raw)
        .map((entry) => ({ revision: entry.revision, delta: decodeAccountingDelta(entry.delta)! }))
        .map(({ revision, delta }) => ({ revision, delta, removal: delta.scopes!.find((scope) => scope.removal)!.removal! }))
}
const removedDebit = (removal: RemovalAdjustmentLike, reasoning = true) =>
    removal.pre.removed.ordinary + removal.pre.removed.framing + (reasoning ? removal.pre.removed.reasoning : 0)
type RemovalAdjustmentLike = NonNullable<NonNullable<AccountingDelta["scopes"]>[number]["removal"]>
/** One compress of the reasoning row, executed, its row completed with a constant output. */
async function firstApplication(h: A3Fixture, ref: string, suffix = "_1") {
    await stageAndExecute(h, ref, suffix)
    await settleExecute(h, suffix)
    const [first] = await appliedDeltas(h)
    const reasoning = first.removal.pre.removed.reasoning
    return { ...first, reasoning, remaining: removedDebit(first.removal, false) - first.removal.pre.added }
}
const ROUTE_ARMS = [["GPT", GPT, false], ["Anthropic control", CLAUDE, true]] as const

/**
 * The kernel re-guards pending stored credit when its figure stands on a provider reading rather than an installed
 * HOLD (a HOLD absorbs the applications through `heldThrough`; a cold restart's re-enrollment excludes earlier
 * ones). That is the settle path: Core accepted the application but ICM's install failed, so the next preparation
 * reloads live state from Core with no HOLD (driver-services.ts), and the kernel projects the reading less the
 * accepted application's stored removal, re-guarded on the request's route. Differential arms (with and without
 * the reasoning part) isolate the reasoning's share.
 */
for (const [route, model, policy] of ROUTE_ARMS)
    test(`T-8 consumer (kernel): after an install fault the ${route} projection spends the accepted application's stored removal ${policy ? "without" : "with"} its reasoning`, async (t) => {
        const arms = [await thinkingSession(model), await thinkingSession(model, { reasoning: false })]
        try {
            const bases: number[] = [], firsts = []
            for (const { h, ref } of arms) {
                await ok(h.stage(SUMMARY, ref, "_k"), "stage")
                await ok(h.prepare("msg_execute_k"), "prepare the executing row")
                h.append({ id: "msg_execute_k", type: "assistant", agent: "build", model, content: [{ type: "tool", id: "call_execute_k",
                    name: "execute-management", state: { status: "running", input: {}, metadata: {} }, time: { created: (h.core.drive.snapshot().clock + 1) * 100 } }] })
                // The bridge's real application, faulted after Core accepted it (host-v2-lane-recovery.test.ts).
                const real = h.toolContext.commitPolicyGraph!
                const faulty: typeof real = async (...args) => {
                    const accepted = await real(...args)
                    if (!accepted) return accepted
                    return { ...accepted, beforeInstall: () => { accepted.beforeInstall?.(); throw new Error("planted install fault after Core accepted the application") } }
                }
                const outcome = await createExecuteTool({ ...h.toolContext, commitPolicyGraph: faulty }).execute({}, h.invocation("msg_execute_k", "call_execute_k"))
                    .then((value) => String(value), (error) => `rejected: ${String(error)}`)
                await settleExecute(h, "_k")
                const [first] = await appliedDeltas(h)
                assert.ok(first, `premise: Core accepted the application (${outcome})`)
                firsts.push({ ...first, reasoning: first.removal.pre.removed.reasoning,
                    remaining: removedDebit(first.removal, false) - first.removal.pre.added })
                await ok(h.prepare("msg_next_k"), "the settling preparation")
                const reading = (await h.reading())!
                assert.equal(reading.assistantMessageID, "msg_anchor", "premise: no newer reading covers the application")
                assert.equal(h.state().contextAwareness.postManagementBaseline, null, "premise: no HOLD absorbs it")
                const frame = h.services.accounting.getFrame(h.sid)!
                t.diagnostic(JSON.stringify({ route, outcome, reasoning: first.removal.pre.removed.reasoning, pre: first.delta.pre,
                    components: frame.projection!.components, figure: frame.figure, D: h.state().contextAwareness.lastTokenCount,
                    provenance: h.state().contextAwareness.lastTokenCountProvenance }))
                bases.push(frame.projection!.components.baseTokens)
            }
            assert.ok(firsts[0].reasoning > 500 && firsts[1].reasoning === 0, "premise: the arms differ by the reasoning")
            assert.equal(firsts[0].remaining, firsts[1].remaining, "premise: and only by it")
            assert.equal(bases[0] - bases[1], policy ? 0 : -firsts[0].reasoning,
                "the projection's base spends the stored reasoning credit only off the policy route")
        } finally { for (const { h } of arms) await h.close() }
    })

for (const [route, model, policy] of ROUTE_ARMS)
    test(`T-8 consumer (installation): a second application's ${route} installation spends the first's pending reasoning credit ${policy ? "as 0" : "as stored"}`, async (t) => {
        // Differential arms: the same session with and without the reasoning part. The second application (a
        // compress of msg0001) is identical in both, so only the first's pending credit differs.
        const arms = [await thinkingSession(model), await thinkingSession(model, { reasoning: false })]
        try {
            const counts: number[] = [], firsts = [], seconds = []
            for (const { h, ref } of arms) {
                firsts.push(await firstApplication(h, ref))
                await stageAndExecute(h, "msg0001", "_2")
                counts.push(h.state().contextAwareness.lastTokenCount!)
                seconds.push((await appliedDeltas(h)).at(-1)!)
                assert.equal((await h.reading())!.assistantMessageID, "msg_anchor", "premise: the first application is still pending")
            }
            assert.ok(firsts[0].reasoning > 500 && firsts[1].reasoning === 0, "premise: the arms differ by the reasoning")
            assert.equal(firsts[0].remaining, firsts[1].remaining, "premise: and only by it")
            assert.deepEqual(seconds[0].removal, seconds[1].removal, "premise: the second application is identical")
            assert.equal(seconds[0].delta.pre, seconds[1].delta.pre)
            t.diagnostic(JSON.stringify({ route, counts, reasoning: firsts[0].reasoning, second: seconds[0].removal }))
            assert.equal(counts[0] - counts[1], policy ? 0 : -firsts[0].reasoning,
                "the installed HOLD spends the first application's stored reasoning credit only off the policy route")
        } finally { for (const { h } of arms) await h.close() }
    })

/**
 * The value and floor-composition callers spend the stored credit only as their removal guard's BASIS (reading
 * minus pending credit), so the scene places the reading T where the route decides a contradiction: on GPT, base
 * = T - (remaining + reasoning) falls half the reasoning BELOW the new removal's debit (contradicted: debits
 * withheld), while an omitted reasoning credit would leave base = T - remaining half the reasoning ABOVE it
 * (healthy). On the policy route the base is T - remaining: healthy. `debitOf` probes the new removal at 15,000.
 */
const placedReading = (first: { remaining: number; reasoning: number }, newDebit: number) =>
    first.remaining + first.reasoning + newDebit - Math.floor(first.reasoning / 2)

for (const [route, model, policy] of ROUTE_ARMS)
    test(`T-8 consumer (value): a second application's ${route} guard basis spends the first's pending reasoning credit ${policy ? "as 0" : "as stored"}`, async (t) => {
        const second = async (total?: number) => {
            const session = await thinkingSession(model, total === undefined ? {} : { total, usable: Math.floor(total / 2) })
            try {
                const first = await firstApplication(session.h, session.ref)
                const result = await stageAndExecute(session.h, "msg0001", "_2")
                const last = (await appliedDeltas(session.h)).at(-1)!
                assert.equal((await session.h.reading())!.assistantMessageID, "msg_anchor", "premise: the first application is still pending")
                return { first, last, result, D: session.h.state().contextAwareness.lastTokenCount }
            } finally { await session.h.close() }
        }
        const probe = await second()
        const total = placedReading(probe.first, removedDebit(probe.last.removal))
        const run = await second(total)
        const newDebit = removedDebit(run.last.removal), added = run.last.removal.pre.added
        assert.equal(run.first.reasoning, probe.first.reasoning, "premise: the same stored reasoning")
        assert.ok(total - run.first.remaining - run.first.reasoning < newDebit && newDebit <= total - run.first.remaining,
            "premise: the route decides the contradiction")
        t.diagnostic(JSON.stringify({ route, total, first: run.first.delta.pre, newDebit, added, pre: run.last.delta.pre, raw: run.last.delta.raw, result: run.result }))
        assert.equal(run.last.delta.raw!.pre, newDebit - added, "premise: the raw valuation")
        assert.equal(run.last.delta.pre, policy ? newDebit - added : -added, policy
            ? "policy route: the basis omits the stored reasoning credit, so the new debit is within it"
            : "GPT: the basis spends the stored reasoning credit, so the new debit contradicts it and is withheld")
    })

for (const [route, model, policy] of ROUTE_ARMS)
    test(`T-8 consumer (floor composition): a withholding batch's ${route} guard basis spends the pending reasoning credit ${policy ? "as 0" : "as stored"}`, async (t) => {
        const withhold = async (total?: number) => {
            const session = await thinkingSession(model, total === undefined ? {} : { total })
            const h = session.h
            try {
                const first = await firstApplication(h, session.ref)
                await ok(h.prepare("msg_fl"), "prepare")
                const { frame } = await placeTrigger(h, "msg_fl", 1, 1)
                assert.equal(h.state().stagedOps.length, 0, "premise: no queue, so the batch is withholding alone")
                const { floor } = observedFloor(h, "ordinary")
                const offered = await ok(floor.floor(prepareFloor(h, frame.figure)), "floor")
                assert.ok(offered.commit, "a withholding batch is offered")
                assert.equal((await h.reading())!.assistantMessageID, "msg_anchor", "premise: the first application is still pending")
                const delta = decodeAccountingDelta(offered.commit.delta)!
                const adjustment = lastOffer(h).find((entry) => entry.name === "commit")!.installation!.adjustment
                return { first, delta, adjustment }
            } finally { await h.close() }
        }
        // A withholding replaces a pre-reading output: its debit is the old output and its raw saving that debit
        // less the replacement, so the raw pre is a lower bound of the debit the guard tests.
        const probe = await withhold()
        assert.ok(probe.delta.raw!.pre > 0 && probe.delta.raw!.pre === probe.delta.pre, "premise: a healthy positive withholding at 15,000")
        const total = placedReading(probe.first, probe.delta.raw!.pre)
        const run = await withhold(total)
        const raw = run.delta.raw!.pre
        assert.equal(raw, probe.delta.raw!.pre, "premise: the same withholding")
        assert.ok(total - run.first.remaining - run.first.reasoning < raw, "premise: on GPT the debit exceeds the basis that spends the reasoning credit")
        t.diagnostic(JSON.stringify({ route, total, raw, pre: run.delta.pre, adjustment: run.adjustment }))
        if (policy) {
            assert.equal(run.delta.pre, raw, "policy route: the composition basis omits the stored reasoning credit, so the withholding is credited")
            assert.equal(run.adjustment.withheldCredit, false)
        } else {
            assert.ok(run.delta.pre <= 0, "GPT: the composition basis spends the stored reasoning credit, so the withholding debit contradicts it and only additions remain")
            assert.equal(run.adjustment.withheldCredit, true, "the contradiction is marked")
        }
    })

/**
 * The revision-price caller (`priceRevision`) prices a Core-normalized application again: its corrected valuation
 * becomes the stored delta and arms the HOLD. The scene: a second compress over msg_goal..msg_body whose goal row
 * Core keeps at acceptance (its keep-only predicate changes between ICM's valuation and Core's commit, as in
 * host-v2-suspended-retry.test.ts), so ICM settles a correction priced against the reading minus the first
 * application's pending credit. The reading is placed on the CORRECTED removal (msg_body alone).
 */
async function normalizedSecond<T = undefined>(model: A3Model, total?: number, after?: (h: A3Fixture) => Promise<T>) {
    const session = await thinkingSession(model, total === undefined ? {} : { total, usable: Math.floor(total / 2) })
    const h = session.h
    try {
        h.config.protectedUserMessages = false
        const first = await firstApplication(h, session.ref)
        const refs = h.state().messageRefs.byRawId, start = refs.get("msg_goal"), end = refs.get("msg_body")
        assert.ok(start && end, "the range is numbered")
        const args = { topic: "opening", content: { startId: start, endId: end, summary: SUMMARY } }
        await ok(h.prepare("msg_stage_n"), "prepare the staging row")
        const created = (h.core.drive.snapshot().clock + 1) * 100
        h.append({ id: "msg_stage_n", type: "assistant", agent: "build", model, time: { created, completed: created + 1 },
            content: [tool("call_stage_n", "staged", "compress", args)], finish: "tool-calls" })
        const staged = String(await ok(createCompressTool(h.toolContext).execute(args, h.invocation("msg_stage_n", "call_stage_n")), "stage"))
        assert.equal(h.state().stagedOps.length, 1, staged)
        // Core's keep-only predicate changes after ICM valued the batch and before Core accepts it.
        const commit = h.context.commit
        let normalized = false
        const writable = h.context as { commit: typeof commit }
        writable.commit = async (...args: Parameters<typeof commit>) => {
            if (!normalized && (args[1] as any)?.records?.some((record: any) => record.kind === "omit")) {
                normalized = true
                const goal = h.core.drive.snapshot().rows.find((row: any) => row.message.id === "msg_goal")!
                Object.assign(goal.message, { metadata: { source: "goal", goalID: "current-keeper" } })
            }
            return commit(...args)
        }
        const guardBefore = h.state().contextAwareness.postManagementBaseline?.removalGuard ?? null
        const result = String(await ok(h.execute("_n"), "execute"))
        writable.commit = commit
        // CP-ctx-085: the live HOLD the accepted correction installed.
        const guardAfter = h.state().contextAwareness.postManagementBaseline?.removalGuard ?? null
        assert.ok(normalized, "the application's batch reached Core")
        const view = await h.core.domain.view(h.sid, { presented: false })
        const original = [...view.commits].reverse().find((entry) => (entry.delta as AccountingDelta | undefined)?.raw)!
        const correction = view.commits.find((entry) => (entry.delta as any)?.correctsRevision === original.revision)
        assert.ok(original.normalized?.length, `Core normalized the batch: ${JSON.stringify(original.normalized)}`)
        assert.ok(correction, "ICM settled the normalization with a correction")
        const corrected = decodeAccountingDelta((correction.delta as any).value)!
        assert.equal((await h.reading())!.assistantMessageID, "msg_anchor", "premise: the first application is still pending")
        const D = h.state().contextAwareness.lastTokenCount
        // CP-ctx-085 T-N4: what the session does next, on the live state the correction installed.
        const next = after ? await after(h) : undefined
        return { first, result, original: decodeAccountingDelta(original.delta)!, corrected, guardBefore, guardAfter,
            removal: corrected.scopes!.find((scope) => scope.removal)!.removal!, D, next }
    } finally { await h.close() }
}

/**
 * CP-ctx-085 T-N1/T-N3 (the CP-084 recheck's reproduction). On the warm path the accepted
 * correction's effects replace the initial ones (records/tool-bridge.ts), so its installation's guard flags are what
 * the live HOLD and the execute qualifier read. The placed GPT correction is contradicted: its installation must
 * carry `withheldCredit`, arming a guarded HOLD the session did not hold before and the removal-estimate qualifier.
 * The healthy twin (unplaced) and the Anthropic control carry neither. The installed count is pinned to the value
 * the unfixed tree produced: the flags are count-neutral.
 */
/** [healthy twin D, placed run D] from this scene at `e88323e7` (before C-6), per route. */
const PINNED_UNFIXED_D: Record<string, readonly [number, number] | undefined> = {
    GPT: [12215, 2204],
    "Anthropic control": [10397, 1516],
}

for (const [route, model, policy] of ROUTE_ARMS)
    test(`CP-ctx-085 T-N1/T-N3: a normalized ${route} correction installs its own repriced guard outcome`, async (t) => {
        const probe = await normalizedSecond(model)
        const total = placedReading(probe.first, removedDebit(probe.removal))
        const run = await normalizedSecond(model, total)
        t.diagnostic(JSON.stringify({ route, total, probe: { D: probe.D, guard: probe.guardAfter, result: probe.result },
            run: { D: run.D, before: run.guardBefore, guard: run.guardAfter, pre: run.corrected.pre, raw: run.corrected.raw?.pre, result: run.result } }))
        assert.equal(probe.guardBefore, null, "premise: no guarded HOLD before the healthy twin's correction")
        assert.equal(run.guardBefore, null, "premise: no guarded HOLD before the placed correction")
        assert.equal(probe.guardAfter, null, "T-N3: the healthy correction arms no guard")
        assert.ok(!probe.result.includes(REMOVAL_GUARD_QUALIFIER), `T-N3: no qualifier: ${probe.result}`)
        if (policy) {
            assert.equal(run.guardAfter, null, "Anthropic control: the correction's basis omits the reasoning credit; no contradiction")
            assert.ok(!run.result.includes(REMOVAL_GUARD_QUALIFIER), run.result)
        } else {
            assert.ok(run.corrected.pre < 0 && run.corrected.raw!.pre > 0, "premise: the placed GPT correction is contradicted")
            // The corrected removal (msg_body) holds no reasoning, so the contradiction is in its ordinary remainder:
            // the guard's degraded case (removal-guard.ts `degraded`), which value() would also carry. Both bits pinned.
            assert.equal(run.removal.pre.removed.reasoning, 0, "premise: the corrected removal holds no reasoning")
            assert.deepEqual(run.guardAfter, { structureRevision: GUARDED_STRUCTURE_REVISION, degraded: true },
                "T-N1: the contradicted correction arms a guarded, degraded HOLD")
            assert.ok(run.result.endsWith(REMOVAL_GUARD_QUALIFIER), `T-N1: the execute result carries the qualifier: ${run.result}`)
        }
        const pinned = PINNED_UNFIXED_D[route]
        if (pinned) assert.deepEqual([probe.D, run.D], pinned, "T-N3: the installed counts are the unfixed tree's")
        if (!policy) assert.deepEqual([run.corrected.raw!.pre, run.corrected.pre], [2049, -31],
            "premise: the placed GPT correction's raw and guarded valuations (CP-ctx-085 §1.3; the CP-084 recheck's reproduction)")
    })

/**
 * CP-ctx-085 T-N4: the consequence of the guard T-N1 installs. The next strictly newer reading, above the held
 * occupancy, releases the guarded HOLD (sync.ts: `delta > 0 && !(baseline?.removalGuard && released)`): the session
 * adopts the reading and does not charge the jump from the held figure as new work. The same live state and the
 * same reading with only `removalGuard` removed (what an installation without the flags leaves) charges it.
 */
const RELEASE_JUMP = 5_000
test("CP-ctx-085 T-N4: the next qualifying reading releases the normalized correction's guarded HOLD without charging the jump as work", async (t) => {
    const probe = await normalizedSecond(GPT)
    const total = placedReading(probe.first, removedDebit(probe.removal))
    const release = (dropGuard: boolean) => async (h: A3Fixture) => {
        const baseline = h.state().contextAwareness.postManagementBaseline
        assert.ok(baseline?.active && baseline.removalGuard, "premise: T-N1's guarded HOLD is live")
        if (dropGuard) delete (baseline as { removalGuard?: unknown }).removalGuard
        await ok(h.prepare("msg_next"), "prepare next")
        const held = h.state().contextAwareness.lastTokenCount!
        const counterBefore = h.state().accumulationCounter
        const reading = held + RELEASE_JUMP
        await h.complete("msg_next", reading, [{ type: "text", text: "next reply" }])
        await ok(h.prepare("msg_after"), "prepare after the reading")
        const state = h.state()
        return { held, reading, counterBefore, counter: state.accumulationCounter, count: state.contextAwareness.lastTokenCount,
            baseline: state.contextAwareness.postManagementBaseline, provenance: state.contextAwareness.lastTokenCountProvenance,
            accumulate: h.config.contextAwareness.enabled }
    }
    const guarded = (await normalizedSecond(GPT, total, release(false))).next!
    const dropped = (await normalizedSecond(GPT, total, release(true))).next!
    t.diagnostic(JSON.stringify({ total, guarded, dropped }))
    for (const arm of [guarded, dropped]) {
        assert.equal(arm.accumulate, true, "premise: the session accumulates work")
        assert.equal(arm.count, arm.reading, "the reading is adopted")
        assert.equal(arm.baseline, null, "the HOLD is released")
    }
    assert.deepEqual([guarded.held, guarded.counterBefore], [dropped.held, dropped.counterBefore], "premise: the arms differ only by the guard")
    assert.equal(guarded.counter, guarded.counterBefore, "the released guarded HOLD's jump is not charged as work")
    assert.equal(dropped.counter, dropped.counterBefore + RELEASE_JUMP, "control: without the guard flag the jump is charged")
})

for (const [route, model, policy] of ROUTE_ARMS)
    test(`T-8 consumer (revision price): a normalized application's ${route} correction spends the pending reasoning credit ${policy ? "as 0" : "as stored"}`, async (t) => {
        const probe = await normalizedSecond(model)
        assert.equal(probe.removal.pre.removed.reasoning, 0)
        const total = placedReading(probe.first, removedDebit(probe.removal))
        const run = await normalizedSecond(model, total)
        const newDebit = removedDebit(run.removal), added = run.removal.pre.added
        assert.equal(run.first.reasoning, probe.first.reasoning, "premise: the same stored reasoning")
        assert.ok(total - run.first.remaining - run.first.reasoning < newDebit && newDebit <= total - run.first.remaining,
            "premise: the route decides the corrected valuation's contradiction")
        t.diagnostic(JSON.stringify({ route, total, newDebit, added, original: { pre: run.original.pre, raw: run.original.raw },
            corrected: { pre: run.corrected.pre, raw: run.corrected.raw }, D: run.D, result: run.result }))
        assert.equal(run.corrected.raw!.pre, newDebit - added, "premise: the corrected raw valuation")
        assert.equal(run.corrected.pre, policy ? newDebit - added : -added, policy
            ? "policy route: the correction's basis omits the stored reasoning credit"
            : "GPT: the correction's basis spends the stored reasoning credit, so its debit contradicts it")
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
