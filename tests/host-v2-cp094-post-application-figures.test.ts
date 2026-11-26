/**
 * CP-ctx-094 — context figures right after an application.
 *
 * C-1  the post-reading growth walks charge a tool call's INPUT at the reading's own row a second time
 *      (the reading's output already priced the call the model generated). Positive: an input-heavy call
 *      at the anchor. Confusable controls: an output-heavy call at the anchor (its result IS new) and the
 *      same input-heavy call on a row AFTER the reading (its input is in no reading).
 * C-2/C-3  under stored delivery a figure the invoking preparation queued describes the request before an
 *      explicit application, yet is first read after it (SAMS context-management:3117). execute-management
 *      now stores the post-application figure at once, labelled, so the same next call reads it after the
 *      stale one. Controls: request-only (allow) delivery, an empty queue, a refusing or throwing writer.
 * C-4  (CP-ctx-085 D-11) the overflow directive's queue figure is a signed net content change, named.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createA3Fixture, model, tool } from "./host-v2-a3-phaseb-fixture"
import { createTestSessionState } from "./ordinary-epoch-fixture.js"
import { estimatePostAnchorGrowth } from "../lib/state/post-management-baseline.js"
import { buildOverflowDirectiveText, projectOverflow } from "../lib/messages/overflow-protection.js"
import { formatAppliedContextFigure } from "../lib/messages/applied-context-figure.js"
import { createExecuteTool } from "../lib/tools/execute.js"
import { defaultConfig, deepCloneConfig, resolveEnrolledContextAwarenessPolicy } from "../lib/config.js"
import { withLegacyProtection } from "./legacy-protection-fixture.js"
import type { PostManagementBaseline } from "../lib/state/types.js"

const SUMMARY = "The primary evidence establishes the needed facts, with their rationale. ".repeat(20)
/** Varied text, so no tokenizer collapses it: about 40K characters. */
const BIG = Array.from({ length: 800 }, (_, i) => `line ${i} records measured evidence value ${i * 7919 % 10007}`).join("\n")
const APPLIED_LABEL = "ICM · [context after execute-management: "

const figureOf = (text: string) => {
    const match = /~([\d.]+)(K|M)?\//.exec(text)
    assert.ok(match, `a figure in ${JSON.stringify(text)}`)
    return Number(match![1]) * (match![2] === "M" ? 1_000_000 : match![2] === "K" ? 1_000 : 1)
}

// ================================================================
// C-2/C-3 — the post-application figure
// ================================================================

/** A staged queue, a new turn, and the execute call's own preparation (which queues the pre-application figure). */
async function stagedTurn(carrier: "allow" | "refuse") {
    const h = await createA3Fixture({ carrier })
    h.state().contextAwareness.activated = true
    await h.prepare("msg_warm"); await h.complete("msg_warm", 40100)
    h.state().contextAwareness.managementPhaseActive = true
    await h.stage(SUMMARY)
    await h.complete("msg_stage", 40400, [tool("call_stage", "staged", "compress", {})])
    h.append({ id: "msg_user2", type: "user", text: "continue please" })
    return { h }
}

async function executeAfterPreparation(h: Awaited<ReturnType<typeof createA3Fixture>>) {
    const id = "msg_execute", call = "call_execute"
    const step = await h.prepare(id)
    h.append({ id, type: "assistant", agent: "build", model,
        content: [{ type: "tool", id: call, name: "execute-management", state: { status: "running", input: {}, metadata: {} },
            time: { created: (h.core.drive.snapshot().clock + 1) * 100 } }] })
    const before = h.writes.length
    const result = String(await createExecuteTool(h.toolContext).execute({} as any, h.invocation(id, call)))
    return { step, result, during: h.writes.slice(before) }
}

describe("CP-ctx-094 C-2/C-3 — execute-management stores the figure its application left", () => {
    it("POSITIVE (3117's case): the invoking preparation's pre-application figure is followed, at the same next call, by the labelled post-application figure, which the next request agrees with", async () => {
        const { h } = await stagedTurn("refuse")
        try {
            const { result, during } = await executeAfterPreparation(h)
            assert.match(result, /^Executed: 1 op, /)
            const prep = h.writes.find((w) => w.key === "prep:msg_execute")
            assert.ok(prep, "the invoking preparation queued a status figure (a new turn)")
            assert.ok(prep!.text.startsWith("ICM · [context: "), prep!.text)
            assert.equal(during.length, 1, "exactly one write during the call")
            const applied = during[0]
            assert.equal(applied.key, "apply:call_execute")
            assert.ok(applied.text.startsWith(APPLIED_LABEL), applied.text)
            assert.ok(applied.text.endsWith("before model input limit, ICM-derived estimate]"), applied.text)
            assert.equal(applied.text, formatAppliedContextFigure(h.state(), h.config), "the same pure formatter, nothing else")
            const pre = figureOf(prep!.text), post = figureOf(applied.text)
            assert.ok(post < pre, `the application lowered the figure (${pre} → ${post})`)
            await h.complete("msg_execute", 40500, [tool("call_execute", result, "execute-management", {})])
            const next = await h.prepare("msg_after") // promotes the waiting notices, as Core does at the next call
            // Core delivers in admission order: the post-application notice follows the invoking preparation's,
            // and both follow the execute result; it is the last thing the next call reads.
            const rows = h.core.drive.snapshot().rows.map((r) => r.message as any)
            const prepAt = rows.findIndex((m) => m.type === "synthetic" && m.text === prep!.text)
            const applyAt = rows.findIndex((m) => m.type === "synthetic" && m.text === applied.text)
            const executeAt = rows.findIndex((m) => m.id === "msg_execute")
            assert.ok(executeAt >= 0 && prepAt > executeAt && applyAt > prepAt, `delivery order execute ${executeAt} < prep ${prepAt} < apply ${applyAt}`)
            assert.equal(applyAt, rows.length - 1, "it is the last row the next call reads")
            const k1 = next.projection.figure
            assert.ok(Math.abs(k1 - post) < Math.abs(k1 - pre),
                `the next request (${k1}) agrees with the post-application figure (${post}), not the pre-application one (${pre})`)
        } finally { await h.close() }
    })

    it("CONTROL: under request-only (allow) delivery nothing extra is stored — the next request's own tail carries its figure", async () => {
        const { h } = await stagedTurn("allow")
        try {
            const { result, during } = await executeAfterPreparation(h)
            assert.match(result, /^Executed: 1 op, /)
            assert.deepEqual(during, [], "no stored notice under allow")
            assert.ok(!h.writes.some((w) => w.key.startsWith("apply:")))
        } finally { await h.close() }
    })

    it("CONTROL: an execute that applies nothing stores no figure", async () => {
        const h = await createA3Fixture({ carrier: "refuse" })
        try {
            h.state().contextAwareness.activated = true
            await h.prepare("msg_warm"); await h.complete("msg_warm", 40100)
            h.state().contextAwareness.managementPhaseActive = true
            const { result, during } = await executeAfterPreparation(h)
            assert.ok(!/^Executed: [1-9]/.test(result), result)
            assert.ok(!during.some((w) => w.key.startsWith("apply:")), JSON.stringify(during))
        } finally { await h.close() }
    })

    for (const fault of ["refuse", "throw"] as const) {
        it(`CONTROL: a ${fault === "refuse" ? "refusing" : "throwing"} writer loses only the notice — the application stands and the tool does not throw`, async () => {
            const h = await createA3Fixture({ carrier: "refuse" })
            try {
                h.state().contextAwareness.activated = true
                await h.prepare("msg_warm"); await h.complete("msg_warm", 40100)
                h.state().contextAwareness.managementPhaseActive = true
                await h.stage(SUMMARY)
                await h.complete("msg_stage", 40400, [tool("call_stage", "staged", "compress", {})])
                const id = "msg_execute", call = "call_execute"
                await h.prepare(id)
                h.append({ id, type: "assistant", agent: "build", model,
                    content: [{ type: "tool", id: call, name: "execute-management", state: { status: "running", input: {}, metadata: {} },
                        time: { created: (h.core.drive.snapshot().clock + 1) * 100 } }] })
                const calls: string[] = []
                // storeNotice's contract is never to throw; a throwing one is the harder case execute must absorb.
                const toolContext = { ...h.toolContext, storeNotice: async (input: any) => {
                    calls.push(input.key)
                    if (fault === "throw") throw new Error("injected writer failure")
                    return "refused" as const
                } }
                const result = await createExecuteTool(toolContext as any).execute({} as any, h.invocation(id, call))
                    .then(String, (error) => assert.fail(`execute-management threw after its application: ${error}`))
                assert.match(result, /^Executed: 1 op, /, "the application stands")
                assert.deepEqual(calls, ["apply:call_execute"])
                assert.equal(h.state().stagedOps.length, 0, "the queue was consumed")
                assert.ok(!h.writes.some((w) => w.key.startsWith("apply:")))
            } finally { await h.close() }
        })
    }

    it("CONTROL: the driver's writer refuses and fails without throwing, and stores nothing outside stored delivery or for an unknown session", async () => {
        const h = await createA3Fixture({ carrier: "refuse", writeFault: "refuse" })
        try {
            await h.prepare("msg_warm")
            const sessionID = h.sid
            assert.equal(await h.runtime.driver.storeEventNotice({ sessionID, key: "apply:x", text: "t" }), "refused")
            assert.equal(await h.runtime.driver.storeEventNotice({ sessionID: "ses_unknown", key: "apply:y", text: "t" }), undefined)
            assert.ok(h.logs.some((l: any) => l.message === "ICM notice storage refused"))
        } finally { await h.close() }
        const t = await createA3Fixture({ carrier: "refuse", writeFault: "throw" })
        try {
            await t.prepare("msg_warm").catch(() => undefined)
            const outcome = await t.runtime.driver.storeEventNotice({ sessionID: t.sid, key: "apply:z", text: "t" })
                .catch((error) => assert.fail(`the driver's writer threw: ${error}`))
            assert.equal(outcome, undefined)
            assert.ok(t.logs.some((l: any) => l.message === "ICM notice storage failed"))
        } finally { await t.close() }
        const a = await createA3Fixture({ carrier: "allow" })
        try {
            await a.prepare("msg_warm")
            assert.equal(await a.runtime.driver.storeEventNotice({ sessionID: a.sid, key: "apply:w", text: "t" }), undefined)
            assert.deepEqual(a.writes.filter((w) => w.key === "apply:w"), [])
        } finally { await a.close() }
    })
})

// ================================================================
// C-1 — the reading's own tool-call input is not growth
// ================================================================

async function growthAfter(content: any[], trailing?: any[]) {
    const h = await createA3Fixture({ carrier: "refuse" })
    try {
        await h.prepare("msg_anchor")
        await h.complete("msg_anchor", 40100, content)
        if (trailing) h.append({ id: "msg_trailing", type: "assistant", agent: "build", model, content: trailing,
            time: { created: (h.core.drive.snapshot().clock + 1) * 100, completed: (h.core.drive.snapshot().clock + 1) * 100 + 1 },
            finish: "tool-calls" })
        const next = await h.prepare("msg_next")
        return next.projection.figure - 40100
    } finally { await h.close() }
}

describe("CP-ctx-094 C-1 — projection growth does not re-charge the reading's own tool-call input", () => {
    it("POSITIVE vs CONFUSABLE CONTROLS: input-heavy call at the reading (not growth), output-heavy call at the reading (growth), input-heavy call after the reading (growth)", async () => {
        const inputAtReading = await growthAfter([{ type: "text", text: "writing" },
            tool("call_w", "Wrote file successfully.", "write", { filePath: "a.ts", content: BIG })])
        const outputAtReading = await growthAfter([{ type: "text", text: "reading" },
            tool("call_r", BIG, "read", { filePath: "a.ts" })])
        const inputAfterReading = await growthAfter([{ type: "text", text: "noted" }], [
            tool("call_w2", "Wrote file successfully.", "write", { filePath: "a.ts", content: BIG })])
        assert.ok(outputAtReading > 5_000, `the anchor's tool RESULT is growth (${outputAtReading})`)
        assert.ok(inputAfterReading > 5_000, `a later call's INPUT is growth (${inputAfterReading})`)
        assert.ok(inputAtReading < 1_000, `the anchor's own tool INPUT is inside the reading (${inputAtReading})`)
        assert.ok(inputAtReading * 10 < outputAtReading && inputAtReading * 10 < inputAfterReading,
            `discrimination: ${inputAtReading} vs ${outputAtReading} / ${inputAfterReading}`)
    })
})

describe("CP-ctx-094 C-1 — the growth walk places the anchor's input by step evidence", () => {
    const writeCall = (callID: string) => ({ id: `prt_${callID}`, type: "tool", tool: "write", callID,
        state: { status: "completed", input: { filePath: "a.ts", content: BIG }, output: "Wrote file successfully." } })
    const assistantRow = (id: string, parts: any[], total?: number): any => ({ info: { id, sessionID: "ses_cp094", role: "assistant",
        time: { created: 2 }, ...(total === undefined ? {} : { tokens: { input: total - 1000, output: 1000, cache: { read: 0, write: 0 } } }) }, parts })
    const userRow = (): any => ({ info: { id: "u1", sessionID: "ses_cp094", role: "user", agent: "build",
        model: { providerID: "anthropic", modelID: "claude-opus-5" }, time: { created: 1 } }, parts: [{ type: "text", id: "u1_p", text: "user" }] })
    const growth = (rows: any[]) => {
        const c: any = deepCloneConfig(defaultConfig)
        c.compactionAuto = false
        const s: any = createTestSessionState()
        s.agentName = "test-agent"; s.contextAwareness.activated = true
        s.modelContextLimit = s.modelInputLimit = s.contextAwareness.usableCapacity = 1_000_000
        s.contextAwareness.lastTokenCount = 40_000; s.contextAwareness.lastUsagePct = 4
        const projection = projectOverflow(s, c, [userRow(), ...rows], new Set())
        assert.ok(projection, "a projection")
        return projection!.components.postReadingGrowth
    }

    it("POSITIVE vs NO-EVIDENCE CONTROL: in the reading's measured step the input is not growth; without step evidence it still is", () => {
        const measured = growth([assistantRow("a1", [{ type: "step-start", id: "a1_s" }, writeCall("w1")], 40_000)])
        const noEvidence = growth([assistantRow("a1", [writeCall("w1")], 40_000)])
        const after = growth([assistantRow("a1", [{ type: "step-start", id: "a1_s" }, { type: "text", id: "a1_t", text: "noted" }], 40_000),
            assistantRow("a2", [writeCall("w2")])])
        assert.ok(noEvidence > 5_000, `no step evidence: unchanged charge (${noEvidence})`)
        assert.ok(after > 5_000, `a later row's input is growth (${after})`)
        assert.ok(measured < 500, `the measured step's own input is inside the reading (${measured})`)
    })
})

describe("CP-ctx-094 C-1 — estimatePostAnchorGrowth (the post-application HOLD's growth) applies the same rule", () => {
    const baseline: PostManagementBaseline = { active: true, baselineCount: 100_000, baselineUsagePct: 50,
        anchorMessageId: "msg_anchor", anchorCreatedAt: 1000, overflowReasoningCarry: 0 }
    const callPart = (callID: string, input: object, output: string) =>
        ({ type: "tool", callID, tool: "write", state: { status: "completed", input, output } })
    const message = (id: string, created: number, parts: any[]) =>
        ({ info: { id, role: "assistant", time: { created } }, parts })

    // v2's counting view gives the reading row one leading step-start (canonical-counting.ts): one row is one step.
    const step = { type: "step-start" }

    it("at the anchor only the result counts; after the anchor the input counts too", () => {
        const state: any = createTestSessionState()
        state.agentName = "test-agent"
        const grow = (messages: any[]) => estimatePostAnchorGrowth(state, messages, baseline, new Set<string>(), undefined, true)
        const inputAtAnchor = grow([message("msg_anchor", 1000, [step, callPart("c1", { content: BIG }, "ok")])])
        const outputAtAnchor = grow([message("msg_anchor", 1000, [step, callPart("c2", { path: "a" }, BIG)])])
        const inputAfter = grow([message("msg_anchor", 1000, [step]), message("msg_later", 2000, [callPart("c3", { content: BIG }, "ok")])])
        // Without step evidence the part cannot be placed in the measured step, so the earlier charge stands.
        const inputNoEvidence = grow([message("msg_anchor", 1000, [callPart("c4", { content: BIG }, "ok")])])
        assert.ok(outputAtAnchor > 5_000, `anchor result is growth (${outputAtAnchor})`)
        assert.ok(inputAfter > 5_000, `post-anchor input is growth (${inputAfter})`)
        assert.ok(inputNoEvidence > 5_000, `no step evidence: unchanged charge (${inputNoEvidence})`)
        assert.ok(inputAtAnchor < 200, `anchor input is not growth (${inputAtAnchor})`)
    })
})

// ================================================================
// C-4 — the directive's queue figure names a signed net change
// ================================================================

function directiveState(totalDelta: number) {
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
        it(`${delivery}: removed, added and unchanged each render their phrase; no bare or negative count`, () => {
            const cases: [number, string][] = [[12_000, "(2 operations, ~12K net removed) was applied first"],
                [-5_000, "(2 operations, ~5K net added) was applied first"], [0, "(2 operations, no net change) was applied first"]]
            for (const [delta, phrase] of cases) {
                const { state, config } = directiveState(delta)
                const text = buildOverflowDirectiveText(state, config, delivery)
                assert.ok(text.includes(phrase), `${delta}: ${text}`)
                assert.ok(!/~-/.test(text), "no negative count")
            }
        })
    }
})
