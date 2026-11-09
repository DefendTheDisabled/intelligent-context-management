// Author: Partner-Opus (ses_e4fcdacdcffeop9nbUETrGha9P) 2026-11-09T13:03-06:00
// Edited by: Partner-Opus 2026-11-09T13:31-06:00 — factor 1.66 x the reasoning carry (director msg5664); census basis corrected; real-path HOLD test
// Director's rulings on A2 test 2 (msg5609, msg5664): on an OpenAI route, a count-less late round also withholds 1.66 x
// the reasoning carry ICM added to the rejected request's count. The v1 projection census's under-counted GPT tail
// (outer 44a472d, lines 26 and 150) missed a median 1.66 x carry BEYOND the 1x already carried; ordinary high-carry
// pairs replay about 1x. The carry is the census's denominator: under a held post-management baseline it also holds
// earlier carried reasoning. Every other route, every round with counts and every prepare round is unchanged.
import assert from "node:assert/strict"
import { describe, it, test } from "node:test"
import type { LLMRequest, Message } from "@opencode/ai/effect"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { createSessionState } from "../lib/state/state"
import { createIcmV2Accounting } from "../lib/host/v2/accounting"
import { bindCapacity } from "../lib/host/v2/accounting-facts"
import { createIcmV2Floor, floorNeed, floorWindow, lateReasoningExcess, OPENAI_LATE_REASONING_EXCESS, type FloorState } from "../lib/host/v2/floor"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import type { RecordsSession } from "../lib/host/v2/policy-view"
import type { OwnerHooks, Reading } from "../lib/host/v2/owner-contract"
import { createTestSessionState } from "./ordinary-epoch-fixture.js"
import { createA3Fixture, tool as a3Tool, usage as a3Usage } from "./host-v2-a3-phaseb-fixture.js"
import { armPostManagementBaseline } from "../lib/state/post-management-baseline.js"

type FloorInput = Parameters<OwnerHooks["floor"]>[0]
// OpenAI's context-length wording: Core classifies it as overflow and parses no counts from it.
const GPT_REJECTION = { message: "This model's maximum context length is 500000 tokens. However, your messages resulted in 520423 tokens. Please reduce the length of the messages." }
const GPT = { providerId: "openai", modelId: "gpt-6.1-sol", context: 628_000, input: 500_000, output: 128_000 }

/** A policy state as `prepare` leaves it for `route`: capacity bound from Core's facts and the serving model set. */
function live(route: { providerId: string; modelId: string; context: number; input?: number; output: number } | null): any {
    const state: any = createTestSessionState()
    state.agentName = "test-agent"
    state.contextAwareness.activated = true
    const shape = route ?? GPT
    bindCapacity(state, { context: shape.context, input: shape.input ?? shape.context, output: shape.output, auto: false, buffer: 0,
        ceiling: Number.POSITIVE_INFINITY } as any)
    state.modelLimitsFor = route ? { providerId: route.providerId, modelId: route.modelId, apiModelId: route.modelId } : null
    state.requestContext = { ...state.requestContext, servingModel: route ? { providerID: route.providerId, modelID: route.modelId } : undefined }
    return state
}
function config(): any {
    const value: any = deepCloneConfig(defaultConfig)
    value.contextAwareness.enabled = true
    value.compactionAuto = false
    return value
}
const prepared = { assistantMessageID: "msg_a", attempt: 0, revision: 7 }
const frame = (reasoningCarry: number | undefined) => ({ ...prepared,
    projection: reasoningCarry === undefined ? null : { components: { reasoningCarry } } as any })
const late = (extra: Partial<FloorInput> = {}): FloorInput => ({ sessionID: SESSION, mode: "late", revision: 7, projected: 487_665,
    target: 487_665, tailSeq: 3, rejected: GPT_REJECTION, ...extra } as FloorInput)

describe("A2 test 2: a count-less late round on an OpenAI route also withholds 1.66 x the request's reasoning carry", () => {
    it("the census factor, 1.66 x the reasoning carry of the rejected request's own figure, rounded up", () => {
        assert.equal(OPENAI_LATE_REASONING_EXCESS, 1.66)
        assert.equal(lateReasoningExcess(late(), frame(50_000), prepared, live(GPT)), 83_000)
        assert.equal(lateReasoningExcess(late(), frame(1), prepared, live(GPT)), 2)
        assert.equal(lateReasoningExcess(late(), frame(30_001), prepared, live(GPT)), 49_802)
        assert.equal(lateReasoningExcess(late(), frame(50_000), prepared, live({ ...GPT, providerId: "OpenAI" })), 83_000, "provider ID in any case")
    })

    it("at the census-median error one round recovers with 1.66 and not with 0.66", () => {
        const state = live(GPT), excess = lateReasoningExcess(late(), frame(50_000), prepared, state)
        const before = floorNeed(late(), config(), floorWindow(state)), after = floorNeed(late(), config(), floorWindow(state), undefined, excess)
        const asFirstBuilt = floorNeed(late(), config(), floorWindow(state), undefined, Math.ceil(0.66 * 50_000))
        assert.deepEqual([floorWindow(state), before, asFirstBuilt, after], [500_000, 16_000, 49_000, 99_000])
        // ICM's figure 487,665 with a 50,000 carry. Census-median error: the provider counts 1.66 x 50,000 more,
        // 570,665. The retry after withholding at least `need` is at most 570,665 - need.
        const provider = 487_665 + 1.66 * 50_000
        assert.ok(provider - before! > 500_000, "PREMISE: the target before this slice fails it again")
        assert.ok(provider - asFirstBuilt! > 500_000, "PREMISE: 0.66 fails it again (native walk at the census-median error)")
        assert.ok(provider - after! <= 500_000)
        // The smaller error model of the first native walk (0.66 x carry missed, provider 520,423) also recovers.
        assert.ok(520_423 - after! <= 500_000)
    })

    it("zero on every other route, round and frame", () => {
        const cases: [string, number][] = [
            ["Anthropic route", lateReasoningExcess(late(), frame(50_000), prepared, live({ providerId: "anthropic", modelId: "claude-opus-5-5", context: 1_000_000, output: 128_000 }))],
            ["DeepSeek route", lateReasoningExcess(late(), frame(50_000), prepared, live({ providerId: "opencode-go", modelId: "deepseek-v4.1-flash", context: 1_000_000, output: 384_000 }))],
            ["a GPT model on another provider", lateReasoningExcess(late(), frame(50_000), prepared, live({ ...GPT, providerId: "github-copilot" }))],
            ["no serving model", lateReasoningExcess(late(), frame(50_000), prepared, live(null))],
            ["the rejection carried counts", lateReasoningExcess(late({ counts: { input: 520_423, limit: 500_000, unit: "tokens" } } as any), frame(50_000), prepared, live(GPT))],
            ["a prepare round", lateReasoningExcess({ sessionID: SESSION, mode: "prepare", revision: 7, projected: 487_665, tailSeq: 3 } as FloorInput, frame(50_000), prepared, live(GPT))],
            ["no frame", lateReasoningExcess(late(), undefined, prepared, live(GPT))],
            ["nothing prepared", lateReasoningExcess(late(), frame(50_000), undefined, live(GPT))],
            ["another attempt prepared", lateReasoningExcess(late(), frame(50_000), { ...prepared, attempt: 1 }, live(GPT))],
            ["another row prepared", lateReasoningExcess(late(), frame(50_000), { ...prepared, assistantMessageID: "msg_b" }, live(GPT))],
            ["another revision prepared", lateReasoningExcess(late(), frame(50_000), { ...prepared, revision: 8 }, live(GPT))],
            ["the frame has no projection", lateReasoningExcess(late(), frame(undefined), prepared, live(GPT))],
            ["the step reported no reasoning", lateReasoningExcess(late(), frame(0), prepared, live(GPT))],
        ]
        for (const [why, excess] of cases) assert.equal(excess, 0, why)
    })

    it("a round with counts is byte-unchanged whatever excess it is handed; no excess is the previous arithmetic", () => {
        const state = live(GPT), counted = late({ counts: { input: 520_423, limit: 500_000, unit: "tokens" } } as any)
        assert.equal(floorNeed(counted, config(), floorWindow(state), undefined, 33_000), floorNeed(counted, config(), floorWindow(state)))
        assert.equal(floorNeed(late(), config(), floorWindow(state), undefined, 0), floorNeed(late(), config(), floorWindow(state)))
        // Core holds no figure and no counts: still nothing to act on, excess or not.
        assert.equal(floorNeed(late({ projected: 0, target: 0 } as any), config(), 500_000, undefined, 33_000), null)
    })
})

// The wiring through the real floor: a fake Core session whose request is GPT's, a figure that carried reasoning, and a
// count-less late round. The reasoning carry is set on the rejected request's own frame (the term `prepare` publishes from
// the last reading); the round logs and withholds the excess on `openai` and only there.
const id = (name: string) => `msg_gptlate_${name}` as Reading["assistantMessageID"]
const message = (role: string, mid: string | undefined, content: unknown[]) => ({ role, id: mid, content }) as Message
const raw = (seq: number, name: string, content: unknown[]) => ({ seq, message: decodeRow({
    id: id(name), type: "assistant", agent: "build", model: facts().model, content,
    time: { created: seq * 100, completed: seq * 100 + 1 },
}) })
const tool = (call: string, body: string) => ({ type: "tool", id: call, name: "read",
    state: { status: "completed", input: {}, content: [{ type: "text", text: body }] }, time: { created: 100, completed: 101 } })

async function round(model: { providerID: string; id: string }, carry: number, counts?: { input: number; limit: number; unit: "tokens" }) {
    const logs: { message: string; data: any }[] = []
    const logger: any = { info(m: string, d: any) { logs.push({ message: m, data: d }) }, debug(m: string, d: any) { logs.push({ message: m, data: d }) }, warn() {}, error() {} }
    const core = createFake(Array.from({ length: 8 }, (_, i) => raw(i + 1, `out${i}`, [tool(`call_${i}`, `output ${i} `.repeat(1500))])),
        { sessionID: SESSION, budgets: { floor: 2000, preRender: 2000, prepared: 2000 } })
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true }); await core.drive.enroll(facts())
    const slot = createIcmV2SessionState() as RecordsSession
    slot.policy = createSessionState(); slot.policy.sessionId = SESSION; slot.policy.agentName = "build"
    const c = structuredClone(defaultConfig); c.compactionAuto = false; c.contextAwareness.overflowProtection.maxWithheldOutputs = 16
    let f = { ...facts((await core.domain.view(SESSION, { presented: false })).revision), model, reading: undefined,
        capacity: { ...facts().capacity, context: 628_000, input: 500_000, output: 128_000, ceiling: 500_000, auto: false } } as any
    const accounting = createIcmV2Accounting({ context: core.domain, getSlot: () => slot, config: c, logger, now: () => 0 })
    const floorState: { current?: FloorState } = {}
    const floor = createIcmV2Floor({ ...accounting, context: core.domain, getSlot: () => slot, config: c, logger, now: () => 0,
        state: (s: RecordsSession) => (floorState.current ??= s.floor ??= { offers: [] }) })
    const hooks: OwnerHooks = { ...FOUNDATION_OWNER.hooks, project: accounting.project, floor: floor.floor,
        preRender: async (input) => { await floor.preRender(input); await accounting.preRender(input) },
        prepared: async (input) => { await floor.prepared(input); await accounting.prepared(input) } }
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true, hooks })
    await hooks.preRender(f)
    const rows = await core.domain.bodies(SESSION, undefined, { presented: true, boundary: f.model })
    const messages: Message[] = [], sources = new Map<Message, any>()
    for (const row of rows) {
        if (row.type !== "assistant") continue
        const content: any[] = [], results: { item: number; part: any }[] = []
        for (const [index, part] of row.content.entries()) if (part.type === "tool") {
            content.push({ type: "tool-call", id: part.id, name: part.name, input: part.state.input, providerExecuted: false })
            results.push({ item: index, part: { type: "tool-result", id: part.id, name: part.name, providerExecuted: false,
                result: { type: "content", value: "content" in part.state ? part.state.content : [] } } })
        }
        if (!content.length) continue
        const a = message("assistant", row.id, content); messages.push(a); sources.set(a, { row: row.id })
        for (const r of results) { const m = message("tool", undefined, [r.part]); messages.push(m); sources.set(m, { row: row.id, item: r.item }) }
    }
    const request = { messages, system: [], tools: [] } as unknown as LLMRequest
    const result = await accounting.project({ ...f, assistantMessageID: id("next"), attempt: 0, request, sources } as any)
    const data = accounting.getFrame(SESSION) as any
    assert.ok(result.figure > 0 && data?.projection, "PREMISE: ICM projected the request")
    data.projection.components.reasoningCarry = carry
    await core.drive.prepared({ sessionID: SESSION, assistantMessageID: id("next"), attempt: 0, revision: f.revision, boundary: f.model, request })
    const input = { sessionID: SESSION, mode: "late", revision: (await core.domain.view(SESSION, { presented: false })).revision,
        projected: result.figure, target: result.figure, tailSeq: 8, rejected: GPT_REJECTION, ...(counts ? { counts } : {}) } as FloorInput
    const outcome = await floor.floor(input)
    return { outcome, logs, excess: logs.find((l) => l.message === "ICM late floor adds the OpenAI reasoning excess") }
}

test("wiring: on openai the count-less late round adds the excess and withholds more; Anthropic and a round with counts do not", async () => {
    const gpt = await round({ providerID: "openai", id: "gpt-6.1-sol" }, 30_000)
    assert.ok(gpt.excess, "the excess is applied and logged")
    assert.equal(gpt.excess.data.excess, 49_800)
    assert.equal(gpt.excess.data.reasoningCarry, 30_000)
    const plain = await round({ providerID: "openai", id: "gpt-6.1-sol" }, 0)
    assert.equal(plain.excess, undefined, "no reasoning, no excess")
    assert.ok(gpt.outcome.commit && plain.outcome.commit, "both rounds withhold")
    assert.ok(gpt.outcome.commit.records.length > plain.outcome.commit.records.length,
        `the excess withholds more outputs (${gpt.outcome.commit.records.length} against ${plain.outcome.commit.records.length})`)
    // Anthropic counts in its own currency, so it is compared with its own no-reasoning round.
    const claude = await round({ providerID: "anthropic", id: "claude-opus-5-5" }, 30_000)
    const claudePlain = await round({ providerID: "anthropic", id: "claude-opus-5-5" }, 0)
    assert.equal(claude.excess, undefined, "Anthropic: no excess")
    assert.ok(claude.outcome.commit && claudePlain.outcome.commit)
    assert.equal(claude.outcome.commit.records.length, claudePlain.outcome.commit.records.length, "Anthropic withholds what its no-reasoning round does")
    const counted = await round({ providerID: "openai", id: "gpt-6.1-sol" }, 30_000, { input: 520_423, limit: 500_000, unit: "tokens" })
    const countedPlain = await round({ providerID: "openai", id: "gpt-6.1-sol" }, 0, { input: 520_423, limit: 500_000, unit: "tokens" })
    assert.equal(counted.excess, undefined, "a round with counts: no excess")
    assert.equal(counted.outcome.commit?.records.length, countedPlain.outcome.commit?.records.length, "a round with counts withholds what it did without reasoning")
})

// Review M-2 (relay 2026-11-09T13-15_review_icm3-gptlate.md): the carry is not always the last reading's reported
// reasoning. Produced, not set by hand: a 5,000-reasoning reading, then a management anchor reporting 3,000, then the
// production `armPostManagementBaseline`. While the baseline is held the next request's carry is 5,000 + 3,000 = 8,000
// and the excess is 1.66 x 8,000 (the director's unit, msg5664); without the baseline (clean) it is 1.66 x 3,000.
for (const held of [false, true])
    test(`real path (${held ? "HOLD" : "clean"}): the excess is 1.66 x the produced reasoning carry of the rejected request`, async () => {
        const h = await createA3Fixture({ model: { providerID: "openai", id: "gpt-6.1-sol" } as any, carrier: "refuse", initialTotal: 40_000,
            change(config) { config.contextAwareness.thresholds.managementPhase = 0; config.contextAwareness.accumulationInterval.optimize = 150_000 } })
        try {
            const reasoning = (tag: string) => ({ type: "reasoning", text: "", native: { reasoningEncryptedContent: `fixture-${tag}` } })
            await h.prepare("msg_reasoning_first")
            await h.complete("msg_reasoning_first", undefined, [reasoning("first"), a3Tool("call-first", "first output ".repeat(400), "grep")],
                { tokens: a3Usage(45_000, 5_000) })
            await h.prepare("msg_reasoning_anchor")
            assert.equal(h.state().contextAwareness.overflowReasoningCarry, 5_000, "PREMISE: the first reading's reasoning is carried")
            await h.complete("msg_reasoning_anchor", undefined, [reasoning("anchor"), a3Tool("call-anchor", "anchor output ".repeat(400), "grep")],
                { tokens: a3Usage(48_000, 3_000) })
            if (held) {
                const anchor: any = { info: { id: "msg_reasoning_anchor", role: "assistant", sessionID: h.sid, time: { created: Date.now(), completed: Date.now() } }, parts: [] }
                armPostManagementBaseline(h.state(), [anchor], 190_000, 30)
                assert.equal(h.state().contextAwareness.postManagementBaseline?.overflowReasoningCarry, 5_000, "PREMISE: the baseline holds the earlier carry")
            }
            await h.prepare("msg_reasoning_next")
            const state = h.state(), data = h.services.accounting.getFrame(h.sid)!
            const carry = data.projection!.components.reasoningCarry
            assert.equal(carry, held ? 8_000 : 3_000, held ? "HOLD: R_prev + R_anchor" : "clean: the anchor reading's reasoning")
            assert.equal(!!state.contextAwareness.postManagementBaseline?.active, held)
            const own = { assistantMessageID: data.assistantMessageID, attempt: data.attempt, revision: data.revision }
            const input = { sessionID: h.sid, mode: "late", revision: data.revision, projected: data.figure, target: data.figure,
                tailSeq: 1, rejected: GPT_REJECTION } as unknown as FloorInput
            assert.equal(lateReasoningExcess(input, data, own, state), held ? 13_280 : 4_980)
        } finally { await h.close() }
    })