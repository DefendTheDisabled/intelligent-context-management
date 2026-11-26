/**
 * CP-ctx-094 — context figures right after an application.
 *
 * C-1  the post-reading growth walks charged a tool call's INPUT on the reading's own row a second time (the
 *      reading's visible output already priced the call the model generated). They now leave it out only as far as
 *      the output the debited base still holds can hold it. Load-bearing invariants: the same request projects the
 *      same whether its reading reports the call as output or not, at both production consumers (the projection and
 *      the HOLD); and after a removal debit has spent part of that output, the retained call is charged back.
 * C-2  under stored delivery a figure a preparation stores while a queue is staged is first read after that queue
 *      may have been applied (SAMS context-management:3117); it now says the staged queue is not applied in it.
 * C-4  (CP-ctx-085 D-11) the overflow directive's queue figure is a signed net change with its unit, and the
 *      accepted queue's amount where Core normalized the commit (host-v2-floor.test.ts, R81).
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createA3Fixture, model as CLAUDE, tool } from "./host-v2-a3-phaseb-fixture"
import { createTestSessionState } from "./ordinary-epoch-fixture.js"
import { productionFixture, toolPart, text as rawText } from "./cp054-production-fixture.js"
import { estimatePostAnchorGrowth } from "../lib/state/post-management-baseline.js"
import { buildOverflowDirectiveText, outputInBase, projectOverflow } from "../lib/messages/overflow-protection.js"
import { CONTEXT_STATUS_LABEL, STAGED_QUEUE_STATUS_LABEL, formatContextFigure, labelStagedQueueStatus } from "../lib/messages/inject.js"
import { createExecuteTool } from "../lib/tools/execute.js"
import { guardQueueApplication } from "../lib/tools/guarded-queue-accounting.js"
import { prepareStagedQueue, valueQueueApplication } from "../lib/state/staged-queue.js"
import { deriveCurrentCompressionSnapshot } from "../lib/messages/apply-management.js"
import { measureMessageTokensFor } from "../lib/tools/compress.js"
import { defaultConfig, deepCloneConfig, resolveEnrolledContextAwarenessPolicy } from "../lib/config.js"
import { withLegacyProtection } from "./legacy-protection-fixture.js"
import type { PostManagementBaseline } from "../lib/state/types.js"
import { activeOrdinaryCounter, countBody } from "../lib/state/ordinary-accounting.js"

const SUMMARY = "The primary evidence establishes the needed facts, with their rationale. ".repeat(20)
/** Varied text, so no tokenizer collapses it: about 40K characters. */
const BIG = Array.from({ length: 800 }, (_, i) => `line ${i} records measured evidence value ${i * 7919 % 10007}`).join("\n")
const GPT: any = { providerID: "openai", id: "gpt-6.2-sol", variant: "max" }
const tokens = (input: number, output: number, reasoning = 0) => ({ input, output, reasoning, cache: { read: 0, write: 0 } })
const textOf = (message: any) => JSON.stringify(message.content ?? message)
const at = (h: Fixture) => (h.core.drive.snapshot().clock + 1) * 100
type Fixture = Awaited<ReturnType<typeof createA3Fixture>>

// ================================================================
// C-2 — a stored figure composed while a queue is staged says so
// ================================================================

/** A staged queue, then a new turn: the next preparation stores a status figure (3117's trigger). */
async function stagedTurn(carrier: "allow" | "refuse", stage = true) {
    const h = await createA3Fixture({ carrier })
    h.state().contextAwareness.activated = true
    await h.prepare("msg_warm"); await h.complete("msg_warm", 40100)
    h.state().contextAwareness.managementPhaseActive = true
    if (stage) {
        const staged = await h.stage(SUMMARY)
        await h.complete("msg_stage", 40400, [tool("call_stage", "staged", "compress", staged.args)])
    }
    h.append({ id: "msg_user2", type: "user", text: "continue please" })
    return h
}

async function executeAt(h: Fixture, model: any = CLAUDE, id = "msg_execute", call = "call_execute") {
    h.append({ id, type: "assistant", agent: "build", model,
        content: [{ type: "tool", id: call, name: "execute-management", state: { status: "running", input: {}, metadata: {} },
            time: { created: at(h) } }] })
    return createExecuteTool(h.toolContext).execute({} as any, h.invocation(id, call))
        .then(String, (error) => assert.fail(`execute-management threw: ${error}`))
}

describe("CP-ctx-094 C-2 — a stored figure composed while a queue is staged says the queue is not applied in it", () => {
    it("POSITIVE (3117's shape): the figure stored at the executing request is labelled; it is first read after the application, above the next request; the next stored figure is plain", async () => {
        const h = await stagedTurn("refuse")
        try {
            const injected = h.logs.length
            const step = await h.prepare("msg_execute")
            const prep = h.writes.find((w) => w.key === "prep:msg_execute")
            assert.ok(prep, "a new turn stores a status figure")
            assert.ok(prep!.text.includes(STAGED_QUEUE_STATUS_LABEL), prep!.text)
            assert.ok(!prep!.text.includes(CONTEXT_STATUS_LABEL), "the plain label is replaced, not repeated")
            // The status this preparation built (its debug record), with only the label changed.
            const built = h.logs.slice(injected).findLast((l) => l.message === "Context status injected")?.data?.status
            assert.ok(typeof built === "string" && built.startsWith(CONTEXT_STATUS_LABEL), String(built))
            assert.ok(prep!.text.includes(STAGED_QUEUE_STATUS_LABEL + built.slice(CONTEXT_STATUS_LABEL.length)),
                `only the label changes: ${prep!.text} vs ${built}`)
            assert.equal(formatContextFigure(h.state(), h.config).startsWith(CONTEXT_STATUS_LABEL), true,
                "the shared formatter (and `icm-cmd context-status`) keeps the plain label")
            const result = await executeAt(h)
            assert.match(result, /^Executed: 1 op, /)
            await h.complete("msg_execute", undefined, [tool("call_execute", result, "execute-management", {})],
                { tokens: tokens(step.projection.figure, 100) })
            const next = await h.prepare("msg_after")
            const messages = next.request.messages as any[]
            const executeAtIndex = messages.findIndex((m) => textOf(m).includes("Executed: 1 op"))
            const labelledAt = messages.findIndex((m) => textOf(m).includes(STAGED_QUEUE_STATUS_LABEL))
            assert.ok(executeAtIndex >= 0 && labelledAt > executeAtIndex,
                `the agent first reads the labelled figure after its application: execute ${executeAtIndex} < figure ${labelledAt}`)
            assert.ok(step.projection.figure > next.projection.figure, "it is the request before the application")
            const after = h.writes.find((w) => w.key === "prep:msg_after")
            assert.ok(after && after.text.includes(CONTEXT_STATUS_LABEL) && !after.text.includes(STAGED_QUEUE_STATUS_LABEL),
                `the queue consumed, the next figure is plain: ${after?.text}`)
        } finally { await h.close() }
    })

    it("CONTROL: the same trigger with no staged queue stores the plain label", async () => {
        const h = await stagedTurn("refuse", false)
        try {
            await h.prepare("msg_next")
            const prep = h.writes.find((w) => w.key === "prep:msg_next")
            assert.ok(prep && prep.text.includes(CONTEXT_STATUS_LABEL), JSON.stringify(h.writes.map((w) => w.key)))
            assert.ok(!prep!.text.includes(STAGED_QUEUE_STATUS_LABEL))
        } finally { await h.close() }
    })

    it("CONTROL: under request-only (allow) delivery the tail is composed for each request and keeps the plain label", async () => {
        const h = await stagedTurn("allow")
        try {
            const step = await h.prepare("msg_execute")
            const tail = JSON.stringify(step.tail)
            assert.ok(tail.includes(CONTEXT_STATUS_LABEL), tail)
            assert.ok(!tail.includes(STAGED_QUEUE_STATUS_LABEL), tail)
            assert.ok(!h.writes.some((w) => w.key === "prep:msg_execute"), "nothing stored under allow")
        } finally { await h.close() }
    })

    it("UNIT: only the label changes, threshold text included; anything that is not a status is left as it is", () => {
        const plain = "ICM · [context: ~42.4K/958.0K tokens (~4%) | ~915.6K before model input limit, ICM-derived estimate]"
        assert.equal(labelStagedQueueStatus(plain),
            "ICM · [context, staged queue not applied: ~42.4K/958.0K tokens (~4%) | ~915.6K before model input limit, ICM-derived estimate]")
        const advisory = "ICM · [context: ~800K/1.0M tokens (~80%) — context approaching the advisory threshold. Consider whether your current context allocation serves your goals.]"
        assert.equal(labelStagedQueueStatus(advisory), STAGED_QUEUE_STATUS_LABEL + advisory.slice(CONTEXT_STATUS_LABEL.length))
        for (const other of ["ICM · MANAGEMENT PHASE · cycle 1", "<system-reminder>\nICM · [context: x]\n</system-reminder>", ""])
            assert.equal(labelStagedQueueStatus(other), other)
    })
})

// ================================================================
// C-1 — the reading's own tool-call input is growth only as far as the output its base still holds cannot hold it
// ================================================================

const WRITE = { filePath: "a.ts", content: BIG }

/** The reading row carries `content`; its reading reports `output` visible output tokens. */
async function projectedAfter(content: any[], output: number, trailing?: any[]) {
    const h = await createA3Fixture({ carrier: "refuse" })
    try {
        await h.prepare("msg_anchor")
        await h.complete("msg_anchor", undefined, content, { tokens: tokens(40_000, output) })
        if (trailing) h.append({ id: "msg_trailing", type: "assistant", agent: "build", model: CLAUDE, content: trailing,
            time: { created: at(h), completed: at(h) + 1 }, finish: "tool-calls" })
        const next = await h.prepare("msg_next")
        const frame = h.services.accounting.getFrame(h.sid)!
        return { figure: next.projection.figure, base: frame.projection!.components.baseTokens,
            growth: frame.projection!.components.postReadingGrowth, args: frame.counter.count(JSON.stringify(WRITE)) }
    } finally { await h.close() }
}

/**
 * B1 (r2 review): a removal debit can spend part of the reading's output when the removed content's local price
 * exceeds the provider's measured input. One GPT/compact scene, only the compressed row differs: a small earlier
 * row (the debit stays inside the input side) or a large one (19,041 against input 14,276, so it eats the output).
 * The reading row's 9,530-token write argument survives both applications.
 */
async function debitScene(removeHeavy: boolean) {
    const h = await createA3Fixture({ carrier: "refuse", mode: "compact", model: GPT })
    try {
        h.window(140_000)
        h.state().contextAwareness.activated = true
        h.append({ id: "msg_heavy", type: "assistant", agent: "build", model: GPT, content: [{ type: "text", text: BIG + "\n" + BIG }],
            finish: "stop", time: { created: at(h), completed: at(h) + 1 } })
        await h.prepare("msg_warm"); await h.complete("msg_warm", 30_100)
        h.state().contextAwareness.managementPhaseActive = true
        await h.prepare("msg_refs")
        const target = h.state().messageRefs.byRawId.get(removeHeavy ? "msg_heavy" : "msg_body")
        assert.ok(target)
        const staged = await h.stage(SUMMARY, target)
        await h.complete("msg_stage", 30_400, [tool("call_stage", "staged", "compress", staged.args)])
        await h.prepare("msg_reading2")
        const counter = h.services.accounting.getFrame(h.sid)!.counter
        const args = counter.count(JSON.stringify(WRITE)), heavy = counter.count(BIG + "\n" + BIG)
        // Planted usage: the input side is below the heavy row's local price; the output holds the argument.
        await h.complete("msg_reading2", undefined, [tool("call_write", "Wrote the file", "write", WRITE)],
            { tokens: tokens(heavy - Math.floor(args / 2), args + 100) })
        h.append({ id: "msg_user2", type: "user", text: "continue please" })
        await h.prepare("msg_execute")
        const result = await executeAt(h, GPT)
        assert.match(result, /^Executed: 1 op, /)
        const hold = h.state().contextAwareness.lastTokenCount!
        // No usage for the execute response: the next request stands on the same reading and the accepted debit.
        await h.complete("msg_execute", undefined, [tool("call_execute", result, "execute-management", {})], {})
        const next = await h.prepare("msg_after")
        assert.equal(JSON.stringify(next.request.messages).includes("line 799 records"), true, "the write argument is still sent")
        const frame = h.services.accounting.getFrame(h.sid)!
        assert.equal(frame.view.messages[frame.view.anchorIndex]?.info.id, "msg_reading2", "anchored on the same reading")
        return { args, heavy, hold, figure: next.projection.figure, base: frame.projection!.components.baseTokens,
            growth: frame.projection!.components.postReadingGrowth }
    } finally { await h.close() }
}

describe("CP-ctx-094 C-1 — the projection charges the reading row's call input only where the output its base holds cannot hold it", () => {
    it("INVARIANT: the same request projects the same whether its reading reports the call as output or not", async () => {
        const write = [{ type: "text", text: "writing" }, tool("call_w", "Wrote file successfully.", "write", WRITE)]
        const probe = await projectedAfter(write, 1)
        const covered = await projectedAfter(write, probe.args + 100)
        const uncovered = await projectedAfter(write, 0)
        const half = await projectedAfter(write, Math.round(probe.args / 2))
        assert.equal(covered.base, 40_000 + probe.args + 100, "the covered reading's base holds the call")
        assert.ok(covered.growth < 1_000, `covered: the input is not growth again (${covered.growth})`)
        assert.ok(uncovered.growth >= probe.args, `input-only reading: the input stays growth (${uncovered.growth} vs ${probe.args})`)
        assert.ok(Math.abs(covered.figure - uncovered.figure) <= 300,
            `the same request either way: covered ${covered.figure} vs input-only ${uncovered.figure}`)
        assert.ok(Math.abs(half.figure - uncovered.figure) <= 300, `partly metered: ${half.figure} vs ${uncovered.figure}`)
    })

    it("CONFUSABLE CONTROLS: an output-heavy call on the reading row and an input-heavy call on a later row are growth", async () => {
        const output = await projectedAfter([{ type: "text", text: "reading" }, tool("call_r", BIG, "read", { filePath: "a.ts" })], 200)
        const later = await projectedAfter([{ type: "text", text: "noted" }], 200,
            [tool("call_w2", "Wrote file successfully.", "write", WRITE)])
        assert.ok(output.growth > 5_000, `the reading row's RESULT is growth (${output.growth})`)
        assert.ok(later.growth > 5_000, `a later row's INPUT is growth (${later.growth})`)
    })

    it("B1 DEBIT CONTRAST: where a debit has eaten into the output, the retained argument is charged back at the next projection and in the HOLD; where it has not, the ordinary correction stands", async () => {
        const small = await debitScene(false)
        const heavy = await debitScene(true)
        assert.ok(small.growth < small.args / 2, `small debit: the argument stays out of growth (${small.growth} vs ${small.args})`)
        assert.ok(heavy.base < heavy.args, `premise: the debited base (${heavy.base}) is below the argument (${heavy.args})`)
        assert.ok(heavy.figure >= heavy.args, `heavy debit: the next projection (${heavy.figure}) is not below the retained argument (${heavy.args})`)
        assert.ok(heavy.hold >= heavy.args, `heavy debit: the HOLD (${heavy.hold}) is not below the retained argument (${heavy.args})`)
        assert.ok(heavy.growth >= heavy.args - heavy.base - 300,
            `the argument the debited base cannot hold is charged back (${heavy.growth} vs ${heavy.args} - ${heavy.base})`)
    })

    it("UNIT: outputInBase is the output a debited base still holds; no output or no base holds none", () => {
        assert.equal(outputInBase(9_630, 23_906), 9_630)
        assert.equal(outputInBase(9_630, 5_007), 5_007)
        assert.equal(outputInBase(9_630, -10), 0)
        assert.equal(outputInBase(0, 10_000), 0)
        assert.equal(outputInBase(undefined, 10_000), 0)
        assert.equal(outputInBase(9_630, null), 0)
    })
})

describe("CP-ctx-094 C-1 — the growth walk (v1-shaped messages carry their own usage)", () => {
    const writeCall = (callID: string) => ({ id: `prt_${callID}`, type: "tool", tool: "write", callID,
        state: { status: "completed", input: WRITE, output: "Wrote file successfully." } })
    const assistantRow = (id: string, parts: any[], output?: number): any => ({ info: { id, sessionID: "ses_cp094", role: "assistant",
        time: { created: 2 }, ...(output === undefined ? {} : { tokens: { input: 39_000, output, cache: { read: 0, write: 0 } } }) }, parts })
    const userRow = (): any => ({ info: { id: "u1", sessionID: "ses_cp094", role: "user", agent: "build",
        model: { providerID: "anthropic", modelID: "claude-opus-5" }, time: { created: 1 } }, parts: [{ type: "text", id: "u1_p", text: "user" }] })
    const growth = (rows: any[], base = 40_000) => {
        const c: any = deepCloneConfig(defaultConfig)
        c.compactionAuto = false
        const s: any = createTestSessionState()
        s.agentName = "test-agent"; s.contextAwareness.activated = true
        s.modelContextLimit = s.modelInputLimit = s.contextAwareness.usableCapacity = 1_000_000
        s.contextAwareness.lastTokenCount = base; s.contextAwareness.lastUsagePct = 4
        const projection = projectOverflow(s, c, [userRow(), ...rows], new Set())
        assert.ok(projection, "a projection")
        return projection!.components.postReadingGrowth
    }
    const step = { type: "step-start", id: "a1_s" }

    it("covered vs input-only vs partly metered vs no step evidence vs a later row", () => {
        const covered = growth([assistantRow("a1", [step, writeCall("w1")], 20_000)])
        const inputOnly = growth([assistantRow("a1", [step, writeCall("w1")], 0)])
        const partial = growth([assistantRow("a1", [step, writeCall("w1")], 4_000)])
        const noEvidence = growth([assistantRow("a1", [writeCall("w1")], 20_000)])
        const after = growth([assistantRow("a1", [step, { type: "text", id: "a1_t", text: "noted" }], 20_000), assistantRow("a2", [writeCall("w2")])])
        assert.ok(covered < 500, `covered (${covered})`)
        assert.ok(inputOnly > 5_000, `input-only reading keeps the charge (${inputOnly})`)
        assert.ok(Math.abs(partial - (inputOnly - 4_000)) <= 300, `partly metered charges back what the output cannot hold (${partial} vs ${inputOnly} - 4,000)`)
        assert.ok(noEvidence > 5_000, `no step evidence keeps the charge (${noEvidence})`)
        assert.ok(after > 5_000, `a later row's input is growth (${after})`)
    })

    it("a base debited below the row's output holds only that much of it (the fallback is capped by the reading base)", () => {
        const full = growth([assistantRow("a1", [step, writeCall("w1")], 20_000)], 40_000)
        const depleted = growth([assistantRow("a1", [step, writeCall("w1")], 20_000)], 3_000)
        const inputOnly = growth([assistantRow("a1", [step, writeCall("w1")], 0)], 3_000)
        assert.ok(full < 500, `an undebited base holds the whole output (${full})`)
        assert.ok(Math.abs(depleted - (inputOnly - 3_000)) <= 300, `only 3,000 is held: ${depleted} vs ${inputOnly} - 3,000`)
    })
})

describe("CP-ctx-094 C-1 — estimatePostAnchorGrowth (the post-application HOLD's growth) applies the same rule", () => {
    const baseline: PostManagementBaseline = { active: true, baselineCount: 100_000, baselineUsagePct: 50,
        anchorMessageId: "msg_anchor", anchorCreatedAt: 1000, overflowReasoningCarry: 0 }
    const callPart = (callID: string, input: object, output: string) =>
        ({ type: "tool", callID, tool: "write", state: { status: "completed", input, output } })
    const message = (id: string, created: number, parts: any[]) => ({ info: { id, role: "assistant", time: { created } }, parts })
    // v2's counting view gives the reading row one leading step-start (canonical-counting.ts): one row is one step.
    const step = { type: "step-start" }

    it("covered vs input-only vs no step evidence vs result vs later row", () => {
        const state: any = createTestSessionState()
        state.agentName = "test-agent"
        const grow = (messages: any[], output?: number) =>
            estimatePostAnchorGrowth(state, messages, baseline, new Set<string>(), undefined, true, undefined, output)
        const covered = grow([message("msg_anchor", 1000, [step, callPart("c1", { content: BIG }, "ok")])], 20_000)
        const inputOnly = grow([message("msg_anchor", 1000, [step, callPart("c1", { content: BIG }, "ok")])], 0)
        const noEvidence = grow([message("msg_anchor", 1000, [callPart("c4", { content: BIG }, "ok")])], 20_000)
        const result = grow([message("msg_anchor", 1000, [step, callPart("c2", { path: "a" }, BIG)])], 20_000)
        const after = grow([message("msg_anchor", 1000, [step]), message("msg_later", 2000, [callPart("c3", { content: BIG }, "ok")])], 20_000)
        assert.ok(covered < 200, `covered (${covered})`)
        assert.ok(inputOnly > 5_000, `input-only reading keeps the charge (${inputOnly})`)
        assert.ok(noEvidence > 5_000, `no step evidence keeps the charge (${noEvidence})`)
        assert.ok(result > 5_000, `the reading row's result is growth (${result})`)
        assert.ok(after > 5_000, `a later row's input is growth (${after})`)
    })

    it("INVARIANT at the HOLD's production consumer: the same request holds the same after an application, reported or not", async () => {
        const held = async (output: (args: number) => number) => {
            const h = await createA3Fixture({ carrier: "refuse" })
            try {
                h.state().contextAwareness.activated = true
                await h.prepare("msg_warm"); await h.complete("msg_warm", 40100)
                h.state().contextAwareness.managementPhaseActive = true
                const staged = await h.stage(SUMMARY)
                await h.complete("msg_stage", 40400, [tool("call_stage", "staged", "compress", staged.args)])
                // The reading row the application's HOLD stands on carries the call: msg_w is the row before execute.
                await h.prepare("msg_w")
                // In the HOLD's own currency (the ordinary body counter), which this fixture's projection does not share.
                const args = countBody(activeOrdinaryCounter(h.state()), [JSON.stringify(WRITE)])
                await h.complete("msg_w", undefined, [{ type: "text", text: "writing" },
                    tool("call_w", "Wrote file successfully.", "write", WRITE)], { tokens: tokens(40_500, output(args)) })
                const result = String(await h.execute())
                assert.match(result, /^Executed: 1 op, /)
                return { hold: h.state().contextAwareness.lastTokenCount!, args }
            } finally { await h.close() }
        }
        const covered = await held((args) => args + 100), uncovered = await held(() => 0)
        assert.ok(Math.abs(covered.hold - uncovered.hold) <= 300,
            `HOLD with the call reported as output ${covered.hold} vs input-only ${uncovered.hold} (args ${covered.args})`)
    })

    it("the prepared guard (guardQueueApplication) caps coverage by the largest pre-reading debit it may take", async () => {
        const guarded = async (input: number) => {
            const f = productionFixture()
            const anchor = f.raw.find((m) => m.info.id === "execute-author")!
            anchor.parts = [{ id: "ea-start", type: "step-start" } as any, ...anchor.parts,
                toolPart("w-arg", "write", "Wrote file successfully.", WRITE) as any]
            ;(anchor.info as any).tokens = { input, output: 15_000, reasoning: 0, cache: { read: 0, write: 0 } }
            f.raw.find((m) => m.info.id === "R1")!.parts = [rawText("r1-text", BIG + BIG) as any]
            f.accept("execute-author")
            await f.compress()
            assert.equal(f.state.stagedOps.length, 1, "staged")
            const omitted = deriveCurrentCompressionSnapshot(f.state, f.raw).view.omittedMessageIds
            const prepared = prepareStagedQueue(f.state, f.raw, f.logger, measureMessageTokensFor(f.state, omitted))
            const effects = guardQueueApplication(f.state, prepared, valueQueueApplication(prepared), f.raw)
            const removed = effects.removalAccounting!.pre.removed
            return { growth: effects.removalGuard!.postCount, debit: removed.ordinary + removed.framing + removed.reasoning,
                args: countBody(activeOrdinaryCounter(f.state), [JSON.stringify(WRITE)]) }
        }
        const roomy = await guarded(60_000), depleted = await guarded(100)
        assert.ok(depleted.debit > 100 + 15_000 - depleted.args, `premise: the debit (${depleted.debit}) eats into the output`)
        assert.ok(roomy.growth < roomy.args / 2, `an input side that absorbs the debit leaves the argument out (${roomy.growth})`)
        assert.ok(depleted.growth >= depleted.args - 300, `a debit past the input side charges the argument back (${depleted.growth} vs ${depleted.args})`)
    })
})

// ================================================================
// C-4 — the directive's queue figure names a signed net change, with its unit
// ================================================================

function directiveState(totalDelta: number | null) {
    const config: any = withLegacyProtection(deepCloneConfig(defaultConfig))
    config.contextAwareness.thresholds = { ...config.contextAwareness.thresholds, managementPhase: 90 }
    config.compactionAuto = false
    const state: any = createTestSessionState()
    state.agentName = "test-agent"
    state.modelContextLimit = 50_000
    state.modelInputLimit = 50_000
    state.contextAwareness.usableCapacity = 50_000
    state.contextAwareness.managementPhaseActive = true
    state.enrolledContextAwareness = resolveEnrolledContextAwarenessPolicy(config.contextAwareness, "test-agent")
    state.overflowQueueAppliedThisStep = { opCount: 2, totalDelta, completedReset: false }
    state.lastOverflowProjection = { projectedTokens: 44_000, triggerThreshold: 48_000, recoveryTarget: 44_000,
        effectiveBoundary: 50_000, withheldTokens: 0, withheldCount: 0, eligibleCount: 0, withholdingCapped: false,
        headroomAfter: 6_000, outcome: "full-success" }
    return { state, config }
}

describe("CP-ctx-094 C-4 (CP-ctx-085 D-11) — the applied queue's figure is a named net change", () => {
    for (const delivery of ["allow", "refuse"] as const) {
        it(`${delivery}: removed, added, unchanged and unknown each render their phrase; no bare or negative count`, () => {
            const cases: [number | null, string][] = [[12_000, "(2 operations, ~12K tokens net removed) was applied first"],
                [-5_000, "(2 operations, ~5K tokens net added) was applied first"], [0, "(2 operations, no net change) was applied first"],
                [null, "(2 operations) was applied first"]]
            for (const [delta, phrase] of cases) {
                const { state, config } = directiveState(delta)
                const text = buildOverflowDirectiveText(state, config, delivery)
                assert.ok(text.includes(phrase), `${delta}: ${text}`)
                assert.ok(!/~-/.test(text), "no negative count")
            }
        })
    }
})
