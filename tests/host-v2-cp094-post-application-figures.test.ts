/**
 * CP-ctx-094 — context figures right after an application.
 *
 * C-1  the post-reading growth walks charged a tool call's INPUT on the reading's own row a second time (the
 *      reading's visible output already priced the call the model generated). They now leave it out only as far as
 *      that output can hold it. The load-bearing invariant: the same request projects the same whether its reading
 *      reports the call as output or not, at both production consumers (the projection and the HOLD).
 * C-2/C-3  under stored delivery a figure the invoking preparation queued describes the request before an
 *      explicit application, yet is first read after it (SAMS context-management:3117). execute-management now
 *      stores the post-application figure, labelled, in the status line's terms (reasoning carry and media
 *      included), bound to the invoking row's carrier and keyed by row and call.
 * C-4  (CP-ctx-085 D-11) the overflow directive's queue figure is a signed net change with its unit, and the
 *      accepted queue's amount where Core normalized the commit (host-v2-floor.test.ts, R81).
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createA3Fixture, model as CLAUDE, tool } from "./host-v2-a3-phaseb-fixture"
import { createTestSessionState } from "./ordinary-epoch-fixture.js"
import { estimatePostAnchorGrowth } from "../lib/state/post-management-baseline.js"
import { buildOverflowDirectiveText, projectOverflow } from "../lib/messages/overflow-protection.js"
import { APPLIED_FIGURE_LABEL, CONTEXT_FIGURE_LABEL } from "../lib/messages/applied-context-figure.js"
import { formatContextFigure } from "../lib/messages/inject.js"
import { createExecuteTool } from "../lib/tools/execute.js"
import { defaultConfig, deepCloneConfig, resolveEnrolledContextAwarenessPolicy } from "../lib/config.js"
import { withLegacyProtection } from "./legacy-protection-fixture.js"
import type { PostManagementBaseline } from "../lib/state/types.js"
import { activeOrdinaryCounter, countBody } from "../lib/state/ordinary-accounting.js"

const SUMMARY = "The primary evidence establishes the needed facts, with their rationale. ".repeat(20)
/** Varied text, so no tokenizer collapses it: about 40K characters. */
const BIG = Array.from({ length: 800 }, (_, i) => `line ${i} records measured evidence value ${i * 7919 % 10007}`).join("\n")
const GPT: any = { providerID: "openai", id: "gpt-6.2-sol", variant: "max" }
const tokens = (input: number, output: number, reasoning = 0) => ({ input, output, reasoning, cache: { read: 0, write: 0 } })
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/x2kAAAAASUVORK5CYII="

const figureOf = (text: string) => {
    const match = /~([\d.]+)(K|M)?\//.exec(text)
    assert.ok(match, `a figure in ${JSON.stringify(text)}`)
    return Number(match![1]) * (match![2] === "M" ? 1_000_000 : match![2] === "K" ? 1_000 : 1)
}
type Fixture = Awaited<ReturnType<typeof createA3Fixture>>
const textOf = (message: any) => JSON.stringify(message.content ?? message)

// ================================================================
// C-2/C-3 — the post-application figure
// ================================================================

type Extension = "none" | "reasoning" | "image"
/** A staged queue, a newer reading (with retained reasoning or an image, or neither), and a new turn. */
async function stagedTurn(carrier: "allow" | "refuse", extension: Extension = "none", mode?: "compact" | "optimize" | "cyclic") {
    const h = await createA3Fixture({ carrier, ...(extension === "none" ? {} : { model: GPT, mode: mode ?? "compact" }) })
    if (extension !== "none") h.window(80_000)
    h.state().contextAwareness.activated = true
    await h.prepare("msg_warm"); await h.complete("msg_warm", 40100)
    h.state().contextAwareness.managementPhaseActive = true
    const staged = await h.stage(SUMMARY)
    await h.complete("msg_stage", 40400, [tool("call_stage", "staged", "compress", staged.args)])
    if (extension !== "none") {
        await h.prepare("msg_new_reading")
        const read = tool("read_r", "Captured", "read", { path: "fixture.png" }) as any
        if (extension === "image") read.state.content.push({ type: "file", mime: "image/png", name: "fixture.png", uri: PNG })
        await h.complete("msg_new_reading", undefined, [
            ...(extension === "reasoning" ? [{ type: "reasoning", text: "", native: { reasoningEncryptedContent: "fixture-ciphertext" } }] : []),
            read], { tokens: tokens(40_000, 400, extension === "reasoning" ? 35_000 : 0) })
    }
    h.append({ id: "msg_user2", type: "user", text: "continue please" })
    return h
}

async function executeAfterPreparation(h: Fixture, toolContext = h.toolContext, rowModel: any = CLAUDE) {
    const id = "msg_execute", call = "call_execute"
    const step = await h.prepare(id)
    h.append({ id, type: "assistant", agent: "build", model: rowModel,
        content: [{ type: "tool", id: call, name: "execute-management", state: { status: "running", input: {}, metadata: {} },
            time: { created: (h.core.drive.snapshot().clock + 1) * 100 } }] })
    const before = h.writes.length
    const result = await createExecuteTool(toolContext).execute({} as any, h.invocation(id, call))
        .then(String, (error) => assert.fail(`execute-management threw after its application: ${error}`))
    return { step, result, during: h.writes.slice(before) }
}

/** Response k's own reading (the request it measured was sent before the application), then request k+1. */
async function nextRequest(h: Fixture, step: { projection: { figure: number } }, result: string) {
    await h.complete("msg_execute", undefined, [tool("call_execute", result, "execute-management", {})],
        { tokens: tokens(step.projection.figure, 100) })
    return h.prepare("msg_after")
}

describe("CP-ctx-094 C-2/C-3 — execute-management stores the figure its application left", () => {
    it("POSITIVE (3117's case): the stale pre-application figure, then the labelled post-application one, both in the next composed request after the execute result; the next request agrees with the later", async () => {
        const h = await stagedTurn("refuse")
        try {
            const { step, result, during } = await executeAfterPreparation(h)
            assert.match(result, /^Executed: 1 op, /)
            const prep = h.writes.find((w) => w.key === "prep:msg_execute")
            assert.ok(prep && prep.text.startsWith(CONTEXT_FIGURE_LABEL), "the invoking preparation queued a status figure (a new turn)")
            assert.equal(during.length, 1, "exactly one write during the call")
            const applied = during[0]
            assert.equal(applied.key, "apply:msg_execute:call_execute", "keyed by the invoking row and call")
            assert.ok(applied.text.startsWith(APPLIED_FIGURE_LABEL), applied.text)
            assert.ok(applied.text.endsWith("before model input limit, ICM-derived estimate]"), applied.text)
            const state = h.state(), hold = state.contextAwareness.lastTokenCount!
            const post = figureOf(applied.text), pre = figureOf(prep!.text)
            assert.ok(Math.abs(post - (hold + (state.contextAwareness.overflowReasoningCarry ?? 0))) <= 100,
                `the HOLD plus the reasoning carry (${hold}), as displayed: ${post}`)
            assert.ok(post < pre, `the application lowered the figure (${pre} → ${post})`)
            const next = await nextRequest(h, step, result)
            const messages = next.request.messages as any[]
            const executeAt = messages.findIndex((m) => textOf(m).includes("Executed: 1 op"))
            const prepAt = messages.findIndex((m) => textOf(m).includes(prep!.text.slice(0, 60)))
            const applyAt = messages.findIndex((m) => textOf(m).includes(APPLIED_FIGURE_LABEL))
            assert.ok(executeAt >= 0 && prepAt > executeAt && applyAt > prepAt,
                `composed request order: execute result ${executeAt} < stale ${prepAt} < post-application ${applyAt}`)
            const k1 = next.projection.figure
            assert.ok(Math.abs(k1 - post) < Math.abs(k1 - pre), `next request ${k1} is nearer ${post} than ${pre}`)
        } finally { await h.close() }
    })

    for (const extension of ["reasoning", "image", "none"] as const) {
        it(`B2 ${extension === "none" ? "CONTROL (matched, nothing carried)" : `OPPOSED (${extension} after the reading)`}: the figure is in the status line's terms and agrees with the next request's projection`, async () => {
            const h = await stagedTurn("refuse", extension)
            try {
                const { step, result, during } = await executeAfterPreparation(h, h.toolContext, extension === "none" ? CLAUDE : GPT)
                assert.match(result, /^Executed: 1 op, /)
                const applied = during.find((w) => w.key.startsWith("apply:"))
                assert.ok(applied, "stored")
                const state = h.state(), hold = state.contextAwareness.lastTokenCount!
                const post = figureOf(applied!.text)
                if (extension === "reasoning") assert.ok(post >= hold + 35_000 - 100, `retained reasoning is counted (${hold} + 35,000 vs ${post})`)
                const next = await nextRequest(h, step, result)
                if (extension === "image") {
                    // Media after the reading is counted as the invoking preparation's projection counted it, so the
                    // figure stays in that figure's terms (its imageMediaTokens). The next projection is not the
                    // oracle here: it stands on the HOLD, which carries no media allowance (an existing gap, CP §3.4).
                    assert.ok(post >= hold + 15_900 && post <= hold + 16_100, `media counted once (${hold} + 16,000 vs ${post})`)
                    return
                }
                // The next request also carries this response (its result and framing): a few hundred tokens.
                assert.ok(Math.abs(next.projection.figure - post) <= 1_000,
                    `${extension}: post-application ${post} vs next projection ${next.projection.figure}`)
            } finally { await h.close() }
        })
    }

    it("CONTROL: under request-only (allow) delivery nothing extra is stored — the next request's own tail carries its figure", async () => {
        const h = await stagedTurn("allow")
        try {
            const { result, during } = await executeAfterPreparation(h)
            assert.match(result, /^Executed: 1 op, /)
            assert.deepEqual(during, [], "no stored notice under allow")
            assert.ok(h.logs.some((l: any) => l.message === "ICM notice skipped"), "the skip is logged")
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
            const h = await stagedTurn("refuse")
            try {
                const calls: string[] = []
                // storeNotice's contract is never to throw; a throwing one is the harder case execute must absorb.
                const toolContext = { ...h.toolContext, storeNotice: async (input: any) => {
                    calls.push(input.key)
                    if (fault === "throw") throw new Error("injected writer failure")
                    return "refused" as const
                } }
                const { result } = await executeAfterPreparation(h, toolContext as any)
                assert.match(result, /^Executed: 1 op, /, "the application stands")
                assert.deepEqual(calls, ["apply:msg_execute:call_execute"])
                assert.equal(h.state().stagedOps.length, 0, "the queue was consumed")
            } finally { await h.close() }
        })
    }

    it("S1: the driver's writer is bound to the invoking row's carrier, never throws, and Core keeps one copy per key", async () => {
        const h = await createA3Fixture({ carrier: "refuse" })
        try {
            await h.prepare("msg_warm")
            const sessionID = h.sid
            assert.equal(await h.runtime.driver.storeEventNotice({ sessionID, messageID: "msg_other", key: "apply:x", text: "t" }), "skipped",
                "a row other than the session's current prepared row")
            assert.equal(await h.runtime.driver.storeEventNotice({ sessionID: "ses_unknown", messageID: "msg_warm", key: "apply:y", text: "t" }), "skipped")
            assert.equal(await h.runtime.driver.storeEventNotice({ sessionID, messageID: "msg_warm", key: "apply:z", text: "first" }), "accepted")
            assert.equal(await h.runtime.driver.storeEventNotice({ sessionID, messageID: "msg_warm", key: "apply:z", text: "again" }), "accepted")
            assert.equal(h.inbox.get("apply:z")?.text, "first", "Core keeps the copy it already held")
            assert.equal(await h.runtime.driver.storeEventNotice({ sessionID, messageID: "msg_warm", key: "apply:z2", text: "t" }), "accepted",
                "a different call occurrence is its own notice")
        } finally { await h.close() }
        const a = await createA3Fixture({ carrier: "allow" })
        try {
            await a.prepare("msg_warm")
            // A deferred capture can set the session's mutable carrier to refuse after an allow request; the row's own
            // carrier decides.
            a.state().requestContext.requestOnly = "refuse"
            assert.equal(await a.runtime.driver.storeEventNotice({ sessionID: a.sid, messageID: "msg_warm", key: "apply:w", text: "t" }), "skipped")
            assert.deepEqual(a.writes.filter((w) => w.key === "apply:w"), [])
        } finally { await a.close() }
        for (const writeFault of ["refuse", "throw"] as const) {
            const t = await createA3Fixture({ carrier: "refuse", writeFault })
            try {
                await t.prepare("msg_warm").catch(() => undefined)
                const outcome = await t.runtime.driver.storeEventNotice({ sessionID: t.sid, messageID: "msg_warm", key: "apply:f", text: "t" })
                    .catch((error) => assert.fail(`the driver's writer threw: ${error}`))
                assert.equal(outcome, writeFault === "refuse" ? "refused" : "failed")
                assert.ok(t.logs.some((l: any) => l.message === (writeFault === "refuse" ? "ICM notice storage refused" : "ICM notice storage failed")))
            } finally { await t.close() }
        }
    })

    it("M1: the shared status formatter still writes the label this notice relabels", async () => {
        const h = await stagedTurn("refuse")
        try {
            await h.prepare("msg_execute")
            assert.ok(formatContextFigure(h.state(), h.config).startsWith(CONTEXT_FIGURE_LABEL))
        } finally { await h.close() }
    })
})

// ================================================================
// C-1 — the reading's own tool-call input is growth only as far as its output cannot hold it
// ================================================================

const WRITE = { filePath: "a.ts", content: BIG }

/** The reading row carries `content`; its reading reports `output` visible output tokens. */
async function projectedAfter(content: any[], output: number, trailing?: any[]) {
    const h = await createA3Fixture({ carrier: "refuse" })
    try {
        await h.prepare("msg_anchor")
        await h.complete("msg_anchor", undefined, content, { tokens: tokens(40_000, output) })
        if (trailing) h.append({ id: "msg_trailing", type: "assistant", agent: "build", model: CLAUDE, content: trailing,
            time: { created: (h.core.drive.snapshot().clock + 1) * 100, completed: (h.core.drive.snapshot().clock + 1) * 100 + 1 },
            finish: "tool-calls" })
        const next = await h.prepare("msg_next")
        const frame = h.services.accounting.getFrame(h.sid)!
        return { figure: next.projection.figure, base: frame.projection!.components.baseTokens,
            growth: frame.projection!.components.postReadingGrowth, args: frame.counter.count(JSON.stringify(WRITE)) }
    } finally { await h.close() }
}

describe("CP-ctx-094 C-1 — the projection charges the reading row's call input only where its output cannot hold it", () => {
    it("INVARIANT (B1): the same request projects the same whether its reading reports the call as output or not", async () => {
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
})

describe("CP-ctx-094 C-1 — the growth walk (v1-shaped messages carry their own usage)", () => {
    const writeCall = (callID: string) => ({ id: `prt_${callID}`, type: "tool", tool: "write", callID,
        state: { status: "completed", input: WRITE, output: "Wrote file successfully." } })
    const assistantRow = (id: string, parts: any[], output?: number): any => ({ info: { id, sessionID: "ses_cp094", role: "assistant",
        time: { created: 2 }, ...(output === undefined ? {} : { tokens: { input: 39_000, output, cache: { read: 0, write: 0 } } }) }, parts })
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

    it("INVARIANT (B1) at the HOLD's production consumer: the same request holds the same after an application, reported or not", async () => {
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
