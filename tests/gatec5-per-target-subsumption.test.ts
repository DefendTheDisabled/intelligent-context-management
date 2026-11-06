import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { productionFixture, observe, message, cold } from "./cp054-production-fixture.js"
import { injectedModernRegistry } from "./cp058-injected-modern-registry.js"
import { activeOrdinaryCounter, countBody } from "../lib/state/ordinary-accounting.js"
import { measureMessageTokensFor, sumRemovedMessages } from "../lib/tools/compress.js"
import { createPruneTool } from "./kernel-tool-context.js"
import { projectOverflow, resolveQueueCurrencyIdentity } from "../lib/messages/overflow-protection.js"
import { cloneStateForValuation } from "../lib/tools/projection-queue-valuation.js"
import { prepareDegradedCommitCandidate, prepareStagedQueue, valueQueueApplication } from "../lib/state/staged-queue.js"
import { bindPreparedQueue, resolveRequestTailBoundary } from "../lib/state/bind.js"
import { createCertifiedSiblingValuer } from "../lib/messages/certified-closure-valuation.js"
import { capturePreApplyEvidence } from "../lib/state/reset-eligibility.js"
import { projectPostInstallState } from "../lib/tools/execute.js"

/**
 * Gate C re-audit 4 — SYNCHRONOUS subsumption, per target, through ONE derivation.
 *
 * Cycle 4 unified the rule for regions but left the synchronous half in two unfinished states.
 *
 * C4-B1 — the correction reached the compiled bound effects and a late degraded wrapper, but not
 * the CANDIDATE aggregates. Those are not a private estimate: `applyQueueOnOverflowPreflight`
 * (v1's tier zero, since removed from the 3.x line) consumed the returned V2 arm directly, `installQueueApplication` credits from them when unbound,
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
    const { registry } = await injectedModernRegistry()
    const f = productionFixture({ identity: IDENTITY, ordinaryCounters: registry })
    await f.freshReading(BASE)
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

// ⚠ CP-ctx-058 L6b — `actualL` and `correctL` RETIRE; `real.l` STAYS AS A FOIL.
//
// `actualL` read the retired `ordinaryCounterpart` witness (§5.5 row 1) and `summaryL`'s degraded
// arm read the retired per-target `compress.legacyTokens` (§5.5 row 3), so the L side has no
// observation left to compare against. `real.l` survives — the registry's Claude-2 counter is a
// sanctioned survivor — and each staged-figure assertion is now guarded by `notEqual(real.m,
// real.l)`, so it cannot pass on a path that priced in the discarded currency. The base moves from
// `correctL` to `correctM` because §5.5 row 1 retires `currentLegacyPathCount`, which is what
// denominated every base in the twin.
function settled(f: any, real: { m: number; l: number }, compress: any, exact: boolean, extra = 0) {
    const summary = f.state.compressSummaries.at(-1)!.summary
    const summaryM = exact ? activeOrdinaryCounter(f.state).count(summary) : compress.newSummaryTokens
    return {
        correctM: BASE - real.m - extra + summaryM,
        actualM: f.state.contextAwareness.lastTokenCount!,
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
        const results: Record<string, { m: number; credit: number }> = {}

        for (const exact of [true, false]) {
            const f = await fixture()
            const real = preBatch(f)
            const { compress } = await stageSubsumedPair(f)
            await f.execute(exact)
            const r = settled(f, real, compress, exact)
            assert.notEqual(real.m, real.l, "fixture: the Claude-2 foil prices the range differently")
            assert.equal(r.actualM, r.correctM, `${exact ? "bound" : "degraded"}: M counts the covered prune once`)
            assert.equal(r.base, r.correctM, "and the overflow base inherits no duplicate")
            results[exact ? "bound" : "degraded"] = { m: r.actualM, credit: r.credit }
        }

        // C4-B1's durable half: the degraded route must not persist the covered prune's credit.
        assert.equal(
            results.degraded.credit,
            results.bound.credit,
            "lifetime credit is identical across routes — 629-vs-517 was the defect",
        )

        // The overflow tier-zero path. ICM 3.x: v1's `applyQueueOnOverflowPreflight` was removed
        // from this line; this runs the v2 floor's exact tier-zero chain (`host/v2/floor.ts`
        // `projectQueue`) on a valuation clone, as the floor does, through its projected install.
        const f = await fixture()
        const real = preBatch(f)
        const { compress } = await stageSubsumedPair(f)
        const local = cloneStateForValuation(f.state)
        const prepared = prepareStagedQueue(local, f.raw, f.logger, measureMessageTokensFor(local, new Set()))
        const commitBoundary = resolveRequestTailBoundary(f.raw)
        assert.ok(commitBoundary, "fixture: the request tail resolves")
        const valuation = { countSummaryTokens: (summary: string) => countBody(activeOrdinaryCounter(local), summary),
            valueCertifiedSiblings: createCertifiedSiblingValuer(local, f.raw) }
        const bound = bindPreparedQueue({ state: local, messages: f.raw, prepared,
            currency: resolveQueueCurrencyIdentity(local, f.config, f.raw), commitBoundary, ...valuation,
            path: "overflow-preflight", logger: f.logger })
        const ready = prepareDegradedCommitCandidate(local, prepared, bound)
        const applied = valueQueueApplication(ready, bound, valuation, f.logger)
        const evidence = capturePreApplyEvidence(local, f.config.contextAwareness.thresholds.managementPhase, "overflow")
        const projected = projectPostInstallState(local, ready, bound, Date.now(), evidence, f.config, f.raw, applied, () => {})
        assert.equal(projected.stagedOps.length, 0, "fixture: the queue really applied")
        // The arm overflow subtracts. Pre-fix these were 629; the compress alone earns 517.
        const compressOnly = compress.liveRemoved - compress.newSummaryTokens
        assert.equal(applied.preAnchorDelta, compressOnly, "overflow's arm excludes the covered prune")
        // CP-ctx-058 L6b RETIRED the legacy twin of the line above — `applied.legacyPreAnchorDelta
        // === compress.legacyTokens.removed - compress.legacyTokens.summary`. §5.5 row 3 removes
        // the operation's per-target legacy valuation and `StagedApplicationEffects` loses its
        // three legacy deltas, so both sides of that equality are gone. The duty it carried
        // (overflow's own arm excludes the covered prune) is asserted in full on the line above,
        // in the one currency that remains.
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
                // Its saving belongs to the declared base, not an unmeasured later tail.
                await f.freshReading(BASE)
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
                // CP-ctx-058 L6b — `targetDeltas` maps to a NUMBER, not a `BodyCountPair`. The read
                // was `outsidePair?.ordinary`; through this `any` the compiler saw nothing, so the
                // half-selector would have yielded `undefined`, failed the premise below, and
                // silently passed `undefined` as `settled`'s `extra`.
                const outsideDelta = prune.targetDeltas?.["tailZZ"]
                assert.ok(outsideDelta > 0, "fixture: the surviving target carries its own delta")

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
                const r = settled(f, real, compress, exact, outsideDelta)
                assert.notEqual(real.m, real.l, "fixture: the Claude-2 foil prices the range differently")
                assert.equal(r.actualM, r.correctM, "M counts the compress plus only the surviving target")
                assert.equal(r.base, r.correctM, "the projection base agrees")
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
