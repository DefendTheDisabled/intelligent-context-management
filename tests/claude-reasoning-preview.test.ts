/**
 * CP-ctx-084 T-11 - THE AGENT-FACING PLANNED AND PROJECTED FIGURES (C-8) AND THE RENDERED CONTRACT.
 *
 * Where the removal-credit policy holds (an Anthropic-family or unknown route), ICM will not credit the
 * reasoning a compress removes, so the figures the agent judges adequacy from exclude it (C-8, D-6):
 *   - compress's "Planned reduction" (the operation's delta minus its reasoning, keeping the sibling allowance);
 *   - "Queue: ... planned" and "Projected after execution" (the composed, counted queue total minus the staged
 *     compress reasoning), on every staging result that renders them;
 *   - the reset rejection's "planned delta".
 * Counted composition is kept: fully and partly subsumed body operations, sibling estimates and negative net
 * relief. Unchanged: `liveRemoved`, statistics and every log `plannedTokens` (Operation staged, Queue executed,
 * Queue cleared, the phase-close discard log, the reset rejection log), and every rendered line on GPT and other
 * non-Anthropic routes.
 *
 * BOUNDARY FIXTURES. The rendered strings below are pinned. The policy-route strings come from the candidate
 * (CP-ctx-084 at 2f9102d9, rebased unchanged in lib/ as 15e05551). The UNCHANGED strings and the RAW numbers come
 * from running the same scenarios on the pre-change commit (5b0885c0; its rebase 9df9e8ab has an identical lib/),
 * and the candidate produced them byte for byte. The policy route's raw numbers also equal the pre-change ones.
 *
 * THE RESET FIGURE (an interpretation, kept visible). C-8 says the reset rejection's planned delta becomes "the
 * composed total minus the helper's sum"; T-11 says GPT is unchanged. The implementation reconciles them by route:
 * where the policy holds, the display is the composed (counted) total minus the omitted reasoning; elsewhere it is
 * today's raw sum of staged deltas, byte-unchanged. A consequence pinned below: on an Anthropic route the reset
 * figure changes even for a queue with no reasoning, from the raw sum to the composed total (e.g. 229 -> 240),
 * which then agrees with the queue line; on GPT it stays the raw sum (1,169) beside a composed queue line (~1.2K).
 *
 * Mutants: scripts/cp084-preview-guard-controls.json (CP084-T11-*).
 *
 * Author: Associate-Opus (ses_e286bdf4bffeFCgmHtSk9u7x7E) 2026-11-13T19:33-06:00, for Partner-Opus ses_e42603918ffe
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { productionFixture, message, toolPart } from "./cp054-production-fixture.js"
import { injectedModernRegistry, INJECTED_OPUS_ALIAS_IDENTITY } from "./cp058-injected-modern-registry.js"
import { createPruneTool, handleReset } from "./kernel-tool-context.js"
import { handleQueueClear } from "../lib/commands/queue-clear.js"
import { insertManagementContext } from "../lib/messages/inject.js"
import { setContextCount } from "../lib/state/context-count.js"
import { countedContributions } from "../lib/state/staged-queue.js"

const R1_THINKING = "Weighing which evidence the first message settles and which it leaves open. ".repeat(40)
const R2_THINKING = "Checking the second message against the plan before replying. ".repeat(25)
const ANTHROPIC = { providerID: "anthropic", modelID: "opus-alias" }
const GPT = { providerID: "openai", modelID: "gpt-6.1-sol" }
const CURRENT = 10_000
const CEILING = 20_000

type Plan = "single" | "subsumed" | "partial" | "negative"
const PLANS: readonly Plan[] = ["single", "subsumed", "partial", "negative"]
/**
 * anthropic: Claude history on an Anthropic serving route (the production shape; the policy holds).
 * anthropic-plain: the same with no reasoning in the history.
 * anthropic-converted / gpt: identical neutral history and counter, served by an Anthropic or a GPT model.
 * unknown: no serving model and no model on the user messages (the policy holds).
 * default: the neutral test/test route (non-Anthropic; the history's reasoning is its own).
 */
type Kind = "anthropic" | "anthropic-plain" | "anthropic-converted" | "gpt" | "unknown" | "default"

async function build(kind: Kind) {
    const f = kind === "anthropic" || kind === "anthropic-plain"
        ? productionFixture({ identity: INJECTED_OPUS_ALIAS_IDENTITY, ordinaryCounters: (await injectedModernRegistry()).registry })
        : productionFixture()
    if (kind !== "anthropic-plain") {
        f.raw.find((m) => m.info.id === "R1")!.parts.unshift({ id: "r1-thinking", type: "reasoning", text: R1_THINKING } as any)
        f.raw.find((m) => m.info.id === "R2")!.parts.unshift({ id: "r2-thinking", type: "reasoning", text: R2_THINKING } as any)
    }
    // An output outside the compress range, so one prune can be partly subsumed.
    const outside = message("Q", 4.5, [toolPart("outCC")])
    for (const key of ["sessionID", "providerID", "modelID", "model"]) (outside.info as any)[key] = (f.raw[1].info as any)[key]
    f.raw.splice(f.raw.findIndex((m) => m.info.id === "instruction"), 0, outside)
    const serving = kind === "gpt" ? GPT : kind.startsWith("anthropic") ? ANTHROPIC : undefined
    if (serving) (f.state as any).requestContext = { ...f.state.requestContext, servingModel: serving }
    if (kind === "unknown") for (const m of f.raw) if (m.info.role === "user") delete (m.info as any).model
    // A measured current figure, so the queue result renders its "Projected after execution" line.
    setContextCount(f.state, { count: CURRENT, usagePct: 50, provenance: "measured", basis: { kind: "carry" } } as any)
    return f
}

/** Stage one plan through the real tools; `results` are the staging results in order. */
async function stage(kind: Kind, plan: Plan) {
    const f = await build(kind)
    const results: string[] = []
    if (plan === "single") results.push(String(await f.compress([])))
    if (plan === "subsumed") {
        // A compress that keeps P (preserving keepAA) stubs bodyBB: a sibling estimate, and the queued
        // extract-distill on bodyBB is wholly subsumed.
        results.push(String(await f.body("extract-distill", "bodyBB")))
        results.push(String(await f.compress([f.outputRef("keepAA")])))
    }
    if (plan === "partial") {
        // A prune of bodyBB (inside the range) and outCC (outside it): partly subsumed.
        f.ready()
        await f.own("body-author")
        results.push(String(await createPruneTool(f.context).execute({ ids: [f.outputRef("bodyBB"), f.outputRef("outCC")] },
            f.callContext("body-author", "prune-call"))))
        results.push(String(await f.compress([])))
    }
    if (plan === "negative") results.push(String(await f.compress([], "R1", "R2", false, "LONG SUMMARY TEXT ".repeat(120))))
    const op: any = f.state.stagedOps.find((candidate) => candidate.tool === "compress")
    assert.ok(op, "PREMISE: a compress is staged")
    return { f, results, op }
}

async function rejectReset(f: Awaited<ReturnType<typeof build>>) {
    f.state.contextAwareness.activated = true
    f.state.capacityManagementOccurred = true
    const result = await handleReset({ client: {}, state: f.state, config: f.config, logger: f.logger, sessionId: f.state.sessionId!, messages: f.raw })
    assert.equal(result.success, false, "PREMISE: a staged queue refuses reset")
    return result.message
}

const logged = (f: { events: Array<{ message: string; fields: any }> }, name: string) =>
    f.events.filter((event) => event.message === name).map((event) => event.fields)
const plannedReduction = (text: string) => Number(/^Planned reduction: ~(-?\d+)\.$/m.exec(text)![1])
const queuePlanned = (text: string) => Number(/^Queue: \d+ operations?, ~(-?\d+) planned\.$/m.exec(text)![1])
const projectedPct = (text: string) => Number(/^Projected after execution: ~(\d+)%/m.exec(text)![1])
const resetDelta = (text: string) => Number(/\(planned delta ~(-?\d+)\)/.exec(text)![1])

/** The composed (counted) queue total, as the queue line composes it, before the C-8 omission. */
function composed(f: Awaited<ReturnType<typeof build>>) {
    const contributions = countedContributions(f.state.stagedOps, f.raw)
    return f.state.stagedOps.reduce((sum, op: any) => sum + contributions.get(op.seq)!.ordinary +
        (op.tool === "compress" ? op.siblingEstimate ?? 0 : 0), 0)
}

// ---- Boundary fixtures ----
/** Rendered where the policy holds (the candidate). */
const POLICY_RENDERED = {
    anthropic: {
        single: { results: ["Queued compress for message range msg0001 to msg0003: 3 message(s) (2 tool call(s)) planned for summary replacement.\nPlanned reduction: ~517.\nQueue: 1 operation, ~517 planned.\nProjected after execution: ~47% (~10.5K before model input limit) — currently ~50%."],
            reset: "icm-cmd reset unavailable: the management queue holds 1 staged operation(s) (planned delta ~517). Execute it or use icm-cmd queue-clear; reset made no changes." },
        subsumed: { results: ["Queued extract-distill for 1 target(s):\n- msg0002-bodyBB: ~122 → ~21 tokens planned\nPlanned reduction: ~101.\nQueue: 1 operation, ~101 planned.\nProjected after execution: ~49% (~10.1K before model input limit) — currently ~50%.", "Queued compress for message range msg0001 to msg0003: 2 message(s) (1 tool call(s)) planned for summary replacement. 1 tool output(s) preserved within range.\nPlanned reduction: ~240.\nQueue: 2 operations, ~240 planned.\nProjected after execution: ~49% (~10.2K before model input limit) — currently ~50%.\nNote: the range removes msg0002-bodyBB, including its queued extract-distill result."],
            reset: "icm-cmd reset unavailable: the management queue holds 2 staged operation(s) (planned delta ~240). Execute it or use icm-cmd queue-clear; reset made no changes." },
        partial: { results: ["Queued prune for 2 target(s): [read, read]\nPlanned reduction: ~224.\nQueue: 1 operation, ~224 planned.\nProjected after execution: ~49% (~10.2K before model input limit) — currently ~50%.", "Queued compress for message range msg0001 to msg0003: 3 message(s) (2 tool call(s)) planned for summary replacement.\nPlanned reduction: ~517.\nQueue: 2 operations, ~629 planned.\nProjected after execution: ~47% (~10.6K before model input limit) — currently ~50%."],
            reset: "icm-cmd reset unavailable: the management queue holds 2 staged operation(s) (planned delta ~629). Execute it or use icm-cmd queue-clear; reset made no changes." },
        negative: { results: ["Queued compress for message range msg0001 to msg0003: 3 message(s) (2 tool call(s)) planned for summary replacement.\nPlanned reduction: ~-80.\nQueue: 1 operation, ~-80 planned.\nProjected after execution: ~50% (~9.9K before model input limit) — currently ~50%."],
            reset: "icm-cmd reset unavailable: the management queue holds 1 staged operation(s) (planned delta ~-80). Execute it or use icm-cmd queue-clear; reset made no changes." },
    },
    unknown: {
        single: { results: ["Queued compress for message range msg0001 to msg0003: 3 message(s) (2 tool call(s)) planned for summary replacement.\nPlanned reduction: ~517.\nQueue: 1 operation, ~517 planned.\nProjected after execution: ~47% (~10.5K before model input limit) — currently ~50%."],
            reset: "icm-cmd reset unavailable: the management queue holds 1 staged operation(s) (planned delta ~517). Execute it or use icm-cmd queue-clear; reset made no changes." },
        subsumed: { results: ["Queued extract-distill for 1 target(s):\n- msg0002-bodyBB: ~121 → ~20 tokens planned\nPlanned reduction: ~101.\nQueue: 1 operation, ~101 planned.\nProjected after execution: ~49% (~10.1K before model input limit) — currently ~50%.", "Queued compress for message range msg0001 to msg0003: 2 message(s) (1 tool call(s)) planned for summary replacement. 1 tool output(s) preserved within range.\nPlanned reduction: ~240.\nQueue: 2 operations, ~240 planned.\nProjected after execution: ~49% (~10.2K before model input limit) — currently ~50%.\nNote: the range removes msg0002-bodyBB, including its queued extract-distill result."],
            reset: "icm-cmd reset unavailable: the management queue holds 2 staged operation(s) (planned delta ~240). Execute it or use icm-cmd queue-clear; reset made no changes." },
        partial: { results: ["Queued prune for 2 target(s): [read, read]\nPlanned reduction: ~224.\nQueue: 1 operation, ~224 planned.\nProjected after execution: ~49% (~10.2K before model input limit) — currently ~50%.", "Queued compress for message range msg0001 to msg0003: 3 message(s) (2 tool call(s)) planned for summary replacement.\nPlanned reduction: ~517.\nQueue: 2 operations, ~629 planned.\nProjected after execution: ~47% (~10.6K before model input limit) — currently ~50%."],
            reset: "icm-cmd reset unavailable: the management queue holds 2 staged operation(s) (planned delta ~629). Execute it or use icm-cmd queue-clear; reset made no changes." },
        negative: { results: ["Queued compress for message range msg0001 to msg0003: 3 message(s) (2 tool call(s)) planned for summary replacement.\nPlanned reduction: ~-80.\nQueue: 1 operation, ~-80 planned.\nProjected after execution: ~50% (~9.9K before model input limit) — currently ~50%."],
            reset: "icm-cmd reset unavailable: the management queue holds 1 staged operation(s) (planned delta ~-80). Execute it or use icm-cmd queue-clear; reset made no changes." },
    },
} as const

/** Rendered identically before and after CP-ctx-084 (pre-change run; the candidate matches byte for byte). */
const UNCHANGED_RENDERED = {
    gpt: {
        single: { results: ["Queued compress for message range msg0001 to msg0003: 3 message(s) (2 tool call(s)) planned for summary replacement.\nPlanned reduction: ~1.5K.\nQueue: 1 operation, ~1.5K planned.\nProjected after execution: ~43% (~11.5K before model input limit) — currently ~50%."],
            reset: "icm-cmd reset unavailable: the management queue holds 1 staged operation(s) (planned delta ~1457). Execute it or use icm-cmd queue-clear; reset made no changes." },
        subsumed: { results: ["Queued extract-distill for 1 target(s):\n- msg0002-bodyBB: ~121 → ~20 tokens planned\nPlanned reduction: ~101.\nQueue: 1 operation, ~101 planned.\nProjected after execution: ~49% (~10.1K before model input limit) — currently ~50%.", "Queued compress for message range msg0001 to msg0003: 2 message(s) (1 tool call(s)) planned for summary replacement. 1 tool output(s) preserved within range.\nPlanned reduction: ~1.2K.\nQueue: 2 operations, ~1.2K planned.\nProjected after execution: ~44% (~11.2K before model input limit) — currently ~50%.\nNote: the range removes msg0002-bodyBB, including its queued extract-distill result."],
            reset: "icm-cmd reset unavailable: the management queue holds 2 staged operation(s) (planned delta ~1169). Execute it or use icm-cmd queue-clear; reset made no changes." },
        partial: { results: ["Queued prune for 2 target(s): [read, read]\nPlanned reduction: ~224.\nQueue: 1 operation, ~224 planned.\nProjected after execution: ~49% (~10.2K before model input limit) — currently ~50%.", "Queued compress for message range msg0001 to msg0003: 3 message(s) (2 tool call(s)) planned for summary replacement.\nPlanned reduction: ~1.5K.\nQueue: 2 operations, ~1.6K planned.\nProjected after execution: ~42% (~11.6K before model input limit) — currently ~50%."],
            reset: "icm-cmd reset unavailable: the management queue holds 2 staged operation(s) (planned delta ~1681). Execute it or use icm-cmd queue-clear; reset made no changes." },
        negative: { results: ["Queued compress for message range msg0001 to msg0003: 3 message(s) (2 tool call(s)) planned for summary replacement.\nPlanned reduction: ~860.\nQueue: 1 operation, ~860 planned.\nProjected after execution: ~46% (~10.9K before model input limit) — currently ~50%."],
            reset: "icm-cmd reset unavailable: the management queue holds 1 staged operation(s) (planned delta ~860). Execute it or use icm-cmd queue-clear; reset made no changes." },
    },
    default: {
        single: { results: ["Queued compress for message range msg0001 to msg0003: 3 message(s) (2 tool call(s)) planned for summary replacement.\nPlanned reduction: ~1.5K.\nQueue: 1 operation, ~1.5K planned.\nProjected after execution: ~43% (~11.5K before model input limit) — currently ~50%."],
            reset: "icm-cmd reset unavailable: the management queue holds 1 staged operation(s) (planned delta ~1457). Execute it or use icm-cmd queue-clear; reset made no changes." },
        subsumed: { results: ["Queued extract-distill for 1 target(s):\n- msg0002-bodyBB: ~121 → ~20 tokens planned\nPlanned reduction: ~101.\nQueue: 1 operation, ~101 planned.\nProjected after execution: ~49% (~10.1K before model input limit) — currently ~50%.", "Queued compress for message range msg0001 to msg0003: 2 message(s) (1 tool call(s)) planned for summary replacement. 1 tool output(s) preserved within range.\nPlanned reduction: ~1.2K.\nQueue: 2 operations, ~1.2K planned.\nProjected after execution: ~44% (~11.2K before model input limit) — currently ~50%.\nNote: the range removes msg0002-bodyBB, including its queued extract-distill result."],
            reset: "icm-cmd reset unavailable: the management queue holds 2 staged operation(s) (planned delta ~1169). Execute it or use icm-cmd queue-clear; reset made no changes." },
        partial: { results: ["Queued prune for 2 target(s): [read, read]\nPlanned reduction: ~224.\nQueue: 1 operation, ~224 planned.\nProjected after execution: ~49% (~10.2K before model input limit) — currently ~50%.", "Queued compress for message range msg0001 to msg0003: 3 message(s) (2 tool call(s)) planned for summary replacement.\nPlanned reduction: ~1.5K.\nQueue: 2 operations, ~1.6K planned.\nProjected after execution: ~42% (~11.6K before model input limit) — currently ~50%."],
            reset: "icm-cmd reset unavailable: the management queue holds 2 staged operation(s) (planned delta ~1681). Execute it or use icm-cmd queue-clear; reset made no changes." },
        negative: { results: ["Queued compress for message range msg0001 to msg0003: 3 message(s) (2 tool call(s)) planned for summary replacement.\nPlanned reduction: ~860.\nQueue: 1 operation, ~860 planned.\nProjected after execution: ~46% (~10.9K before model input limit) — currently ~50%."],
            reset: "icm-cmd reset unavailable: the management queue holds 1 staged operation(s) (planned delta ~860). Execute it or use icm-cmd queue-clear; reset made no changes." },
    },
} as const

/** Pre-change raw figures of the Anthropic-route plans; the candidate reproduces every one. */
const RAW = {
    single: { plannedDelta: 1457, liveRemoved: 1483, staged: 1457, rawSum: 1457, cleared: 1457, discarded: 1457, executed: 1457, stats: 1457 },
    subsumed: { plannedDelta: 1068, liveRemoved: 1094, staged: 1068, rawSum: 1169, cleared: 1169, discarded: 1169, executed: 1180, stats: 1180 },
    partial: { plannedDelta: 1457, liveRemoved: 1483, staged: 1457, rawSum: 1681, cleared: 1681, discarded: 1681, executed: 1569, stats: 1569 },
    negative: { plannedDelta: 860, liveRemoved: 1483, staged: 860, rawSum: 860, cleared: 860, discarded: 860, executed: 860, stats: 860 },
} as const
/** The compress reasoning the Anthropic-route plans remove: both blocks' text plus their two 12-token wrappers. */
const REASONING = 940

describe("CP-ctx-084 T-11: where the policy holds, the four agent-facing figures exclude the compress reasoning", () => {
    for (const plan of PLANS)
        it(`T-11 policy ${plan}: Planned reduction, Queue planned, Projected after execution and the reset planned delta`, async () => {
            const { f, results, op } = await stage("anthropic", plan)
            assert.deepEqual(results, POLICY_RENDERED.anthropic[plan].results, "boundary fixture: the rendered staging results")
            assert.equal(op.removedComponents.reasoning, REASONING, "PREMISE: the compress removes the Claude reasoning")
            const text = results.at(-1)!
            const sibling = op.siblingEstimate ?? 0
            assert.equal(plannedReduction(text), op.plannedDelta - REASONING + sibling,
                "Planned reduction: the operation's delta minus its reasoning, keeping the sibling allowance")
            const planned = composed(f) - REASONING
            assert.equal(queuePlanned(text), planned, "Queue planned: the composed total minus the compress reasoning")
            assert.equal(projectedPct(text), Math.round((CURRENT - planned) / CEILING * 100), "Projected after execution uses the same total")
            const reset = await rejectReset(f)
            assert.equal(reset, POLICY_RENDERED.anthropic[plan].reset, "boundary fixture: the reset rejection")
            assert.equal(resetDelta(reset), planned, "the reset planned delta is the same composed, reasoning-free total")
        })

    for (const plan of PLANS)
        it(`T-11 policy unknown route ${plan}: no serving model and no user model omit the reasoning the same way`, async () => {
            const { f, results, op } = await stage("unknown", plan)
            assert.deepEqual(results, POLICY_RENDERED.unknown[plan].results)
            assert.equal(await rejectReset(f), POLICY_RENDERED.unknown[plan].reset)
            assert.equal(plannedReduction(results.at(-1)!), op.plannedDelta - op.removedComponents.reasoning + (op.siblingEstimate ?? 0))
        })

    it("T-11 policy same content: an Anthropic and a GPT serving model differ by exactly the removed reasoning", async () => {
        const anthropic = await stage("anthropic-converted", "single")
        const gpt = await stage("gpt", "single")
        assert.equal(anthropic.op.liveRemoved, gpt.op.liveRemoved, "PREMISE: the same history and counter")
        assert.equal(anthropic.op.plannedDelta, gpt.op.plannedDelta)
        assert.ok(anthropic.op.removedComponents.reasoning > 0, "PREMISE: there is reasoning to omit")
        assert.equal(plannedReduction(anthropic.results[0]), gpt.op.plannedDelta - anthropic.op.removedComponents.reasoning)
        assert.equal(queuePlanned(anthropic.results[0]), composed(gpt.f) - anthropic.op.removedComponents.reasoning)
        assert.deepEqual(gpt.results, UNCHANGED_RENDERED.gpt.single.results, "the GPT side renders as before")
    })
})

describe("CP-ctx-084 T-11: counted composition is preserved under the omission", () => {
    it("T-11 composition fully subsumed and sibling: the subsumed extract-distill counts 0, the sibling stays", async () => {
        const { f, results, op } = await stage("anthropic", "subsumed")
        const contributions = countedContributions(f.state.stagedOps, f.raw)
        const distill = f.state.stagedOps.find((candidate) => candidate.tool === "extract-distill")!
        assert.equal(contributions.get(distill.seq)!.ordinary, 0, "PREMISE: the extract-distill is wholly subsumed")
        assert.equal(op.siblingEstimate, 112, "PREMISE: a sibling estimate")
        // 0 (subsumed) + 1,068 (compress) + 112 (sibling) - 940 (reasoning) = 240.
        assert.equal(queuePlanned(results[1]), 0 + 1068 + 112 - REASONING)
        assert.equal(plannedReduction(results[1]), 1068 - REASONING + 112)
        // Not a sum of per-operation adjusted deltas: 101 + (1,068 - 940) = 229.
        const uncomposed = f.state.stagedOps.reduce((sum, candidate: any) => sum + candidate.plannedDelta -
            (candidate.tool === "compress" ? candidate.removedComponents.reasoning : 0), 0)
        assert.equal(uncomposed, 229)
        assert.notEqual(queuePlanned(results[1]), uncomposed)
        assert.equal(resetDelta(await rejectReset(f)), 240)
    })

    it("T-11 composition partly subsumed: only the prune target the compress removes leaves the count", async () => {
        const { f, results } = await stage("anthropic", "partial")
        const contributions = countedContributions(f.state.stagedOps, f.raw)
        const prune = f.state.stagedOps.find((candidate) => candidate.tool === "prune")!
        const counted = contributions.get(prune.seq)!.ordinary
        assert.ok(counted > 0 && counted < prune.plannedDelta, `PREMISE: partly subsumed (${counted} of ${prune.plannedDelta})`)
        assert.equal(counted, 112)
        // 112 (prune, outCC only) + 1,457 (compress) - 940 (reasoning) = 629; uncomposed would be 224 + 517 = 741.
        assert.equal(queuePlanned(results[1]), 112 + 1457 - REASONING)
        assert.notEqual(queuePlanned(results[1]), 224 + 1457 - REASONING)
        assert.equal(resetDelta(await rejectReset(f)), 629)
    })

    it("T-11 composition negative net relief: the omission keeps the sign and raises the projection", async () => {
        const { f, results, op } = await stage("anthropic", "negative")
        assert.equal(op.plannedDelta, 860, "PREMISE: a raw relief of +860 ...")
        assert.equal(plannedReduction(results[0]), 860 - REASONING, "... is -80 without the reasoning, not clamped")
        assert.equal(queuePlanned(results[0]), -80)
        assert.match(results[0], /^Projected after execution: ~50% \(~9\.9K before model input limit\) — currently ~50%\.$/m)
        assert.equal(resetDelta(await rejectReset(f)), -80)
    })
})

describe("CP-ctx-084 T-11: liveRemoved, statistics and every log plannedTokens stay raw", () => {
    for (const plan of PLANS)
        it(`T-11 raw ${plan}: liveRemoved, Operation staged, reset log, Queue cleared, phase-close discard, Queue executed and statistics`, async () => {
            const raw = RAW[plan]
            const { f, op } = await stage("anthropic", plan)
            assert.equal(op.liveRemoved, raw.liveRemoved, "liveRemoved")
            assert.equal(op.plannedDelta, raw.plannedDelta, "the staged delta")
            const staged = logged(f, "Operation staged").find((fields) => fields.tool === "compress")
            assert.equal(staged.plannedTokens, raw.staged, "Operation staged plannedTokens")
            await rejectReset(f)
            assert.deepEqual(logged(f, "reset rejected — staged queue not empty").map((fields) => fields.plannedDelta), [raw.rawSum],
                "the reset rejection log keeps the raw sum")
            assert.equal(handleQueueClear(f.state, [], f.logger, f.raw, f.config).success, true)
            assert.deepEqual(logged(f, "Queue cleared").map((fields) => fields.plannedTokens), [raw.cleared], "Queue cleared plannedTokens")

            const closing = (await stage("anthropic", plan)).f
            Object.assign(closing.state, { cooldownPending: true, phaseHadManagementTool: false, lastExitTier: 2,
                turnBoundaryVoluntary: true, phaseReason: "optimization-checkpoint" })
            closing.state.contextAwareness.activated = true
            insertManagementContext(closing.state, closing.config, closing.logger, structuredClone(closing.raw))
            assert.deepEqual(logged(closing, "Queue discarded at phase close").map((fields) => fields.plannedTokens), [raw.discarded],
                "the phase-close discard log")

            const executed = (await stage("anthropic", plan)).f
            assert.match(String(await executed.execute()), /^Executed/)
            assert.deepEqual(logged(executed, "Queue executed").map((fields) => fields.plannedTokens), [raw.executed], "Queue executed plannedTokens")
            assert.equal(executed.state.stats.totalManageTokens + executed.state.stats.manageTokenCounter, raw.stats, "statistics")
        })
})

describe("CP-ctx-084 T-11: GPT and other non-Anthropic routes are byte-unchanged", () => {
    for (const kind of ["gpt", "default"] as const)
        for (const plan of PLANS)
            it(`T-11 unchanged ${kind} ${plan}: every staging result and the reset rejection render as before`, async () => {
                const { f, results, op } = await stage(kind, plan)
                if (kind === "default") assert.ok(op.removedComponents.reasoning > 0, "PREMISE: reasoning is removed here too")
                assert.deepEqual(results, UNCHANGED_RENDERED[kind][plan].results)
                assert.equal(await rejectReset(f), UNCHANGED_RENDERED[kind][plan].reset)
            })
})

describe("CP-ctx-084 T-11: the reset figure's route-dependent composition (interpretation kept visible)", () => {
    it("T-11 reset Anthropic route without reasoning: composed total (240, 629) where the pre-change raw sum was 229 and 741", async () => {
        for (const [plan, pre, now] of [["subsumed", 229, 240], ["partial", 741, 629]] as const) {
            const { f, results, op } = await stage("anthropic-plain", plan)
            assert.equal(op.removedComponents.reasoning, 0, "PREMISE: nothing to omit")
            const reset = await rejectReset(f)
            assert.equal(resetDelta(reset), now)
            assert.equal(resetDelta(reset), queuePlanned(results.at(-1)!), "it now agrees with the queue line")
            assert.equal(logged(f, "reset rejected — staged queue not empty")[0].plannedDelta, pre, "the log keeps the pre-change raw sum")
        }
    })

    it("T-11 reset GPT route: the raw sum (1169) is kept beside a composed queue line (1180)", async () => {
        const { f } = await stage("gpt", "subsumed")
        assert.equal(composed(f), 1180)
        assert.equal(resetDelta(await rejectReset(f)), 1169)
    })
})
