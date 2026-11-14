import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { createOrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter.js"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry.js"
import {
    CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
    CLAUDE_UTOK_V5_SONNET_DESCRIPTOR,
} from "../lib/accounting/claude-utok-all-family.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import {
    MODEL_REGISTRATIONS,
    PROVIDER_CORROBORATION,
    routeKey,
    type RouteRegistration,
} from "../lib/accounting/model-registrations.js"
import {
    emptyRemoval,
    guardRemovalApplication,
    REMOVAL_GUARD_QUALIFIER,
    type RemovalComponents,
} from "../lib/accounting/removal-guard.js"
import {
    buildOrdinaryCounterEpoch,
    classifyOrdinaryEpochRelation,
    GUARDED_STRUCTURE_REVISION,
    LEGACY_STRUCTURE_REVISION,
    parseOrdinaryCounterEpoch,
} from "../lib/state/ordinary-counter-epoch.js"
import { epochBodyDescriptor } from "../lib/state/ordinary-accounting.js"
import { loadSessionState } from "../lib/state/persistence.js"
import type { PostManagementBaseline } from "../lib/state/types.js"
import { restoreFromPersistence, createSessionState } from "../lib/state/state.js"
import { setContextCount } from "../lib/state/context-count.js"
import { updateContextUsage } from "../lib/hooks.js"
import { buildOverflowReplacementNotice } from "../lib/messages/overflow-protection.js"
import { recordDegradation } from "../lib/messages/overflow-currency.js"
import {
    guardQueueApplication,
    queueRemovalAccounting,
} from "../lib/tools/guarded-queue-accounting.js"
import {
    armPostManagementBaseline,
    estimatePostAnchorGrowth,
} from "../lib/state/post-management-baseline.js"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting.js"
import { deriveCurrentCompressionSnapshot } from "../lib/messages/apply-management.js"
import { createExecuteTool, createPruneTool, createDistillTool } from "./kernel-tool-context.js"
import { syncToolCache } from "../lib/state/tool-cache.js"
import { stepChronology } from "../lib/state/utils.js"
import {
    callbackEnvelopePrefix,
    callbackEnvelopeSuffix,
    classifyAsyncCallbacks,
} from "../lib/messages/async-task-return.js"
import {
    decodeCandidateV7,
    serializeCandidateV7,
} from "../lib/state/output-authority-transaction-candidate.js"
import { snapshotPersistedSessionState } from "../lib/state/persistence.js"
import { prepareStagedQueue, valueQueueApplication } from "../lib/state/staged-queue.js"
import { computeLiveRemoved, measureMessageTokensFor } from "../lib/tools/compress.js"
import { productionFixture, message, toolPart } from "./cp054-production-fixture.js"
import { observeTestReadingRequest } from "./ordinary-epoch-fixture.js"
import {
    injectedModernRegistry,
    INJECTED_OPUS_ALIAS_IDENTITY,
} from "./cp058-injected-modern-registry.js"
import { saveSessionState } from "./v1-sidecar-save.js"

const quiet = { warn() {} }
const savedBaseline = (value: NonNullable<Awaited<ReturnType<typeof loadSessionState>>>) =>
    (value.session.contextAwareness as { postManagementBaseline: PostManagementBaseline })
        .postManagementBaseline
const identity = (
    modelId: string,
    providerId = "anthropic",
    apiModelId: string | null = modelId,
) => ({ providerId, modelId, apiModelId })
async function registry(
    options: { routes?: ReadonlyMap<string, RouteRegistration>; declined?: string } = {},
) {
    const opus = createOrdinaryBodyCounter(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR, (text) => text.length)
    const sonnet = createOrdinaryBodyCounter(
        CLAUDE_UTOK_V5_SONNET_DESCRIPTOR,
        (text) => text.length + 1,
    )
    const registrations = new Map(MODEL_REGISTRATIONS)
    if (options.declined)
        registrations.set(options.declined, {
            apiModelId: options.declined,
            admission: "unavailable",
        })
    const counters = await createOrdinaryCounterRegistry({
        legacyCounter: LEGACY_BODY_COUNTER,
        logger: quiet,
        routes: options.routes,
        registrations,
        synchronousFallback: false,
        profiles: [
            { descriptor: opus, load: async () => opus },
            { descriptor: sonnet, load: async () => sonnet },
        ],
    })
    await counters.prepareFor(identity("claude-opus-6"))
    await counters.prepareFor(identity("claude-opus-5"))
    return { counters, opus, sonnet }
}

describe("CP065 §7.1 — Claude generation default and confusables", () => {
    for (const [model, family] of [
        ["claude-opus-5-5", "opus"],
        ["claude-fable-5.2", "opus"],
        ["claude-sonnet-6", "sonnet"],
        ["claude-haiku-5", "opus"],
        ["claude-new-line-12.1", "opus"],
    ] as const) {
        it(`recognizes ${model} as a distinct class proxy`, async () => {
            const { counters, opus, sonnet } = await registry()
            const choice = counters.selectPreferred(identity(model))
            assert.equal(choice.counter, family === "opus" ? opus : sonnet)
            assert.equal(choice.admission, "class-proxy")
            assert.equal(choice.basis, "class-proxy")
            assert.equal(choice.classProxyId, "claude-generation-class-modern")
        })
    }
    for (const model of [
        "claude-opus-4-5",
        "claude-3-5-sonnet",
        "claude-2",
        "not-claude-opus-5",
        "gpt-6-astra",
        "claude-opus-five",
        "opus-5",
    ]) {
        it(`does not infer the Claude class from ${model}`, async () => {
            const { counters } = await registry()
            assert.equal(counters.selectPreferred(identity(model)).counter, counters.legacy)
        })
    }
    it("keeps exact qualification and explicit decline ahead of class default", async () => {
        const { counters, opus } = await registry({ declined: "claude-opus-6" })
        assert.equal(counters.selectPreferred(identity("claude-opus-5")).admission, "exact")
        assert.equal(counters.selectPreferred(identity("claude-opus-5")).counter, opus)
        assert.equal(counters.selectPreferred(identity("claude-opus-6")).admission, "unavailable")
        assert.equal(
            counters.selectPreferred(identity("claude-opus-6", "anthropic", null)).admission,
            "unavailable",
            "absence of a reported API id does not bypass an explicit decline",
        )
        assert.equal(
            counters.selectPreferred(identity("claude-opus-5", "anthropic", null)).admission,
            "class-proxy",
            "a configured known identity alone does not claim exact qualification",
        )
    })
    it("requires corroboration, not a gateway echo; a route may corroborate the same name", async () => {
        const key = routeKey("gateway", "echo")
        const direct = await registry()
        assert.equal(
            direct.counters.selectPreferred(identity("claude-opus-6", "gateway")).admission,
            "unavailable",
        )
        const attested = await registry({
            routes: new Map([
                [
                    key,
                    {
                        providerId: "gateway",
                        modelId: "echo",
                        apiModelId: "claude-sonnet-6",
                        corroboration: {
                            source: "registered-gateway-attestation",
                            namespace: "claude",
                            scope: "reported-api-model-id",
                        },
                    },
                ],
            ]),
        })
        assert.equal(
            attested.counters.selectPreferred(identity("echo", "gateway", "claude-opus-5")).counter,
            attested.sonnet,
        )
    })
    it("withdrawn or route-only corroboration declines the class", async () => {
        for (const corroboration of [
            null,
            {
                source: "configured-provider-id",
                namespace: "claude",
                scope: "route-identity-only",
            } as const,
        ]) {
            const { counters } = await registry({
                routes: new Map([
                    [
                        routeKey("anthropic", "claude-opus-6"),
                        {
                            providerId: "anthropic",
                            modelId: "claude-opus-6",
                            apiModelId: "claude-opus-6",
                            corroboration,
                        },
                    ],
                ]),
            })
            assert.equal(
                counters.selectPreferred(identity("claude-opus-6")).admission,
                "unavailable",
            )
        }
    })
    it("a corroborated old generation or foreign API identity overrides a modern configured alias", async () => {
        const { counters } = await registry()
        for (const api of ["claude-opus-4", "gpt-6-astra"])
            assert.equal(
                counters.selectPreferred(identity("claude-opus-6", "anthropic", api)).admission,
                "unavailable",
            )
        assert.equal(
            counters.selectPreferred(identity("claude-sonnet-6", "anthropic", null)).admission,
            "class-proxy",
        )
    })
    it("keeps qualified-proxy distinct from class and exact on an explicit route", async () => {
        const { counters } = await registry({
            routes: new Map([
                [
                    routeKey("gateway", "proxy"),
                    {
                        providerId: "gateway",
                        modelId: "proxy",
                        apiModelId: null,
                        corroboration: null,
                        admission: "qualified-proxy",
                        bodyProfileId: "claudeUtokV5Opus",
                        evidenceRef: "qualified-proxy-control",
                    },
                ],
            ]),
        })
        assert.equal(
            counters.selectPreferred(identity("proxy", "gateway", null)).admission,
            "qualified-proxy",
        )
    })
})

const scope = (ordinary: number, reasoning: number, added = 0, framing = 0) => ({
    removed: { ordinary, reasoning, framing },
    added,
})
const guard = (base: number, ordinary: number, reasoning: number, added: number) =>
    guardRemovalApplication(base, 0, { pre: scope(ordinary, reasoning, added), post: scope(0, 0) })
describe("CP065 §7.2 — scoped guard, including the three worked examples", () => {
    it("covered projection content debits its gross footprint, not zero or negative net re-pricing", () => {
        const adjustment = guardRemovalApplication(
            100,
            -10,
            {
                pre: { removed: emptyRemoval(), added: 0 },
                post: { removed: { ordinary: 20, reasoning: 0, framing: 0 }, added: 5 },
            },
            20,
        )
        assert.equal(adjustment.withheldCredit, false)
        assert.equal(adjustment.count, 75)
    })

    it("overlapping covered-growth budgets cannot authorize more removal than the whole count", () => {
        const adjustment = guardRemovalApplication(
            100,
            0,
            {
                pre: { removed: { ordinary: 60, reasoning: 0, framing: 0 }, added: 0 },
                post: { removed: { ordinary: 60, reasoning: 0, framing: 0 }, added: 5 },
            },
            60,
        )
        assert.equal(adjustment.withheldCredit, true)
        assert.equal(adjustment.degraded, true)
        assert.equal(adjustment.count, 105)
    })

    it("removal at the whole occupancy is contradictory even when additions would hide zero", () => {
        const ordinary = guard(100, 100, 0, 20)
        assert.equal(ordinary.withheldCredit, true)
        assert.equal(ordinary.degraded, true)
        assert.equal(ordinary.count, 120)
        const reasoning = guard(100, 0, 100, 0)
        assert.equal(reasoning.withheldCredit, true)
        assert.equal(reasoning.degraded, false)
        assert.equal(reasoning.count, 100)
        assert.equal(guard(100, 99, 0, 0).count, 1)
        assert.equal(guard(100, 99, 0, 0).withheldCredit, false)
    })

    it("a negative HOLD offset is not the pre-removal budget; combined occupancy remains the bound", () => {
        const accounting = { pre: scope(20, 0), post: scope(0, 0) }
        const value = guardRemovalApplication(-900, 1_000, accounting, 1_000, 100)
        assert.equal(value.withheldCredit, false)
        assert.equal(value.count, 80)
        const impossible = guardRemovalApplication(
            -900,
            1_000,
            { pre: scope(100, 0), post: scope(0, 0) },
            1_000,
            100,
        )
        assert.equal(impossible.degraded, true)
        assert.equal(impossible.count, 100)
    })

    it("400 − 100 − 500 + 20 recounts as 320K, never clamped zero", () => {
        const value = guard(400_000, 100_000, 500_000, 20_000)
        assert.equal(value.count, 320_000)
        assert.equal(value.withheldCredit, true)
        assert.equal(value.degraded, false)
    })
    it("500 − 50 − 100 + 20 remains 370K with full reasoning credit", () => {
        const value = guard(500_000, 50_000, 100_000, 20_000)
        assert.equal(value.count, 370_000)
        assert.equal(value.withheldCredit, false)
    })
    it("400 − 5 − 300 + 20 remains 115K: arithmetic cannot detect the 415K private-price case", () => {
        const value = guard(400_000, 5_000, 300_000, 20_000)
        assert.equal(value.count, 115_000)
        assert.equal(value.withheldCredit, false)
        assert.equal(400_000 - 5_000 + 20_000, 415_000)
    })
    it("coherent reasoning-only removal retains full credit; its contradictory confusable withholds it", () => {
        assert.equal(guard(500, 0, 100, 0).count, 400)
        assert.equal(guard(50, 0, 100, 0).count, 50)
        assert.equal(guard(50, 0, 100, 0).degraded, false)
        assert.equal(
            guard(500, 0, 100, 0).withheldCredit,
            false,
            "the next application is not permanently changed",
        )
    })
    it("an impossible ordinary remainder holds base plus ALL additions and growth, degraded", () => {
        const value = guardRemovalApplication(400, 30, {
            pre: scope(500, 100, 20),
            post: scope(5, 10, 7),
        })
        assert.equal(value.count, 457)
        assert.equal(value.degraded, true)
    })
    it("post-reading reasoning removal is tested against growth, not the much larger provider base", () => {
        const value = guardRemovalApplication(400_000, 30, {
            pre: scope(0, 0),
            post: scope(5, 100, 7),
        })
        assert.equal(value.count, 400_032)
        assert.equal(value.withheldCredit, true)
    })
    it("same-application additions cannot legitimize impossible removal, and framing is never reasoning", () => {
        const value = guard(100, 0, 101, 200)
        assert.equal(value.withheldCredit, true)
        assert.equal(value.count, 300)
        assert.equal(
            guardRemovalApplication(10, 0, { pre: scope(0, 100, 2, 11), post: scope(0, 0) })
                .degraded,
            true,
        )
    })
})

/**
 * The impossible-reasoning-removal story. `route` decides where it runs (CP-ctx-084):
 * - "claude": the injected Opus alias identity, which is an Anthropic-family route. There CP-ctx-084 credits
 *   NO removed reasoning, so a 500,000-token visible reasoning removal cannot contradict the count: the policy
 *   alone sets no guard mark (T-1).
 * - "credit": the neutral non-Anthropic test route, where reasoning removal is still credited. The same
 *   impossible credit comes from one replayed encrypted reasoning part (per-message floor(0.8 R) = 500,000),
 *   so CP065's reasoning-contradiction pipeline (qualifier, held figure, pending correction) keeps its
 *   coverage on the routes where it still exists.
 */
async function guardedFixture(ordinaryToo = false, route: "claude" | "credit" = "claude") {
    if (route === "credit" && ordinaryToo) throw new Error("fixture: the ordinary contradiction is the Claude-counter story")
    const modern = await injectedModernRegistry({
        primitive: (text) =>
            (text.includes("BIG-REASONING") ? 500_000 : 0) +
            (ordinaryToo && text.includes("removable first message") ? 500_000 : 0) +
            LEGACY_BODY_COUNTER.count(text),
    })
    const f =
        route === "claude"
            ? productionFixture({
                  identity: INJECTED_OPUS_ALIAS_IDENTITY,
                  ordinaryCounters: modern.registry,
              })
            : productionFixture()
    const r = f.raw.find((m) => m.info.id === "R1")!
    if (route === "claude")
        r.parts.push({
            id: "reason",
            type: "reasoning",
            text: "BIG-REASONING",
            metadata: { anthropic: { signature: "NEVER-TOKENIZE-SIGNATURE" } },
        } as any)
    else
        r.parts.push(
            {
                id: "reason",
                type: "reasoning",
                text: "",
                metadata: { openai: { reasoningEncryptedContent: "NEVER-TOKENIZE-ENCRYPTED" } },
            } as any,
            { id: "finish", type: "step-finish", tokens: { reasoning: 625_000 } } as any,
        )
    ;(f.raw.at(-1)!.info as any).tokens.input = 399_999
    f.accept("execute-author")
    f.state.modelInputLimit = f.state.modelContextLimit = 1_000_000
    f.state.contextAwareness.usableCapacity = 968_000
    setContextCount(f.state, {
        count: 400_000,
        usagePct: 40,
        provenance: "measured",
        basis: { kind: "establish" },
    })
    f.state.accumulationCounter = 17
    f.state.accumulationAnchor = 399_983
    await f.compress([f.outputRef("keepAA")])
    return f
}

describe("CP065 accounting producer → bind → persist → install → fresh reading", () => {
    it("modern class default is also the outgoing overflow counter, without becoming exact qualification", async () => {
        const modern = await injectedModernRegistry()
        const future = identity("claude-opus-6")
        const f = productionFixture({ identity: future, ordinaryCounters: modern.registry })
        assert.equal(modern.registry.selectPreferred(future).admission, "class-proxy")
        await f.own("execute-author")
        f.state.modelLimitsFor = future
        updateContextUsage(f.state, f.config, f.logger, f.raw, new Set(), false)
        assert.equal(
            f.state.overflowBoundEffects!.transaction!.currency.profile!.profileId,
            "claudeUtokV5Opus",
        )
        assert.equal(f.state.overflowBoundEffects!.transaction!.requiresPValuation, false)
    })
    it("selected counters see visible reasoning but never signature or encrypted metadata; cross-model reasoning is ordinary off Anthropic-family routes (CP-ctx-084 C-6)", async () => {
        const seen: string[] = []
        const modern = await injectedModernRegistry({
            primitive: (text) => {
                seen.push(text)
                return LEGACY_BODY_COUNTER.count(text)
            },
        })
        const f = productionFixture({
            identity: INJECTED_OPUS_ALIAS_IDENTITY,
            ordinaryCounters: modern.registry,
        })
        const r = f.raw.find((m) => m.info.id === "R1")!
        r.parts.push(
            {
                id: "visible-reason",
                type: "reasoning",
                text: "VISIBLE-REASONING-CONTROL",
                metadata: {
                    anthropic: { signature: "SIGNATURE-NEGATIVE-CONTROL" },
                    openai: { reasoningEncryptedContent: "ENCRYPTED-NEGATIVE-CONTROL" },
                },
            } as any,
            { id: "finish", type: "step-finish", tokens: { reasoning: 1001 } } as any,
        )
        const estimate = computeLiveRemoved(f.state, f.config, f.raw, ["R1"], [])!
        assert.ok(estimate.removedComponents.reasoning >= 800)
        assert.ok(seen.some((value) => value.includes("VISIBLE-REASONING-CONTROL")))
        assert.ok(
            seen.every(
                (value) =>
                    !value.includes("SIGNATURE-NEGATIVE-CONTROL") &&
                    !value.includes("ENCRYPTED-NEGATIVE-CONTROL"),
            ),
        )
        Object.assign(r.info, { modelID: "other-model" })
        // CP-ctx-084 C-6: on this Anthropic-family route converted reasoning is still REASONING (it earns no
        // removal credit, so classifying it as ordinary would re-credit it). Visible text only: no replayed
        // per-message floor for a converted message.
        const converted = computeLiveRemoved(f.state, f.config, f.raw, ["R1"], [])!
        assert.ok(converted.removedComponents.reasoning > 0)
        assert.ok(converted.removedComponents.reasoning < estimate.removedComponents.reasoning)
        assert.ok(converted.removedComponents.ordinary > 0)
        // CONTROL, the original rule: where the policy does not hold (the request model is a GPT route),
        // cross-model reasoning is ordinary, as before CP-ctx-084.
        for (const m of f.raw.filter((m) => m.info.role === "user"))
            Object.assign(m.info, { model: { providerID: "openai", modelID: "gpt-6.1-sol" } })
        const offPolicy = computeLiveRemoved(f.state, f.config, f.raw, ["R1"], [])!
        assert.equal(offPolicy.removedComponents.reasoning, 0)
        assert.ok(offPolicy.removedComponents.ordinary > 0)
    })
    it("a required counter failure refuses execution and retains the entire queue", async () => {
        let fail = false
        const modern = await injectedModernRegistry({
            primitive: (text) => {
                if (fail) throw new Error("forced-counter-failure")
                return LEGACY_BODY_COUNTER.count(text)
            },
        })
        const f = productionFixture({
            identity: INJECTED_OPUS_ALIAS_IDENTITY,
            ordinaryCounters: modern.registry,
        })
        await f.compress([f.outputRef("keepAA")])
        const ops = [...f.state.stagedOps]
        const before = f.state.contextAwareness.lastTokenCount
        fail = true
        await assert.rejects(() => f.execute(), /counter|count|forced/i)
        assert.deepEqual(f.state.stagedOps, ops)
        assert.equal(f.state.contextAwareness.lastTokenCount, before)
        assert.equal(f.state.contextAwareness.postManagementBaseline, null)
    })
    it("gross prune removals and surviving stub additions remain typed in their own source scope", async () => {
        const f = productionFixture()
        await f.body("prune", "bodyBB")
        const op = f.state.stagedOps[0]
        assert.equal(op.tool, "prune")
        assert.ok("callIDs" in op)
        const mass = op.targetMasses!.bodyBB!
        assert.ok(mass.ordinary > 0)
        assert.ok(mass.added > 0)
        const prepared = prepareStagedQueue(f.state, f.raw, f.logger)
        const effects = valueQueueApplication(prepared)
        const accounting = queueRemovalAccounting(prepared, effects)
        assert.equal(accounting.pre.removed.ordinary, mass.ordinary)
        assert.equal(accounting.pre.added, mass.added)
        assert.equal(accounting.pre.removed.reasoning, 0)
    })
    it("straddling compress partitions source messages instead of charging every removal to post-reading growth", async () => {
        const modern = await injectedModernRegistry({ primitive: (text) => text.length })
        const f = productionFixture({
            identity: INJECTED_OPUS_ALIAS_IDENTITY,
            ordinaryCounters: modern.registry,
        })
        delete (f.raw.at(-1)!.info as any).tokens
        const anchor = f.raw.find((m) => m.info.id === "P")!
        ;(anchor.info as any).tokens = {
            input: 10_000,
            output: 1,
            reasoning: 0,
            cache: { read: 0, write: 0 },
        }
        f.accept("P")
        for (const id of ["R1", "R2"])
            f.raw
                .find((m) => m.info.id === id)!
                .parts.push({
                    id: `${id}-reason`,
                    type: "reasoning",
                    text: "R".repeat(2000),
                } as any)
        await f.compress([f.outputRef("keepAA")])
        const op = f.state.stagedOps[0]
        assert.equal(op.tool, "compress")
        const prepared = prepareStagedQueue(
            f.state,
            f.raw,
            f.logger,
            measureMessageTokensFor(f.state, new Set()),
        )
        const effects = valueQueueApplication(prepared)
        const accounting = queueRemovalAccounting(prepared, effects)
        assert.ok(accounting.pre.removed.reasoning >= 2000)
        assert.ok(accounting.post.removed.reasoning >= 2000)
        assert.equal(
            accounting.pre.removed.reasoning + accounting.post.removed.reasoning,
            op.removedComponents!.reasoning,
        )
    })
    it("Anthropic route (CP-ctx-084): carries typed visible reasoning, credits none of it, and needs no qualifier or guard mark", async () => {
        const f = await guardedFixture()
        const staged = f.state.stagedOps[0]
        assert.equal(staged.tool, "compress")
        // The staged components stay raw (statistics and logs); only the debit omits reasoning.
        assert.ok(staged.removedComponents!.reasoning >= 500_000)
        const removed = staged.removedComponents!
        assert.equal(removed.ordinary + removed.reasoning + removed.framing, staged.liveRemoved)
        const result = String(await f.execute())
        assert.ok(!result.includes(REMOVAL_GUARD_QUALIFIER), "the policy alone is not a contradiction")
        const figure = f.state.contextAwareness.lastTokenCount!
        assert.ok(figure > 390_000 && figure < 400_000, "only ordinary and framing are credited")
        assert.equal(f.state.contextAwareness.postManagementBaseline!.removalGuard, undefined)
        assert.equal(f.state.contextCountBasis!.degradation?.status ?? null, null)
        const saved = await loadSessionState(f.state.sessionId!, f.logger, f.raw)
        assert.ok(saved)
        assert.equal(savedBaseline(saved).baselineCount, figure)
    })
    it("non-Anthropic route: carries typed reasoning; persists the SAME guarded figure and gives the exact qualifier", async () => {
        const f = await guardedFixture(false, "credit")
        const staged = f.state.stagedOps[0]
        assert.equal(staged.tool, "compress")
        assert.ok(staged.removedComponents!.reasoning >= 500_000)
        const removed = staged.removedComponents!
        assert.equal(removed.ordinary + removed.reasoning + removed.framing, staged.liveRemoved)
        const result = String(await f.execute())
        assert.ok(result.endsWith(REMOVAL_GUARD_QUALIFIER))
        assert.ok(f.state.contextAwareness.lastTokenCount! > 390_000)
        assert.deepEqual(f.state.contextAwareness.postManagementBaseline!.removalGuard, {
            structureRevision: GUARDED_STRUCTURE_REVISION,
            degraded: false,
        })
        const saved = await loadSessionState(f.state.sessionId!, f.logger, f.raw)
        assert.ok(saved)
        assert.equal(savedBaseline(saved).baselineCount, f.state.contextAwareness.lastTokenCount)
        assert.equal(Object.hasOwn(savedBaseline(saved), "removalGuard"), false)
    })
    it("holds an impossible ordinary remainder and marks degradation before persist/install", async () => {
        const f = await guardedFixture(true)
        assert.ok(String(await f.execute()).includes(REMOVAL_GUARD_QUALIFIER))
        assert.ok(f.state.contextAwareness.lastTokenCount! > 400_000)
        assert.equal(f.state.contextCountBasis!.degradation!.status, "removal-guard-hold")
        const saved = await loadSessionState(f.state.sessionId!, f.logger, f.raw)
        assert.equal(Object.hasOwn(savedBaseline(saved!), "removalGuard"), false)
        const resumed = createSessionState(f.state.ordinaryCounters)
        await restoreFromPersistence(resumed, f.state.sessionId!, f.logger, f.raw)
        assert.equal(resumed.ordinaryCounterEpoch, f.state.ordinaryCounterEpoch)
        assert.equal(
            resumed.contextAwareness.lastTokenCount,
            f.state.contextAwareness.lastTokenCount,
        )
        assert.equal(resumed.contextAwareness.postManagementBaseline!.removalGuard, undefined)
        assert.equal(resumed.contextCountBasis!.degradation, null)
    })
    // Anthropic route (CP-ctx-084): no guard is pending, so the next genuine reading is ordinary. A higher one
    // accumulates as any coherent application's does; a lower one does not.
    for (const count of [420_000, 300_000])
        it(`Anthropic route (CP-ctx-084): a genuine ${count} reading replaces an unguarded figure as an ordinary reading`, async () => {
            const f = await guardedFixture()
            await f.execute()
            const previousCounter = f.state.accumulationCounter
            const figure = f.state.contextAwareness.lastTokenCount!
            assert.equal(f.state.contextAwareness.postManagementBaseline!.removalGuard, undefined)
            const fresh = message("zz-fresh", 11, [
                { id: "fresh-text", type: "text", text: "after application" },
            ])
            Object.assign(fresh.info, {
                providerID: INJECTED_OPUS_ALIAS_IDENTITY.providerId,
                modelID: INJECTED_OPUS_ALIAS_IDENTITY.modelId,
                sessionID: f.state.sessionId,
                tokens: { input: count - 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
            })
            f.raw.push(fresh)
            await f.own("zz-fresh")
            updateContextUsage(f.state, f.config, f.logger, f.raw, new Set(), false)
            assert.equal(f.state.contextAwareness.lastTokenCount, count)
            assert.equal(f.state.contextAwareness.postManagementBaseline, null)
            assert.equal(f.state.accumulationCounter, previousCounter + Math.max(0, count - figure))
            assert.equal(f.state.contextCountBasis!.degradation, null)
        })
    for (const count of [420_000, 300_000])
        it(`non-Anthropic route: genuine ${count} reading replaces the guard without false accumulation`, async () => {
            const f = await guardedFixture(false, "credit")
            await f.execute()
            const previousCounter = f.state.accumulationCounter
            const author = f.raw.find((m) => m.info.id === "execute-author")!.info as any
            const fresh = message("zz-fresh", 11, [
                { id: "fresh-text", type: "text", text: "after application" },
            ])
            Object.assign(fresh.info, {
                providerID: author.providerID,
                modelID: author.modelID,
                sessionID: f.state.sessionId,
                tokens: { input: count - 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
            })
            f.raw.push(fresh)
            await f.own("zz-fresh")
            updateContextUsage(f.state, f.config, f.logger, f.raw, new Set(), false)
            assert.equal(f.state.contextAwareness.lastTokenCount, count)
            assert.equal(f.state.contextAwareness.postManagementBaseline, null)
            assert.equal(f.state.accumulationCounter, previousCounter)
            assert.equal(f.state.contextCountBasis!.degradation, null)
        })
    it("a coherent real execution has no qualifier and keeps B1 per-message floor(0.8 R)", async () => {
        const f = productionFixture()
        f.raw
            .find((m) => m.info.id === "R1")!
            .parts.push(
                {
                    id: "enc",
                    type: "reasoning",
                    text: "",
                    metadata: { openai: { reasoningEncryptedContent: "SECRET-ENCRYPTED" } },
                } as any,
                { id: "finish", type: "step-finish", tokens: { reasoning: 1001 } } as any,
            )
        await f.compress([f.outputRef("keepAA")])
        const op = f.state.stagedOps[0]
        assert.equal(op.tool, "compress")
        assert.equal(op.removedComponents!.reasoning, 800)
        assert.ok(!String(await f.execute()).includes(REMOVAL_GUARD_QUALIFIER))
    })
    // v1's overflow tier zero (`applyQueueOnOverflowPreflight`) was removed from the 3.x line, and
    // with it its three cases here: projection-currency guard + disclosure, the full/anchored
    // transaction-base write-back, and the residual guard's "removal" degradation term. The guard
    // and its one-event directive disclosure are ported to the v2 floor's actual tier zero
    // (host-v2-floor "removal guard: an impossible tier-zero removal ..." and its coherent CONTROL);
    // full-view versus anchored debit is host-v2-accounting-kernel "T-ACC missing-anchor fallback
    // retains v1's full-view recount WITHOUT pre-anchor debit"; per-currency separation is its
    // "T-FLOOR E!=P emits complete per-counter observations ...". The shared append rule the
    // residual case leaned on stays here, directly on its live primitive.
    it("a later degradation term is appended without erasing earlier terms or dropped candidates", () => {
        const tx = {
            degradation: {
                status: "byte-length",
                profileId: null,
                terms: ["post-reading-growth"],
                droppedCandidates: ["unpriced-target"],
            },
        } as any
        recordDegradation(tx, "displaced-replacement")
        recordDegradation(tx, "post-reading-growth")
        assert.equal(tx.degradation.status, "byte-length")
        assert.deepEqual(tx.degradation.terms, ["post-reading-growth", "displaced-replacement"])
        assert.deepEqual(tx.degradation.droppedCandidates, ["unpriced-target"])
    })
    it("new guard identity includes B1; old amounts remain on their old revision", async () => {
        const { opus } = await registry()
        const modern = buildOrdinaryCounterEpoch(identity("claude-opus-6"), opus)!
        const old = buildOrdinaryCounterEpoch(
            identity("claude-opus-6"),
            opus,
            LEGACY_STRUCTURE_REVISION,
        )!
        assert.equal(
            parseOrdinaryCounterEpoch(modern)!.structureRevision,
            GUARDED_STRUCTURE_REVISION,
        )
        assert.notEqual(modern, old)
        assert.equal(
            classifyOrdinaryEpochRelation(old, modern, identity("claude-opus-6"), true),
            "transition",
        )
        assert.ok(epochBodyDescriptor(old))
        assert.equal(epochBodyDescriptor(modern)!.profileId, opus.profileId)
        assert.equal(
            buildOrdinaryCounterEpoch(
                identity("claude-opus-6"),
                opus,
                "structure-v2-opaque-reasoning-removal",
            ),
            null,
        )
        assert.equal(
            parseOrdinaryCounterEpoch(buildOrdinaryCounterEpoch(identity("claude-2"))!)!
                .structureRevision,
            GUARDED_STRUCTURE_REVISION,
        )
        assert.equal(guard(10, 0, 20, 0).structureRevision, GUARDED_STRUCTURE_REVISION)
    })
})

type Fixture = ReturnType<typeof productionFixture>
function currentOmissions(f: Fixture) {
    return deriveCurrentCompressionSnapshot(f.state, f.raw).view.omittedMessageIds
}
function preparedGuard(f: Fixture) {
    const prepared = prepareStagedQueue(
        f.state,
        f.raw,
        f.logger,
        measureMessageTokensFor(f.state, currentOmissions(f)),
    )
    return guardQueueApplication(f.state, prepared, valueQueueApplication(prepared), f.raw)
        .removalGuard!
}
async function postGrowthFixture(primitive = (text: string) => text.length) {
    const modern = await injectedModernRegistry({ primitive })
    const f = productionFixture({
        identity: INJECTED_OPUS_ALIAS_IDENTITY,
        ordinaryCounters: modern.registry,
    })
    delete (f.raw.at(-1)!.info as any).tokens
    const anchor = f.raw.find((m) => m.info.id === "P")!
    ;(anchor.info as any).tokens = {
        input: 9999,
        output: 1,
        reasoning: 0,
        cache: { read: 0, write: 0 },
    }
    f.accept("P")
    f.raw.find((m) => m.info.id === "R2")!.parts = [
        toolPart("big-post", "read", "G".repeat(50_000), "") as any,
    ]
    const tail = message(
        "zz-tail",
        10,
        [{ id: "tail-text", type: "text", text: "TAIL".repeat(2500) }],
        "user",
    )
    Object.assign(tail.info, {
        model: {
            providerID: INJECTED_OPUS_ALIAS_IDENTITY.providerId,
            modelID: INJECTED_OPUS_ALIAS_IDENTITY.modelId,
        },
        sessionID: f.state.sessionId,
    })
    f.raw.push(tail)
    f.state.modelContextLimit = f.state.modelInputLimit = 1_000_000
    f.state.contextAwareness.usableCapacity = 968_000
    setContextCount(f.state, {
        count: 10_000,
        usagePct: 1,
        provenance: "measured",
        basis: { kind: "establish" },
    })
    await f.body("prune", "big-post")
    return f
}
async function executeAgain(f: Fixture) {
    const id = "zz-second-executor"
    const owner = message(id, 20, [toolPart("second-execute", "execute-management", "")])
    Object.assign(owner.info, {
        providerID: f.state.ordinaryReadingIdentity!.providerId,
        modelID: f.state.ordinaryReadingIdentity!.modelId,
        sessionID: f.state.sessionId,
    })
    f.raw.push(owner)
    await f.own(id)
    return createExecuteTool(f.context).execute({}, f.callContext(id, "second-execute"))
}
async function releaseAt(f: Fixture, count: number) {
    const fresh = message("zz-fresh-after-second", 30, [
        { id: "fresh-text", type: "text", text: "fresh" },
    ])
    Object.assign(fresh.info, {
        providerID: f.state.ordinaryReadingIdentity!.providerId,
        modelID: f.state.ordinaryReadingIdentity!.modelId,
        sessionID: f.state.sessionId,
        tokens: { input: count - 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    })
    f.raw.push(fresh)
    await f.own(fresh.info.id)
    updateContextUsage(f.state, f.config, f.logger, f.raw, currentOmissions(f), false)
}

describe("CP065 audit repairs — qualified basis, tail and continued correction", () => {
    it("a zero-effective-op result needs no removal basis and establishes no guard", () => {
        const f = productionFixture()
        const prepared = prepareStagedQueue(f.state, f.raw, f.logger)
        const effects = valueQueueApplication(prepared)
        assert.equal(prepared.effectiveOps.length, 0)
        f.state.acceptedReadingBinding = null
        assert.equal(guardQueueApplication(f.state, prepared, effects, f.raw, null), effects)
        assert.equal(effects.removalGuard, undefined)
    })
    it("10K base plus ~60K growth minus ~50K coherent post removal publishes ~20K, not a negative old scalar", async () => {
        const f = await postGrowthFixture()
        const expected = preparedGuard(f)
        assert.equal(expected.withheldCredit, false)
        assert.ok(expected.count > 19_000 && expected.count < 22_000, JSON.stringify(expected))
        assert.equal(expected.preCount, 10_000)
        assert.ok(!String(await f.execute()).includes(REMOVAL_GUARD_QUALIFIER))
        assert.equal(f.state.contextAwareness.lastTokenCount, expected.count)
        const baseline = f.state.contextAwareness.postManagementBaseline!
        const tail = estimatePostAnchorGrowth(
            f.state,
            f.raw,
            baseline,
            currentOmissions(f),
            activeOrdinaryCounter(f.state),
        )
        assert.ok(tail >= 10_000)
        assert.equal(baseline.baselineCount, expected.count - tail)
        const saved = await loadSessionState(f.state.sessionId!, f.logger, f.raw)
        assert.equal(savedBaseline(saved!).baselineCount, baseline.baselineCount)
        updateContextUsage(f.state, f.config, f.logger, f.raw, currentOmissions(f), false)
        assert.equal(
            f.state.contextAwareness.lastTokenCount,
            expected.count,
            "HOLD adds that tail back exactly once",
        )
    })
    it("the accepted D is the base even if the last displayed count is a much larger derived figure", async () => {
        // fu1 F5 PORT: the large displayed figure was a hand-built overflow-projection (O) basis,
        // v1's floor writeback. 3.x writes no O value and `setContextCount` no longer admits a full
        // basis, so the same 900,000 derived count is written as an ordinary derived establish. The
        // subject is unchanged: the guard and execute take the accepted D, not the displayed count.
        const f = await postGrowthFixture()
        const expected = preparedGuard(f)
        setContextCount(f.state, {
            count: 900_000,
            usagePct: 90,
            provenance: "derived",
            basis: { kind: "establish" },
        })
        const value = preparedGuard(f)
        assert.deepEqual(value, expected)
        await f.execute()
        assert.equal(f.state.contextAwareness.lastTokenCount, expected.count)
        assert.equal(f.state.contextCountBasis!.origin, "ordinary-epoch")
    })
    it("a required post-install tail counter failure occurs before persistence/install and retains the queue", async () => {
        let tails = 0
        const f = await postGrowthFixture((text) => {
            if (text.includes("TAIL") && ++tails === 2) throw new Error("prepared-tail-failure")
            return text.length
        })
        const ops = [...f.state.stagedOps]
        await assert.rejects(() => f.execute(), /count|counter/i)
        assert.equal(tails, 2, "the guard walk succeeded and the prepared HOLD tail failed")
        assert.deepEqual(f.state.stagedOps, ops)
        assert.equal(f.state.contextAwareness.lastTokenCount, 10_000)
        assert.equal(f.state.contextAwareness.postManagementBaseline, null)
        // 3.x staging saves nothing (S-31) and execute failed before its commit, so the fixture's
        // commit double persisted nothing at all. v1 read its staging-time sidecar here and
        // asserted it held no baseline, no installed application and no manage tokens.
        const saved = await loadSessionState(f.state.sessionId!, f.logger, f.raw)
        assert.equal(saved ?? null, null, "no application was committed")
    })
    it("a rolled HOLD uses its baseline amount and advanced creation boundary, not the old reading or already-added growth", async () => {
        const f = await postGrowthFixture()
        const heldAnchor = f.raw.find((m) => m.info.id === "R1")!
        armPostManagementBaseline(f.state, [heldAnchor], 80_000, 8)
        f.state.contextAwareness.postManagementBaseline!.anchorCreatedAt = 5
        f.state.contextAwareness.lastTokenCount = 150_000
        const value = preparedGuard(f)
        assert.equal(value.withheldCredit, false)
        assert.ok(value.preDelta > 49_000, "R2's earlier creation is inside the rolled HOLD base")
        assert.ok(value.preCount > 30_000 && value.preCount < 31_000)
        assert.ok(
            value.postCount >= 10_000 && value.postCount < 11_000,
            "only the tail since the rolled boundary is growth",
        )
    })
    // Its overflow twin ("overflow also publishes the prepared E count and tail ...") retired with
    // v1's tier zero; the v2 floor's publication of the applied E figure and its saved anchors is
    // host-v2-floor "real v1 T0 + withholding ..." (figure = 10000 - delta.pre) and "C9 real
    // stage/commit/install then floor install saves token anchors across growth and restart".
    for (const degraded of [false, true]) {
        // Nondegraded: CP065's reasoning contradiction, on the non-Anthropic route where it still exists
        // (CP-ctx-084 credits no reasoning on Anthropic routes). Degraded: the ordinary contradiction, which
        // CP-ctx-084 keeps marking on the Claude route (T-1).
        it(`guarded A then coherent B retains the pending ${degraded ? "degraded" : "nondegraded"} correction, without B's qualifier`, async () => {
            const f = await guardedFixture(degraded, degraded ? "claude" : "credit")
            await f.execute()
            await f.body("prune", "keepAA")
            assert.equal(preparedGuard(f).withheldCredit, false)
            assert.ok(!String(await executeAgain(f)).includes(REMOVAL_GUARD_QUALIFIER))
            assert.deepEqual(f.state.contextAwareness.postManagementBaseline!.removalGuard, {
                structureRevision: GUARDED_STRUCTURE_REVISION,
                degraded,
            })
            assert.equal(
                f.state.contextCountBasis!.degradation?.status ?? null,
                degraded ? "removal-guard-hold" : null,
            )
            const before = f.state.accumulationCounter
            await releaseAt(f, 450_000)
            assert.equal(
                f.state.accumulationCounter,
                before,
                "the genuine correction is not accumulated work",
            )
            assert.equal(f.state.contextAwareness.postManagementBaseline, null)
            assert.equal(f.state.contextCountBasis!.degradation, null)
        })
    }
    it("coherent A and B with no pending guard still accumulate a higher genuine reading", async () => {
        const f = productionFixture()
        await f.compress([f.outputRef("keepAA")])
        await f.execute()
        await f.body("prune", "keepAA")
        assert.ok(!String(await executeAgain(f)).includes(REMOVAL_GUARD_QUALIFIER))
        assert.equal(f.state.contextAwareness.postManagementBaseline!.removalGuard, undefined)
        const before = f.state.accumulationCounter
        const count = f.state.contextAwareness.lastTokenCount!
        await releaseAt(f, 11_000)
        assert.equal(f.state.accumulationCounter, before + 11_000 - count)
    })
    it("the guarded writer keeps the old closed v7 baseline shape; a persisted marker still refuses", async () => {
        const f = await guardedFixture(true)
        await f.execute()
        const envelope = snapshotPersistedSessionState(f.state) as any
        const bytes = serializeCandidateV7(envelope, f.raw)
        assert.ok(decodeCandidateV7(bytes, f.raw))
        assert.deepEqual(
            Object.keys(envelope.session.contextAwareness.postManagementBaseline).sort(),
            [
                "active",
                "baselineCount",
                "baselineUsagePct",
                "anchorMessageId",
                "anchorCreatedAt",
                "overflowReasoningCarry",
            ].sort(),
        )
        for (const revision of [
            undefined,
            "structure-v1",
            "structure-v2-opaque-reasoning-removal",
            GUARDED_STRUCTURE_REVISION,
            3,
        ]) {
            const changed = structuredClone(envelope)
            changed.session.contextAwareness.postManagementBaseline.removalGuard = {
                degraded: true,
                ...(revision === undefined ? {} : { structureRevision: revision }),
            }
            assert.throws(
                () => decodeCandidateV7(Buffer.from(JSON.stringify(changed)), f.raw),
                /Unknown or mixed authority field/,
            )
        }
    })
    for (const side of ["pre", "post"] as const) {
        it(`anchor ${side}-step tool removal uses the same delimiter as its priced growth`, async () => {
            const modern = await injectedModernRegistry({ primitive: (text) => text.length })
            const f = productionFixture({
                identity: INJECTED_OPUS_ALIAS_IDENTITY,
                ordinaryCounters: modern.registry,
            })
            delete (f.raw.at(-1)!.info as any).tokens
            const anchor = f.raw.find((m) => m.info.id === "P")!
            anchor.parts = [
                { id: "early-start", type: "step-start" },
                toolPart("keepAA", "read", "G".repeat(50_000), ""),
                { id: "early-finish", type: "step-finish", tokens: { reasoning: 0 } },
                { id: "late-start", type: "step-start" },
                toolPart("bodyBB", "read", "G".repeat(50_000), ""),
                { id: "late-finish", type: "step-finish", tokens: { reasoning: 0 } },
            ] as any
            ;(anchor.info as any).tokens = {
                input: 99_999,
                output: 1,
                reasoning: 0,
                cache: { read: 0, write: 0 },
            }
            f.accept("P")
            await f.body("prune", side === "pre" ? "keepAA" : "bodyBB")
            const prepared = prepareStagedQueue(f.state, f.raw, f.logger)
            const effects = guardQueueApplication(
                f.state,
                prepared,
                valueQueueApplication(prepared),
                f.raw,
            )
            assert.equal(effects.removalAccounting![side].removed.ordinary, 50_000)
            assert.equal(
                effects.removalAccounting![side === "pre" ? "post" : "pre"].removed.ordinary,
                0,
            )
            assert.ok(
                effects.removalGuard!.postCount + effects.removalGuard!.postDelta >= 50_000,
                "only the late tool is growth; the early tool is already in D",
            )
            assert.equal(effects.removalGuard!.withheldCredit, false)
            await f.execute()
            assert.equal(f.state.contextAwareness.lastTokenCount, effects.removalGuard!.count)
        })
    }
    it("growth prices an extant withholding notice and retained input, not its 50K raw result", async () => {
        const f = await postGrowthFixture()
        const baseline = {
            active: true,
            baselineCount: 0,
            baselineUsagePct: 0,
            anchorMessageId: "P",
            anchorCreatedAt: 3,
            overflowReasoningCarry: 0,
        }
        const entry = {
            tool: "read",
            firstWithheldStep: 1,
            estimatedTokens: 50_000,
            tier: "rerun-safe",
            withheldAt: 1,
        } as any
        const before = estimatePostAnchorGrowth(f.state, f.raw, baseline, currentOmissions(f))
        f.state.overflowWithheldCallIds.add("big-post")
        f.state.overflowWithheldOutputs.set("big-post", entry)
        const after = estimatePostAnchorGrowth(f.state, f.raw, baseline, currentOmissions(f))
        assert.equal(
            before - after,
            50_000 - buildOverflowReplacementNotice("big-post", entry).length,
        )
        assert.ok(after < 12_000)
    })
    it("restart keeps the held amount but loses the process-local mark; a higher reading can advance the checkpoint once", async () => {
        const f = await guardedFixture(true)
        await f.execute()
        const restored = createSessionState(f.state.ordinaryCounters)
        restored.sessionId = f.state.sessionId
        assert.ok(
            await restoreFromPersistence(restored, f.state.sessionId!, f.logger, f.raw),
            JSON.stringify(f.events),
        )
        restored.modelLimitsFor = { ...INJECTED_OPUS_ALIAS_IDENTITY }
        restored.modelContextLimit = restored.modelInputLimit = 1_000_000
        restored.contextAwareness.usableCapacity = 968_000
        const oldCount = f.state.contextAwareness.lastTokenCount!
        assert.equal(restored.contextAwareness.lastTokenCount, oldCount)
        assert.equal(restored.contextAwareness.postManagementBaseline!.removalGuard, undefined)
        assert.equal(restored.contextCountBasis!.degradation, null)
        const next = message("zz-resumed-reading", 30, [
            { id: "resumed-text", type: "text", text: "fresh" },
        ])
        Object.assign(next.info, {
            providerID: "anthropic",
            modelID: "opus-alias",
            sessionID: f.state.sessionId,
            tokens: {
                input: oldCount + 50_000 - 1,
                output: 1,
                reasoning: 0,
                cache: { read: 0, write: 0 },
            },
        })
        f.raw.push(next)
        restored.ordinaryRequestObservations.set(next.info.id, INJECTED_OPUS_ALIAS_IDENTITY)
        assert.equal(restored.accumulationNeedsDerive, true)
        updateContextUsage(
            restored,
            f.config,
            f.logger,
            f.raw,
            currentOmissions({ ...f, state: restored }),
            false,
        )
        assert.equal(restored.contextAwareness.lastTokenCount, oldCount + 50_000)
        assert.equal(
            restored.accumulationCounter,
            f.state.accumulationCounter + 50_000,
            "the permitted restart cost is one unsuppressed correction delta",
        )
        assert.equal(restored.contextAwareness.postManagementBaseline, null)
        assert.equal(restored.contextCountBasis!.degradation, null)
        const counter = restored.accumulationCounter
        updateContextUsage(
            restored,
            f.config,
            f.logger,
            f.raw,
            currentOmissions({ ...f, state: restored }),
            false,
        )
        assert.equal(
            restored.accumulationCounter,
            counter,
            "the same reading cannot add the correction twice",
        )
    })
    it("an unheld old-v1 resume starts one v3 stats key and resets accumulation once, never relabels old amounts", async () => {
        const modern = await injectedModernRegistry()
        const f = productionFixture({
            identity: INJECTED_OPUS_ALIAS_IDENTITY,
            ordinaryCounters: modern.registry,
        })
        const identity = f.state.ordinaryReadingIdentity!
        const old = buildOrdinaryCounterEpoch(
            identity,
            f.state.ordinaryCounters.resolvePreferred(identity),
            "structure-v1",
        )!
        f.state.ordinaryCounterEpoch = f.state.stats.counterEpoch = old
        f.state.stats.totalManageTokens = 37
        f.state.stats.epochTotals ??= {}
        f.state.stats.epochTotals[old] = { manageTokenCounter: 0, totalManageTokens: 37 }
        f.state.accumulationCounter = 1234
        f.state.accumulationAnchor = 8766
        await saveSessionState(f.state, f.logger, f.raw)
        const restored = createSessionState(f.state.ordinaryCounters)
        restored.sessionId = f.state.sessionId
        assert.ok(
            await restoreFromPersistence(restored, f.state.sessionId!, f.logger, f.raw),
            JSON.stringify(f.events),
        )
        restored.modelLimitsFor = { ...identity }
        restored.modelContextLimit = restored.modelInputLimit = 20_000
        updateContextUsage(restored, f.config, f.logger, f.raw, new Set(), false)
        const revision = restored.ordinaryCounterEpoch!
        assert.equal(
            parseOrdinaryCounterEpoch(revision)!.structureRevision,
            GUARDED_STRUCTURE_REVISION,
        )
        assert.notEqual(revision, old)
        assert.equal(restored.stats.epochTotals![old].totalManageTokens, 37)
        assert.equal(restored.stats.counterEpoch, old)
        assert.equal(
            restored.stats.totalManageTokens,
            37,
            "historical totals keep their identity until the first positive credit",
        )
        assert.equal(
            restored.stats.epochTotals![revision]?.totalManageTokens ?? 0,
            0,
            "totals for the new stats identity are lazy until its first credit",
        )
        assert.equal(restored.accumulationCounter, 0)
        restored.accumulationCounter = 41
        updateContextUsage(restored, f.config, f.logger, f.raw, new Set(), false)
        assert.equal(restored.accumulationCounter, 41, "no second reset on the same v3 reading")
        // Do not use f.own here: its steady-state fixture primitive stamps stats.counterEpoch.
        // Drive the real owning-request hook and tools without manufacturing the transition.
        restored.contextAwareness.managementPhaseActive = true
        restored.currentStep = stepChronology(restored, f.raw, new Set()).total
        syncToolCache(restored, f.config, f.logger, f.raw, new Set())
        const ref = f.outputRef("keepAA")
        restored.manageableIdMap.set(ref, "keepAA")
        const context = { ...f.context, getState: () => restored }
        await observeTestReadingRequest(restored, "body-author", identity)
        await createPruneTool(context).execute(
            { ids: [ref] },
            f.callContext("body-author", "prune-call"),
        )
        assert.equal(restored.stagedOps.length, 1)
        const credit = restored.stagedOps[0]!.plannedDelta
        assert.ok(credit !== null && credit > 0)
        await observeTestReadingRequest(restored, "execute-author", identity)
        await createExecuteTool(context).execute(
            {},
            f.callContext("execute-author", "execute-call"),
        )
        assert.equal(restored.stats.counterEpoch, revision)
        assert.equal(
            restored.stats.totalManageTokens,
            credit,
            "the first new credit begins at zero, not the old 37",
        )
        assert.equal(restored.stats.epochTotals![old].totalManageTokens, 37)
    })
    for (const priorR of [0, 1000]) {
        it(`characterizes §7.2's disclosed coherent whole-anchor B1 mispricing with ${priorR} earlier-step R`, async () => {
            const id = { providerId: "openai", modelId: "gpt-5.6", apiModelId: "gpt-5.6" }
            const f = productionFixture({ identity: id })
            delete (f.raw.at(-1)!.info as any).tokens
            const anchor = f.raw.find((m) => m.info.id === "P")!
            const encrypted = (name: string) => ({
                id: name,
                type: "reasoning",
                text: "",
                metadata: { openai: { reasoningEncryptedContent: "public-synthetic-encrypted" } },
            })
            anchor.parts = [
                ...(priorR
                    ? [
                          { id: "prior-start", type: "step-start" },
                          encrypted("prior-R"),
                          toolPart("keepAA", "read", "earlier tool", ""),
                          {
                              id: "prior-finish",
                              type: "step-finish",
                              tokens: { reasoning: priorR },
                          },
                      ]
                    : []),
                { id: "final-start", type: "step-start" },
                encrypted("final-R"),
                { id: "final-finish", type: "step-finish", tokens: { reasoning: 1001 } },
            ] as any
            ;(anchor.info as any).tokens = {
                input: 99_999,
                output: 1,
                reasoning: 1001,
                cache: { read: 0, write: 0 },
            }
            f.accept("P")
            await f.compress([], "P", "P")
            const op = f.state.stagedOps.find((op) => op.tool === "compress")!
            assert.equal(op.removedComponents!.reasoning, Math.floor(0.8 * (priorR + 1001)))
            const value = preparedGuard(f)
            assert.equal(value.withheldCredit, false)
            assert.equal(
                value.preCount + value.preDelta,
                100_000,
                "D excludes the anchor's final reported R",
            )
            await f.execute()
            assert.equal(
                f.state.contextAwareness.lastTokenCount,
                value.count,
                "current whole-message convention still credits final-step R when the larger base makes it coherent",
            )
        })
    }
    // "P=E does not borrow a rolled HOLD's later pre/post partition" retired with v1's tier zero
    // (its subject was that orchestrator's transaction-base write-back). The rolled-HOLD prepared
    // partition stays covered above ("a rolled HOLD uses its baseline amount ..."); the v2 HOLD
    // count is host-v2-accounting-kernel "T-ACC P=E HOLD uses the real full-context v1 count ...".
    it("a managed callback tail keeps its negative reconstruction offset while a later legitimate prune earns credit", async () => {
        const modern = await injectedModernRegistry()
        const f = productionFixture({
            identity: INJECTED_OPUS_ALIAS_IDENTITY,
            ordinaryCounters: modern.registry,
        })
        ;(f.raw.at(-1)!.info as any).tokens.input = 1_000
        f.accept("execute-author")
        const child = "ses_child00000000000000000000000000"
        const start = toolPart(
            "startCC",
            "task",
            `<task id="${child}" state="running">\n<summary>Async task started</summary>\n` +
                `<task_status>\nThe task is running asynchronously. Follow the Async Task Protocol.\n</task_status>\n</task>`,
        )
        start.state.metadata = {
            background: true,
            sessionId: child,
            jobId: child,
            parentSessionId: f.state.sessionId,
        }
        f.raw.find((m) => m.info.id === "R1")!.parts.push(start as any)
        const tail = message(
            "callback-tail",
            10,
            [
                {
                    id: "prt_callback_tail",
                    type: "text",
                    synthetic: true,
                    text:
                        callbackEnvelopePrefix(child, "completed") +
                        "RAW REGION BODY ".repeat(2_000) +
                        callbackEnvelopeSuffix("completed"),
                },
            ],
            "user",
        )
        Object.assign(tail.info, {
            sessionID: f.state.sessionId,
            providerID: "anthropic",
            modelID: "opus-alias",
            model: { providerID: "anthropic", modelID: "opus-alias" },
        })
        f.raw.push(tail)
        assert.equal(classifyAsyncCallbacks(f.raw).get("callback-tail")?.kind, "classified")
        f.ready()
        f.state.messageRefs.byRef.set("msg9000", "callback-tail")
        f.state.messageRefs.byRawId.set("callback-tail", "msg9000")
        await f.own("body-author")
        await createDistillTool(f.context).execute(
            { targets: [{ id: "msg9000-task_result", distillation: "SMALL REGION" }] },
            f.callContext("body-author", "distill-call"),
        )
        assert.equal(f.state.stagedOps.length, 1)
        const value = preparedGuard(f)
        assert.equal(value.withheldCredit, false)
        await f.execute()
        const baseline = f.state.contextAwareness.postManagementBaseline!
        assert.ok(
            baseline.baselineCount < 0,
            "the same raw-tail HOLD walk overprices the now-managed region",
        )
        assert.equal(f.state.contextAwareness.lastTokenCount, value.count)
        const growth = estimatePostAnchorGrowth(
            f.state,
            f.raw,
            baseline,
            currentOmissions(f),
            activeOrdinaryCounter(f.state),
        )
        assert.equal(
            baseline.baselineCount + growth,
            value.count,
            "the offset still reconstructs occupancy",
        )
        const disk = await loadSessionState(f.state.sessionId!, f.logger, f.raw)
        assert.ok(disk)
        assert.equal(
            savedBaseline(disk).baselineCount,
            baseline.baselineCount,
            "never silently clamped at publication",
        )
        await f.body("prune", "keepAA")
        const later = preparedGuard(f)
        assert.equal(later.degraded, false)
        assert.equal(later.withheldCredit, false)
        assert.ok(later.preDelta > 0, "the legitimate pre-anchor prune earns its credit")
        assert.equal(later.count, value.count - later.preDelta - later.postDelta)
        assert.equal(String(await f.execute()).includes(REMOVAL_GUARD_QUALIFIER), false)
        assert.equal(f.state.contextAwareness.lastTokenCount, later.count)
    })
})
