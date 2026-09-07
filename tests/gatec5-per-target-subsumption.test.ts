import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { productionFixture, observe, message, cold } from "./cp054-production-fixture.js"
import { createOrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter.js"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import { CLAUDE_MODEL_REGISTRATIONS } from "../lib/accounting/model-registrations.js"
import { SELECTED_CTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/selected-ctok-v5-opus.js"
import { setContextCount } from "../lib/state/context-count.js"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting.js"
import { sumRemovedMessages } from "../lib/tools/compress.js"
import { createPruneTool } from "../lib/tools/prune.js"
import { projectOverflow } from "../lib/messages/overflow-protection.js"
import { applyQueueOnOverflowPreflight } from "../lib/hooks.js"

/**
 * Gate C re-audit 4 — SYNCHRONOUS subsumption, per target, through ONE derivation.
 *
 * Cycle 4 unified the rule for regions but left the synchronous half in two unfinished states.
 *
 * C4-B1 — the correction reached the compiled bound effects and a late degraded wrapper, but not
 * the CANDIDATE aggregates. Those are not a private estimate: `applyQueueOnOverflowPreflight`
 * consumes the returned V2 arm directly, `installQueueApplication` credits from them when unbound,
 * and the detached persistence projection records the result. So a covered prune was counted twice
 * by overflow (99,371 against a correct 99,483) and persisted twice as lifetime credit (629 against
 * 517), surviving a cold restore.
 *
 * C4-B2 — `intentDispositions` read `targetsOf(op)[0]`, so a multi-target prune took its FIRST
 * target's fate. Outside-first counted the covered target too (−112 on both routes); inside-first
 * on the exact route took `continue` before drafting anything and silently dropped the surviving
 * outside target's prune — a representation defect, reported as applied.
 *
 * THE REPAIR is one authoritative per-target producer, `countedContributions`, read by the bound
 * compiler and by `computeQueueApplication`, and therefore by overflow and persistence downstream.
 * The late degraded subtraction in `withBoundEffects` is REMOVED rather than supplemented —
 * re-audit 4's finding is precisely what separate arithmetic homes leave behind.
 */

const IDENTITY = { providerId: "anthropic", modelId: "opus-alias", apiModelId: "claude-opus-5" }
const BASE = 100_000
const RANGE = ["R1", "P", "R2"]

async function fixture() {
    const selected = createOrdinaryBodyCounter(
        SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
        (t) => LEGACY_BODY_COUNTER.count(t) + 1,
    )
    const registry = await createOrdinaryCounterRegistry({
        legacyCounter: LEGACY_BODY_COUNTER,
        logger: { info() {}, debug() {}, warn() {}, error() {} } as any,
        registrations: CLAUDE_MODEL_REGISTRATIONS,
        selectedCounterLoader: async () => selected,
    })
    const f = productionFixture({ identity: IDENTITY, ordinaryCounters: registry })
    setContextCount(f.state, {
        count: BASE,
        usagePct: 10,
        provenance: "measured",
        counterpart: { kind: "common", source: "provider", baseline: { kind: "clear" } },
    })
    return f
}

/** A prunable output OUTSIDE the compress range, so it genuinely survives and must still apply. */
function addOutside(f: any) {
    const tail: any = message("tailmsg", 20, [
        {
            id: "p-tailZZ",
            type: "tool",
            callID: "tailZZ",
            tool: "read",
            state: {
                status: "completed",
                input: {},
                output: "RAW tailZZ ".repeat(200),
                title: "read",
                metadata: {},
                time: { start: 1, end: 2 },
            },
        },
    ])
    Object.assign(tail.info, {
        sessionID: f.state.sessionId,
        providerID: IDENTITY.providerId,
        modelID: IDENTITY.modelId,
        model: { providerID: IDENTITY.providerId, modelID: IDENTITY.modelId },
    })
    f.raw.push(tail)
    f.ready()
}

const preBatch = (f: any) => {
    const view = observe(f, f.raw).model
    const removed = new Set(RANGE)
    return {
        m: sumRemovedMessages(f.state, removed, view, new Set(), activeOrdinaryCounter(f.state)),
        l: sumRemovedMessages(f.state, removed, view, new Set(), f.state.ordinaryCounters.legacy),
    }
}

function settled(f: any, real: { m: number; l: number }, compress: any, exact: boolean, extra = 0) {
    const summary = f.state.compressSummaries.at(-1)!.summary
    const summaryM = exact ? activeOrdinaryCounter(f.state).count(summary) : compress.newSummaryTokens
    const summaryL = exact ? f.state.ordinaryCounters.legacy.count(summary) : compress.legacyTokens.summary
    return {
        correctM: BASE - real.m - extra + summaryM,
        correctL: BASE - real.l - extra + summaryL,
        actualM: f.state.contextAwareness.lastTokenCount!,
        actualL: f.state.ordinaryCounterpart.current!.legacyCount as number,
        base: projectOverflow(f.state, f.config, observe(f, f.raw).model, new Set())!.components.baseTokens,
        credit: f.state.stats.totalManageTokens as number,
    }
}

/** Stage a prune of `bodyBB` (inside the range) then a whole-parent compress. */
async function stageSubsumedPair(f: any) {
    await f.body("prune", "bodyBB")
    const prune: any = f.state.stagedOps.find((o: any) => o.tool === "prune")
    assert.ok(prune?.plannedDelta > 0, "fixture: the covered prune carries a real saving")
    await f.compress()
    return { prune, compress: f.state.stagedOps.at(-1) as any }
}

describe("Gate C5 — per-target synchronous subsumption, one derivation, every consumer", () => {
    it("THREE-PATH PARITY: explicit-bound, explicit-degraded and overflow agree exactly", async () => {
        const results: Record<string, { m: number; l: number; credit: number }> = {}

        for (const exact of [true, false]) {
            const f = await fixture()
            const real = preBatch(f)
            const { compress } = await stageSubsumedPair(f)
            await f.execute(exact)
            const r = settled(f, real, compress, exact)
            assert.equal(r.actualM, r.correctM, `${exact ? "bound" : "degraded"}: M counts the covered prune once`)
            assert.equal(r.actualL, r.correctL, "L likewise")
            assert.equal(r.base, r.correctL, "and the overflow base inherits no duplicate")
            results[exact ? "bound" : "degraded"] = { m: r.actualM, l: r.actualL, credit: r.credit }
        }

        // C4-B1's durable half: the degraded route must not persist the covered prune's credit.
        assert.equal(
            results.degraded.credit,
            results.bound.credit,
            "lifetime credit is identical across routes — 629-vs-517 was the defect",
        )

        // The overflow auto-apply path, through the REAL preflight producer.
        const f = await fixture()
        const real = preBatch(f)
        const { compress } = await stageSubsumedPair(f)
        // Force the projection across the trigger so the queue is genuinely consumed.
        f.state.modelContextLimit = f.state.modelInputLimit = 1_000
        f.state.contextAwareness.usableCapacity = 1_000
        const applied: any = applyQueueOnOverflowPreflight(
            f.state,
            f.config,
            f.logger,
            f.raw,
            new Set<string>(),
        )
        assert.ok(applied, "fixture: the real overflow trigger was open and consumed the queue")
        assert.equal(f.state.stagedOps.length, 0, "fixture: the queue really applied")
        // The V2 arm overflow subtracts. Pre-fix these were 629; the compress alone earns 517.
        const compressOnly = compress.liveRemoved - compress.newSummaryTokens
        assert.equal(applied.preAnchorDelta, compressOnly, "overflow's V2 excludes the covered prune")
        assert.equal(applied.legacyPreAnchorDelta, compress.legacyTokens.removed - compress.legacyTokens.summary)
        assert.equal(real.m > 0 && real.l > 0, true, "fixture premise: the range carried real mass")
    })

    it("DEGRADED durable credit survives cold restore at the corrected value", async () => {
        const f = await fixture()
        const real = preBatch(f)
        const { compress } = await stageSubsumedPair(f)
        await f.execute(false)
        const r = settled(f, real, compress, false)
        const epoch = f.state.ordinaryCounterEpoch!
        const restored = await cold(f)
        assert.equal(
            restored.state.stats.epochTotals?.[epoch]?.totalManageTokens,
            r.credit,
            "the detached persistence projection agrees with the live install",
        )
        assert.equal(r.credit, compress.liveRemoved - compress.newSummaryTokens, "and equals the compress alone")
    })

    for (const exact of [true, false]) {
        for (const insideFirst of [true, false]) {
            it(`BOUNDARY prune spans the range, exact=${exact}, insideFirst=${insideFirst}`, async () => {
                const f = await fixture()
                addOutside(f)
                const real = preBatch(f)

                // ONE multi-target prune call whose targets straddle the compress boundary.
                f.ready()
                await f.own("body-author")
                const ids = insideFirst
                    ? [f.outputRef("bodyBB"), f.outputRef("tailZZ")]
                    : [f.outputRef("tailZZ"), f.outputRef("bodyBB")]
                const staged: any = await createPruneTool(f.context).execute(
                    { ids },
                    f.callContext("body-author", "prune-call"),
                )
                assert.ok(!staged?.isError, "fixture: the spanning prune staged")
                const prune: any = f.state.stagedOps.find((o: any) => o.tool === "prune")
                assert.equal(prune.callIDs.length, 2, "fixture: one operation, two targets")
                assert.equal(
                    prune.callIDs[0],
                    insideFirst ? "bodyBB" : "tailZZ",
                    "fixture: the intended argument order really staged",
                )
                const outsidePair = prune.targetDeltas?.["tailZZ"]
                assert.ok(outsidePair?.ordinary > 0, "fixture: the surviving target carries its own delta")

                await f.compress()
                const compress: any = f.state.stagedOps.at(-1)
                await f.execute(exact)

                // REPRESENTATION — the surviving outside target must actually be pruned. The
                // inside-first exact route used to drop this entirely while reporting it applied.
                const outside = observe(f, f.raw).output("tailZZ")
                assert.ok(
                    outside !== undefined && !outside.includes("RAW tailZZ"),
                    `the surviving outside target must be pruned (got ${outside?.slice(0, 40)})`,
                )

                // ACCOUNTING — the covered target contributes nothing; the survivor keeps its delta.
                const r = settled(f, real, compress, exact, outsidePair.ordinary)
                assert.equal(r.actualM, r.correctM, "M counts the compress plus only the surviving target")
                assert.equal(r.base, r.correctL, "the projection base agrees")
                assert.ok(r.actualM >= r.correctM, "and never under-states")

                const epoch = f.state.ordinaryCounterEpoch!
                const restored = await cold(f)
                assert.equal(
                    observe(restored, f.raw).output("tailZZ"),
                    outside,
                    "cold restore preserves the surviving target's pruned bytes",
                )
                assert.equal(
                    restored.state.stats.epochTotals?.[epoch]?.totalManageTokens,
                    r.credit,
                    "and its credit",
                )
            })
        }
    }
})
