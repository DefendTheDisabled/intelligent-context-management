// Author: Partner-Opus 2026-11-13T19:12-06:00
//
// CP-ctx-084 - the removal-credit kernel, the route predicate and resolution, and the thinking wrapper (section 8:
// T-1, T-2, T-4, T-5, T-10). The v2 consumers (queue, priceApplicationChange, creditAfterReading, floor tier zero,
// token quote, stored credits, near-line phase/floor) are tests/host-v2-reasoning-credit.test.ts; the agent-facing
// figures are tests/claude-reasoning-preview.test.ts; the history-unchanged counting control (T-7) is
// tests/claude-reasoning-history-count.test.ts.
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
    GUARDED_STRUCTURE_REVISION,
    guardRemovalApplication,
    type RemovalAdjustment,
    type RemovalComponents,
    type RemovalScope,
    type ScopedRemovalAccounting,
} from "../lib/accounting/removal-guard.js"
import { isAnthropicFamilyRoute, resolveOverflowTokenCounter } from "../lib/token-utils.js"
import { omitsReasoningCredit, resolveRemovalRoute, type RemovalRoute } from "../lib/accounting/reasoning-credit.js"
import { MODEL_REGISTRATIONS, ROUTE_REGISTRATIONS } from "../lib/accounting/model-registrations.js"
import { collectRemovedMass, priceRemovedMass } from "../lib/tools/compress.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import { createSessionState } from "../lib/state/state.js"
import { prepareStagedQueue, valueQueueApplication } from "../lib/state/staged-queue.js"
import { guardQueueApplication } from "../lib/tools/guarded-queue-accounting.js"
import { priceDetailedProjectionView } from "../lib/tools/projection-queue-valuation.js"
import { productionFixture, message } from "./cp054-production-fixture.js"
import type { WithParts } from "../lib/state/types.js"

const scope = (removed: Partial<RemovalComponents>, added = 0): RemovalScope => ({
    removed: { ordinary: 0, reasoning: 0, framing: 0, ...removed },
    added,
})
const EMPTY = scope({})

/** The CP-ctx-065 guard exactly as it was before CP-ctx-084 (53d4d1c5): `creditReasoning: true` must equal it. */
function legacyGuard(
    base: number,
    growth: number,
    accounting: ScopedRemovalAccounting,
    postRemovalBasis = growth,
    preRemovalBasis = base,
): RemovalAdjustment {
    const scopedDebit = (s: RemovalScope, reasoning: boolean) =>
        s.removed.ordinary + s.removed.framing + (reasoning ? s.removed.reasoning : 0)
    const contradictory = (reasoning: boolean) =>
        scopedDebit(accounting.pre, reasoning) > preRemovalBasis ||
        scopedDebit(accounting.post, reasoning) > Math.max(0, postRemovalBasis) ||
        (scopedDebit(accounting.pre, reasoning) + scopedDebit(accounting.post, reasoning) > 0 &&
            scopedDebit(accounting.pre, reasoning) + scopedDebit(accounting.post, reasoning) >= base + growth)
    const contradicted = contradictory(true)
    const omitReasoning =
        contradicted && (accounting.pre.removed.reasoning > 0 || accounting.post.removed.reasoning > 0)
    const degraded = contradicted && (!omitReasoning || contradictory(false))
    const debit = (s: RemovalScope) =>
        degraded ? 0 : s.removed.ordinary + s.removed.framing + (omitReasoning ? 0 : s.removed.reasoning)
    const preDelta = debit(accounting.pre) - accounting.pre.added
    const postDelta = debit(accounting.post) - accounting.post.added
    const preCount = base - preDelta
    const postCount = growth - postDelta
    return {
        structureRevision: GUARDED_STRUCTURE_REVISION,
        preCount,
        postCount,
        count: preCount + postCount,
        preDelta,
        postDelta,
        withheldCredit: contradicted,
        degraded,
    }
}

const ANTHROPIC: RemovalRoute = { providerID: "anthropic", modelID: "claude-opus-5" }
const GPT: RemovalRoute = { providerID: "openai", modelID: "gpt-6.1-sol" }
const OTHER: RemovalRoute = { providerID: "google", modelID: "gemini-3.8-flash" }

function assistant(id: string, created: number, route: NonNullable<RemovalRoute>, parts: unknown[]): WithParts {
    const m = message(id, created, parts) as any
    Object.assign(m.info, { providerID: route.providerID, modelID: route.modelID })
    return m
}
function user(id: string, created: number, route: RemovalRoute | undefined, text = "a request"): WithParts {
    const m = message(id, created, [{ id: `${id}-t`, type: "text", text }], "user") as any
    if (route) m.info.model = { providerID: route.providerID, modelID: route.modelID }
    else delete m.info.model
    return m
}
const reasoningPart = (id: string, text: string) => ({ id, type: "reasoning", text })

/** The removed mass of `removed`, priced in the neutral legacy body currency for the request route `route`. */
function priced(messages: WithParts[], removed: string[], route: RemovalRoute) {
    const state = createSessionState()
    const collected = collectRemovedMass(state, new Set(removed), messages, new Set(), undefined, route)
    return { collected, priced: priceRemovedMass(collected, LEGACY_BODY_COUNTER) }
}

describe("CP-ctx-084 T-1 - the guard option", () => {
    it("creditReasoning:true and the default are byte-identical to the pre-CP-ctx-084 guard across a case grid", () => {
        let compared = 0
        let contradicted = 0
        for (const base of [0, 50, 100, 110, 112, 500])
            for (const growth of [0, 20, 200])
                for (const pre of [scope({}), scope({ ordinary: 60, reasoning: 10, framing: 42 }), scope({ ordinary: 5, reasoning: 300 }, 7), scope({ ordinary: 400 })])
                    for (const post of [EMPTY, scope({ ordinary: 15, reasoning: 30 }), scope({ framing: 250 }, 3)]) {
                        const accounting = { pre, post }
                        const expected = legacyGuard(base, growth, accounting)
                        assert.deepEqual(guardRemovalApplication(base, growth, accounting), expected)
                        assert.deepEqual(guardRemovalApplication(base, growth, accounting, growth, base, { creditReasoning: true }), expected)
                        assert.deepEqual(
                            guardRemovalApplication(base, growth, accounting, growth + 5, base + 3, {}),
                            legacyGuard(base, growth, accounting, growth + 5, base + 3),
                        )
                        compared++
                        if (expected.withheldCredit) contradicted++
                    }
        // The grid reaches the contradiction branches, so equality is not a quiet-path coincidence.
        assert.equal(compared, 216)
        assert.ok(contradicted > 20 && contradicted < compared - 20)
    })
    it("creditReasoning:false excludes reasoning from BOTH scopes' debits from the start", () => {
        const accounting = { pre: scope({ ordinary: 100, reasoning: 50, framing: 10 }, 5), post: scope({ ordinary: 20, reasoning: 30 }) }
        const credited = guardRemovalApplication(1_000, 200, accounting)
        const policy = guardRemovalApplication(1_000, 200, accounting, 200, 1_000, { creditReasoning: false })
        assert.equal(credited.preDelta, 155)
        assert.equal(credited.postDelta, 50)
        assert.equal(policy.preDelta, 105, "pre: ordinary + framing - added, no reasoning")
        assert.equal(policy.postDelta, 20, "post: ordinary only, no reasoning")
        assert.equal(policy.count, 1_000 - 105 + 200 - 20)
        assert.equal(policy.withheldCredit, false)
        assert.equal(policy.degraded, false)
    })
    it("the policy alone sets no omission mark, even where crediting the reasoning would have contradicted", () => {
        const accounting = { pre: scope({ ordinary: 100, reasoning: 50, framing: 10 }), post: EMPTY }
        const credited = guardRemovalApplication(120, 0, accounting)
        assert.equal(credited.withheldCredit, true, "CONTROL: credited, 160 > 120 contradicts")
        const policy = guardRemovalApplication(120, 0, accounting, 0, 120, { creditReasoning: false })
        assert.equal(policy.withheldCredit, false)
        assert.equal(policy.degraded, false)
        assert.equal(policy.preCount, 10)
        const post = guardRemovalApplication(1_000, 40, { pre: EMPTY, post: scope({ ordinary: 30, reasoning: 100 }) }, 40, 1_000, { creditReasoning: false })
        assert.equal(post.withheldCredit, false)
        assert.equal(post.postCount, 10)
    })
    it("an ordinary contradiction in the remaining debit still marks withheldCredit and degraded", () => {
        const accounting = { pre: scope({ ordinary: 105, reasoning: 50 }, 4), post: EMPTY }
        const policy = guardRemovalApplication(100, 0, accounting, 0, 100, { creditReasoning: false })
        assert.equal(policy.withheldCredit, true)
        assert.equal(policy.degraded, true)
        assert.equal(policy.preDelta, -4, "degraded: no debit, the addition still counts")
        assert.equal(policy.count, 104)
    })
})

describe("CP-ctx-084 T-2 - route predicate, resolution and policy", () => {
    const claudeArm = (route: { providerId: string; modelId: string }) => resolveOverflowTokenCounter(route).kind.startsWith("claude2x")
    it("the predicate matches the overflow counter's Claude arm for every registered route", () => {
        const routes: Array<{ providerId: string; modelId: string }> = []
        for (const r of ROUTE_REGISTRATIONS.values()) routes.push({ providerId: r.providerId, modelId: r.modelId })
        for (const modelId of MODEL_REGISTRATIONS.keys())
            for (const providerId of ["anthropic", "gateway", "opencode"]) routes.push({ providerId, modelId })
        let anthropic = 0
        for (const route of routes) {
            const expected = claudeArm(route)
            assert.equal(isAnthropicFamilyRoute(route), expected, `${route.providerId}/${route.modelId}`)
            assert.equal(omitsReasoningCredit({ providerID: route.providerId, modelID: route.modelId }), expected, `policy ${route.providerId}/${route.modelId}`)
            if (expected) anthropic++
        }
        assert.ok(anthropic > 0 && anthropic < routes.length, "the registered set has both kinds")
    })
    it("trimming and case are the counter's; GPT wins over an Anthropic spelling; custom spellings follow the counter", () => {
        const cases: Array<[{ providerId: string; modelId: string }, boolean]> = [
            [{ providerId: "  Anthropic ", modelId: " Some-Model " }, true],
            [{ providerId: "vertex", modelId: "  CLAUDE-OPUS-5 " }, true],
            [{ providerId: "anthropic", modelId: "gpt-6.1-sol" }, false],
            [{ providerId: "my-anthropic-proxy", modelId: "gpt-6-astra" }, false],
            [{ providerId: "my-anthropic-proxy", modelId: "echo" }, true],
            [{ providerId: "gateway", modelId: "proxy-sonnet-6" }, true],
            [{ providerId: "gateway", modelId: "Fable-Next" }, true],
            [{ providerId: "gateway", modelId: "echo" }, false],
            [{ providerId: "openai", modelId: "gpt-6.1-sol" }, false],
        ]
        for (const [route, expected] of cases) {
            assert.equal(isAnthropicFamilyRoute(route), expected, JSON.stringify(route))
            assert.equal(claudeArm(route), expected, `counter ${JSON.stringify(route)}`)
            assert.equal(omitsReasoningCredit({ providerID: route.providerId, modelID: route.modelId }), expected)
        }
    })
    it("resolution: the serving model wins; else the latest eligible user model; a latest user without one is unknown", () => {
        const state = createSessionState()
        const history = [user("u1", 1, ANTHROPIC), assistant("a1", 2, ANTHROPIC, []), user("u2", 3, GPT), assistant("a2", 4, GPT, [])]
        assert.deepEqual(resolveRemovalRoute(state, history), GPT)
        ;(state as any).requestContext = { ...(state as any).requestContext, servingModel: { ...ANTHROPIC } }
        assert.deepEqual(resolveRemovalRoute(state, history), ANTHROPIC, "the serving model wins on disagreement")
        const unserved = createSessionState()
        const latestWithout = [...history, user("u3", 5, undefined)]
        assert.equal(resolveRemovalRoute(unserved, latestWithout), null, "no search further back")
        assert.equal(resolveRemovalRoute(unserved, []), null)
    })
    it("policy: holds for Anthropic-family and unknown routes, not for GPT or another provider", () => {
        assert.equal(omitsReasoningCredit(null), true)
        assert.equal(omitsReasoningCredit(undefined), true)
        assert.equal(omitsReasoningCredit(ANTHROPIC), true)
        assert.equal(omitsReasoningCredit(GPT), false)
        assert.equal(omitsReasoningCredit(OTHER), false)
        assert.equal(omitsReasoningCredit({ providerID: "test", modelID: "test" }), false)
    })
})

describe("CP-ctx-084 T-4 - the GPT route is unchanged", () => {
    it("replayed encrypted reasoning keeps floor(0.8 R) and is credited; converted visible text is ordinary and credited", () => {
        const encrypted = assistant("g1", 2, GPT, [
            { id: "g1-text", type: "text", text: "a visible GPT answer" },
            { id: "g1-enc", type: "reasoning", text: "", metadata: { openai: { reasoningEncryptedContent: "SECRET" } } },
            { id: "g1-finish", type: "step-finish", tokens: { reasoning: 1001 } },
        ])
        const converted = assistant("c1", 3, ANTHROPIC, [reasoningPart("c1-r", "converted Claude thinking shown to GPT as text")])
        const messages = [user("u1", 1, GPT), encrypted, converted, user("u2", 4, GPT)]
        const { collected, priced: p } = priced(messages, ["g1", "c1"], GPT)
        assert.equal(collected.omitsReasoningCredit, false)
        assert.equal(collected.reasoningCount, 1, "the converted part is not reasoning off-policy")
        assert.ok(p.reasoning >= 800, "floor(0.8 x 1001) replayed")
        const accounting = { pre: scope(p), post: EMPTY }
        const guard = guardRemovalApplication(100_000, 0, accounting, 0, 100_000, { creditReasoning: !omitsReasoningCredit(GPT) })
        assert.equal(guard.preDelta, p.ordinary + p.reasoning + p.framing, "everything credited, as today")
        assert.deepEqual(guard, legacyGuard(100_000, 0, accounting))
    })
    it("a non-Anthropic queue through the real producer and guardQueueApplication still credits reasoning", async () => {
        const f = productionFixture()
        f.raw.find((m) => m.info.id === "R1")!.parts.push(
            { id: "enc", type: "reasoning", text: "", metadata: { openai: { reasoningEncryptedContent: "SECRET-ENCRYPTED" } } } as any,
            { id: "finish", type: "step-finish", tokens: { reasoning: 1001 } } as any,
        )
        await f.compress([f.outputRef("keepAA")])
        const prepared = prepareStagedQueue(f.state, f.raw, f.logger)
        const effects = valueQueueApplication(prepared)
        const guarded = guardQueueApplication(f.state, prepared, effects, f.raw)
        const removed = guarded.removalAccounting!.pre.removed
        assert.ok(removed.reasoning >= 800)
        assert.equal(guarded.removalGuard!.preDelta, removed.ordinary + removed.framing + removed.reasoning - guarded.removalAccounting!.pre.added)
        // CONTROL on the same queue: serving an Anthropic model withholds exactly the reasoning debit.
        ;(f.state as any).requestContext = { ...(f.state as any).requestContext, servingModel: { ...ANTHROPIC } }
        const policy = guardQueueApplication(f.state, prepared, effects, f.raw)
        const accounted = policy.removalAccounting!.pre
        assert.equal(policy.removalGuard!.preDelta, accounted.removed.ordinary + accounted.removed.framing - accounted.added)
        assert.equal(policy.removalGuard!.withheldCredit, false)
    })
})

describe("CP-ctx-084 T-5 - converted reasoning where the policy holds", () => {
    const history = (requestRoute: NonNullable<RemovalRoute>, producer: NonNullable<RemovalRoute>) => [
        user("u1", 1, requestRoute),
        assistant("x1", 2, producer, [
            { id: "x1-t", type: "text", text: "ordinary words that stay credited" },
            reasoningPart("x1-r", "VISIBLE CONVERTED THINKING FROM ANOTHER MODEL"),
        ]),
        user("u2", 3, requestRoute),
    ]
    it("the kernel walk classifies it as reasoning on Anthropic and unknown routes, so it earns no credit", () => {
        for (const route of [ANTHROPIC, null] as const) {
            const messages = history(ANTHROPIC, GPT)
            const { collected, priced: p } = priced(messages, ["x1"], route)
            assert.equal(collected.omitsReasoningCredit, true)
            assert.equal(collected.reasoningCount, 1, "converted thinking is reasoning where the policy holds")
            assert.ok(p.reasoning > 0)
            const guard = guardRemovalApplication(10_000, 0, { pre: scope(p), post: EMPTY }, 0, 10_000, { creditReasoning: !omitsReasoningCredit(route) })
            assert.equal(guard.preDelta, p.ordinary + p.framing, "the converted thinking earns 0")
        }
    })
    it("GPT and another non-Anthropic route: converted visible text is ordinary and credited, as today", () => {
        for (const route of [GPT, OTHER]) {
            const { collected, priced: p } = priced(history(route!, ANTHROPIC), ["x1"], route)
            assert.equal(collected.omitsReasoningCredit, false)
            assert.equal(collected.reasoningCount, 0)
            const { priced: same } = priced(history(route!, route!), ["x1"], route)
            assert.ok(same.reasoning > 0, "CONTROL: unconverted, the same part is reasoning")
            assert.equal(p.ordinary, same.ordinary + same.reasoning, "converted: it moves to ordinary, unchanged in size")
            const guard = guardRemovalApplication(10_000, 0, { pre: scope(p), post: EMPTY }, 0, 10_000, { creditReasoning: !omitsReasoningCredit(route) })
            assert.equal(guard.preDelta, p.ordinary + p.reasoning + p.framing)
        }
    })
    it("the queue valuation (v2's applied-change pricing kind) agrees, and an omitted part removes nothing", async () => {
        // The serving route is set before staging, as production stages and executes on the request's route.
        const run = async (route: RemovalRoute, converted: boolean) => {
            const f = productionFixture()
            ;(f.state as any).requestContext = { ...(f.state as any).requestContext, servingModel: route ? { ...route } : undefined }
            const r1 = f.raw.find((m) => m.info.id === "R1")!
            Object.assign(r1.info, { providerID: "openai", modelID: "gpt-6.1-sol" })
            if (converted) r1.parts.push(reasoningPart("r1-converted", "CONVERTED THINKING, PRESENTED UNSIGNED") as any)
            await f.compress([f.outputRef("keepAA")])
            const prepared = prepareStagedQueue(f.state, f.raw, f.logger)
            const effects = valueQueueApplication(prepared)
            return guardQueueApplication(f.state, prepared, effects, f.raw)
        }
        const policy = await run(ANTHROPIC, true)
        const pre = policy.removalAccounting!.pre
        assert.ok(pre.removed.reasoning > 0, "the unsigned-compatible form is priced as reasoning")
        assert.equal(policy.removalGuard!.preDelta, pre.removed.ordinary + pre.removed.framing - pre.added)
        const off = await run({ providerID: "test", modelID: "test" }, true)
        const offPre = off.removalAccounting!.pre
        assert.equal(offPre.removed.reasoning, 0, "CONTROL: off-policy the converted part is ordinary")
        assert.equal(off.removalGuard!.preDelta, offPre.removed.ordinary + offPre.removed.framing - offPre.added)
        assert.ok(offPre.removed.ordinary > pre.removed.ordinary, "off-policy the converted mass is credited as ordinary")
        // The v2 default (signature required): Core omits an unsigned converted part, so there is nothing to remove.
        const omitted = await run(ANTHROPIC, false)
        assert.equal(omitted.removalAccounting!.pre.removed.reasoning, 0)
        assert.equal(omitted.removalGuard!.preDelta, policy.removalGuard!.preDelta, "no credit either way")
    })
    it("v2's applied-change pricing (priceDetailedProjectionView) gives converted reasoning the policy's kind", () => {
        const f = productionFixture()
        const r1 = f.raw.find((m) => m.info.id === "R1")!
        Object.assign(r1.info, { providerID: "openai", modelID: "gpt-6.1-sol" })
        r1.parts.push(reasoningPart("r1-converted", "CONVERTED THINKING, PRESENTED UNSIGNED") as any)
        const partition: any = {
            preAnchorMessageIds: new Set(f.raw.map((m) => m.info.id)),
            preAnchorSummaryCarrierIds: new Set(),
            anchorMessageId: "execute-author",
        }
        const counter: any = { kind: "test", count: (t: string) => t.length, countBatch: (ts: string[]) => ts.join(" ").length }
        const kindOf = (route: RemovalRoute) => {
            const { entries } = priceDetailedProjectionView(f.state, f.raw, counter, partition, "before", route)
            const found = [...entries].filter(([key]) => key.includes("r1-converted"))
            assert.equal(found.length, 1)
            assert.ok(found[0][1].tokens > 0)
            return found[0][1].kind
        }
        assert.equal(kindOf(ANTHROPIC), "reasoning")
        assert.equal(kindOf(null), "reasoning", "unknown route")
        assert.equal(kindOf({ providerID: "openai", modelID: "gpt-6-astra" }), "ordinary", "CONTROL: converted, GPT route")
        assert.equal(kindOf({ providerID: "test", modelID: "test" }), "ordinary", "CONTROL: converted, another route")
        assert.equal(kindOf({ providerID: "openai", modelID: "gpt-6.1-sol" }), "reasoning", "CONTROL: unconverted")
    })
})

describe("CP-ctx-084 T-10 - the thinking wrapper, through the producer and the guard", () => {
    const thinking = ["first private chain of thought .....", "second private chain of thought ....", "third private chain of thought ....."]
    const three = (route: NonNullable<RemovalRoute>) => [
        user("u1", 1, route),
        assistant("t1", 2, route, [
            { id: "t1-text", type: "text", text: "an ordinary answer the model gave" },
            ...thinking.map((text, i) => reasoningPart(`t1-r${i}`, text)),
        ]),
        user("u2", 3, route),
    ]
    it("where the policy holds, three reasoning blocks carry their 36 wrapper tokens; the guard credits none of them", () => {
        const { collected, priced: policy } = priced(three(ANTHROPIC), ["t1"], ANTHROPIC)
        const { priced: gpt } = priced(three(GPT), ["t1"], GPT)
        assert.equal(collected.reasoningCount, 3)
        assert.equal(policy.ordinary, gpt.ordinary)
        assert.equal(policy.reasoning - gpt.reasoning, 36)
        assert.equal(gpt.framing - policy.framing, 36)
        assert.equal(policy.ordinary + policy.reasoning + policy.framing, gpt.ordinary + gpt.reasoning + gpt.framing, "the total never changes")
        const guard = guardRemovalApplication(10_000, 0, { pre: scope(policy), post: EMPTY }, 0, 10_000, { creditReasoning: false })
        assert.equal(guard.preDelta, gpt.ordinary + gpt.framing - 36, "no wrapper token is credited")
    })
    it("on GPT and another non-Anthropic route the allocation and the guard's three results are today's", () => {
        for (const route of [GPT, OTHER]) {
            const one = [
                user("u1", 1, route!),
                assistant("o1", 2, route!, [
                    { id: "o1-text", type: "text", text: "an ordinary answer the model gave, with more words in it" },
                    reasoningPart("o1-r", "one private chain of thought with forty plus characters"),
                ]),
                user("u2", 3, route!),
            ]
            const { collected, priced: p } = priced(one, ["o1"], route)
            assert.equal(collected.omitsReasoningCredit, false)
            assert.ok(p.framing >= 12 + 15, "the one wrapper stays in framing")
            const N = p.ordinary + p.framing
            const T = N + p.reasoning
            assert.ok(p.reasoning > 8, "the reasoning-only case needs more than eight reasoning tokens")
            const credit = !omitsReasoningCredit(route)
            const run = (base: number) => {
                const accounting = { pre: scope(p), post: EMPTY }
                const result = guardRemovalApplication(base, 0, accounting, 0, base, { creditReasoning: credit })
                assert.deepEqual(result, legacyGuard(base, 0, accounting), `today's result at basis ${base}`)
                return result
            }
            const healthy = run(T + 388)
            assert.equal(healthy.count, 388)
            assert.equal(healthy.withheldCredit, false)
            const reasoningOnly = run(N + 8)
            assert.equal(reasoningOnly.count, 8)
            assert.equal(reasoningOnly.withheldCredit, true)
            assert.equal(reasoningOnly.degraded, false)
            const remaining = run(N - 2)
            assert.equal(remaining.count, N - 2, "degraded: no debit (a fold on every route gives 10, not degraded)")
            assert.equal(remaining.degraded, true)
        }
    })
})
