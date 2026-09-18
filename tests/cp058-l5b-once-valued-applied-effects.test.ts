import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    DISCRIMINATING_PRIMITIVE,
    injectedModernRegistry,
} from "./cp058-injected-modern-registry.js"
import { setContextCount } from "../lib/state/context-count.js"
import {
    installStagedQueue,
    prepareDegradedCommitCandidate,
    prepareStagedQueue,
    valueQueueApplication,
} from "../lib/state/staged-queue.js"
import { measureMessageTokensFor } from "../lib/tools/compress.js"
import { createCertifiedSiblingValuer } from "../lib/messages/certified-closure-valuation.js"
import { activeOrdinaryCounter, countBody } from "../lib/state/ordinary-accounting.js"
import type { StagedCompressOperation } from "../lib/state/types.js"
import { productionFixture } from "./cp054-production-fixture.js"

/**
 * CP-ctx-058 §5.3 step 4 (b2-i) — ONE applied-effects record, valued once, read by every consumer.
 *
 * ⚠ TWO CLAIMS THIS SUITE RETIRES, both of which were acted on before they were measured.
 *
 * (1) "THE TWO ROUTES CREDIT UNDER DIFFERENT RULES." `installQueueApplication`'s docblock said the
 * bound side applied a zero-credit rule to a subsumed intent while `candidate.creditedTokens` was
 * "the raw sum of every staged `max(0, plannedDelta)`" and counted it in full. Source says
 * otherwise: `computeQueueApplication` accumulates `creditedTokens` from `countedContributions` —
 * the very producer `compileQueue` reads — so a fully-subsumed intent is zeroed at source on BOTH
 * sides. There has only ever been one rule. What actually diverged is that the bound route rebuilt
 * a compress intent's `after` from committed bytes and the degraded route did not. The
 * `SUBSUMED PRUNE` case below pins the shared rule so the false version cannot come back as an
 * explanation for a future divergence.
 *
 * (2) "PASSING ONE VALUATION OBJECT KEEPS THE TWO INSTALLS ON ONE CURRENCY." It does not. Explicit
 * execute installs TWICE for one queue — once over the shallow-cloned `projected` state whose
 * bytes `persist` writes, once over live state — and while the valuation reached the installer,
 * each install evaluated it again. They agreed only because the counter happened to be
 * deterministic. `VALUED ONCE` below counts the invocations rather than trusting that.
 *
 * ⚠ WHY A PERTURBATION IS REQUIRED, carried from §7.26/§7.28 rather than rediscovered.
 * `productionFixture`'s committed summary costs almost exactly what its staged placeholder
 * predicted, so the correction is ~0 and every assertion here would hold under either arm — the
 * degeneracy plan §7.26 found by asserting a fixture's own premise instead of by reading. `shift()`
 * moves the carried placeholder `p` while holding the committed bytes `s` fixed, and EVERY case
 * asserts its correction is genuinely non-zero before asserting where it landed.
 *
 * Everything drives the real producers: the compress tool stages, `prepareStagedQueue` computes,
 * the execute tool applies (`context-management:1048` technique 11).
 */

const IDENTITY = { providerId: "anthropic", modelId: "opus-alias", apiModelId: "claude-opus-5" }
const BASE = 19_999
const SHIFT = 250

async function counters() {
    return (await injectedModernRegistry()).registry
}

function seeded(registry: Awaited<ReturnType<typeof counters>>) {
    const f = productionFixture({ identity: IDENTITY, ordinaryCounters: registry })
    setContextCount(f.state, {
        count: BASE,
        usagePct: 100,
        provenance: "measured",
        basis: { kind: "establish" },
    })
    return f
}

/**
 * Move the carried placeholder in both currencies, leaving the committed bytes untouched.
 * Deliberately artificial in the one respect §7.28 records: the ordinary `plannedDelta` is frozen
 * at staging, so moving `newSummaryTokens` afterwards makes the two disagree in a way live staging
 * never would. It is the only lever that separates `s` from `p`, and which of the two an apply
 * reports is exactly these cases' subject.
 */
function shift(f: ReturnType<typeof productionFixture>, by = SHIFT) {
    const op = f.state.stagedOps.find((o) => o.tool === "compress") as StagedCompressOperation
    assert.ok(op, "fixture: a compress reached the queue")
    // CP-ctx-058 L6b — the legacy half of the lever retires with the carried pair (§5.5 row 3);
    // `newSummaryTokens` is the surviving ordinary placeholder and was already moved here.
    op.newSummaryTokens = op.newSummaryTokens + by
}

function candidateOf(f: ReturnType<typeof productionFixture>) {
    return prepareStagedQueue(
        f.state,
        f.raw,
        f.logger,
        measureMessageTokensFor(f.state, new Set()),
    ).candidate
}

/**
 * Count how many times the SUMMARY valuation is actually invoked.
 *
 * ⚠ CP-ctx-058 L6b — THE INSTRUMENT MOVED, AND ITS OLD CAVEAT IS HANDLED RATHER THAN INHERITED.
 *
 * This wrapped the registry's LEGACY counter, and the choice was deliberate:
 * `countLegacySummaryTokens` read `state.ordinaryCounters.legacy` DIRECTLY, unlike the ordinary
 * half which resolves through the epoch registry, so wrapping it counted the summary valuation
 * exactly rather than by proxy. §5.5 row 3 retires that hook, and the only surviving valuation
 * hook is `countSummaryTokens` — which resolves through `activeOrdinaryCounter`, i.e. exactly the
 * counter the whole application uses for everything else.
 *
 * So a bare invocation count on the selected counter WOULD be the proxy the old docblock warned
 * about. It is made exact again by filtering: this records the text of every call and counts only
 * those whose text is a compress SUMMARY body, which is what the valuation hook is passed. The
 * wrapper delegates, so every number the run produces is the real counter's.
 */
async function countingSummary() {
    const seen: string[] = []
    const { registry } = await injectedModernRegistry({
        primitive: (text: string) => {
            seen.push(text)
            return DISCRIMINATING_PRIMITIVE(text)
        },
    })
    return { registry, seen }
}

describe("CP-ctx-058 L5b(b2-i) — the applied effects are valued once and read by every consumer", () => {
    it("VALUED ONCE: a degraded execute evaluates the summary valuation once, not once per install", async () => {
        // THE DISCRIMINATOR FOR F4. Explicit execute runs `installStagedQueue` twice for one
        // queue — `projectPostInstallState`'s install produces the bytes `persist` writes, then
        // the live install mutates session state. While the installer held a `RealSummaryValuation`
        // it evaluated it on BOTH, so the persisted and live denominations were two independent
        // evaluations. The record is now built once in `prepare` and both installs read it.
        //
        // The DEGRADED route is the one that discriminates: on the bound route `bind` evaluates the
        // valuation once in `prepare` and the installer reads its sealed arm without calling it, so
        // the double evaluation never existed there.
        const { registry, seen } = await countingSummary()
        const f = seeded(registry)
        await f.compress()
        shift(f)

        const candidate = candidateOf(f)
        const compressCount = candidate.perOpSummaries.filter((r) => r.tool === "compress").length
        assert.ok(compressCount > 0, "PREMISE: a compress reached the applied candidate")

        const op = f.state.stagedOps.find((o) => o.tool === "compress") as StagedCompressOperation
        const body = op.expandedSummary
        const before = seen.filter((text) => text.includes(body)).length
        await f.execute(false)
        const valuations = seen.filter((text) => text.includes(body)).length - before

        // ⚠ INSTRUMENT CALIBRATION, both directions, because this instrument had to be REBUILT for
        // L6b and the first rebuild silently observed NOTHING. Swapping `state.ordinaryCounters`
        // after the fixture was constructed does not reach the counter the ordinary hook resolves
        // — which is exactly what the retired docblock warned: `countLegacySummaryTokens` read
        // `state.ordinaryCounters.legacy` DIRECTLY, and that is why the legacy hook was chosen as
        // the instrument in the first place. The count now wraps the injected PRIMITIVE, which is
        // inside the counter object and therefore in the path however resolution happens.
        //
        // A count is only evidence if it can also come back wrong, so both cases are pinned here:
        // the positive is `valuations` below; the negative proves the filter discriminates rather
        // than matching every text the selected counter ever sees.
        assert.ok(valuations > 0, "PREMISE: the instrument observed the summary valuation at all")
        assert.equal(
            seen.filter((text) => text.includes("NO-SUCH-SUMMARY-BODY")).length,
            0,
            "CONTROL: the filter matches the summary specifically, not every counted text",
        )
        assert.equal(
            valuations,
            compressCount,
            `the summary valuation must run ONCE per compress (${compressCount}), not once per ` +
                `install — a count of ${compressCount * 2} is the pre-b2 double evaluation`,
        )
    })

    it("CREDIT PARITY: both routes credit the committed bytes for one queue", async () => {
        // b1 left this open deliberately and said so in source: it corrected the degraded route's
        // reported DELTAS and not its CREDIT, so on that route `ApplyStagedQueueResult.totalDelta`
        // was denominated in committed bytes while `state.stats.manageTokenCounter` still took the
        // placeholder-valued plan.
        const registry = await counters()

        const bound = seeded(registry)
        await bound.compress()
        shift(bound)
        const boundCandidate = candidateOf(bound)
        await bound.execute(true)

        const degraded = seeded(registry)
        await degraded.compress()
        shift(degraded)
        const degradedCandidate = candidateOf(degraded)
        await degraded.execute(false)

        // PREMISE — the perturbation genuinely separates committed bytes from the plan. Without
        // this, both routes crediting the same number proves nothing: they would agree because
        // there was nothing to correct.
        assert.notEqual(
            boundCandidate.creditedTokens,
            bound.state.stats.totalManageTokens,
            "PREMISE: the committed-byte correction is non-zero on the bound route",
        )
        assert.equal(
            boundCandidate.creditedTokens,
            degradedCandidate.creditedTokens,
            "PREMISE: the two fixtures staged the same plan, so only the route differs",
        )

        assert.equal(
            degraded.state.stats.totalManageTokens,
            bound.state.stats.totalManageTokens,
            "the two routes must credit one closure under one rule",
        )
        assert.notEqual(
            degraded.state.stats.totalManageTokens,
            degradedCandidate.creditedTokens,
            "and that credit is the committed bytes, not the plan the queue carried",
        )
    })

    it("LINE ITEMS: a degraded apply reports the summary it stored, not the one it carried", async () => {
        // R5's agent-visible half. `withBoundEffects` rewrote compress line items for the BOUND
        // route only, so a degraded execute reported `afterTokens` at the placeholder it carried
        // while having committed different bytes. The correction now happens in the installer, off
        // the record, so both routes report the same shape.
        const f = seeded(await counters())
        await f.compress()
        shift(f)

        const prepared = prepareStagedQueue(
            f.state,
            f.raw,
            f.logger,
            measureMessageTokensFor(f.state, new Set()),
        )
        const commit = prepareDegradedCommitCandidate(f.state, prepared, null)
        const record = valueQueueApplication(
            commit,
            null,
            {
                countSummaryTokens: (s: string) => countBody(activeOrdinaryCounter(f.state), s),
                valueCertifiedSiblings: createCertifiedSiblingValuer(f.state, f.raw),
            },
            f.logger,
        )
        assert.equal(record.representation, "degraded-real-summary", "PREMISE: the arm corrected")

        const staged = prepared.candidate.perOpSummaries.find((r) => r.tool === "compress")
        assert.ok(staged, "PREMISE: the producer emitted a compress line item")
        const committed = record.perIntentSummaryAfter.get(staged!.seq)
        assert.ok(committed !== undefined, "PREMISE: the record valued that intent's summary")
        assert.notEqual(
            committed,
            staged!.afterTokens,
            "PREMISE: committed bytes and the carried placeholder genuinely differ",
        )

        const applied = installStagedQueue(f.state, commit, null, record, f.logger)
        const reported = applied.perOpSummaries.find((r) => r.tool === "compress")
        assert.ok(reported, "a compress line item survives into the result")
        assert.equal(reported!.afterTokens, committed, "the line item reports the committed bytes")
        assert.equal(
            reported!.plannedDelta,
            reported!.beforeTokens! - committed!,
            "and its delta is derived from the same two numbers it shows",
        )
    })

    it("SUBSUMED PRUNE: one credit rule, applied identically on both routes", async () => {
        // The positive pin for retired claim (1). A prune swallowed by a same-batch compress earns
        // ZERO on both routes because `countedContributions` zeroes it at source — not because two
        // different rules happen to agree. Under the false "raw sum of staged deltas" reading the
        // degraded route would have credited this prune in full.
        const registry = await counters()

        const run = async (exact: boolean) => {
            const f = seeded(registry)
            f.ready()
            await f.body("prune", "bodyBB")
            await f.compress([], "P", "P")
            const candidate = candidateOf(f)
            const pruneSeq = f.state.stagedOps.find((o) => o.tool === "prune")!.seq
            const contribution = candidate.contributionsBySeq.get(pruneSeq)
            await f.execute(exact)
            return { credit: f.state.stats.totalManageTokens as number, contribution }
        }

        const bound = await run(true)
        const degraded = await run(false)

        assert.ok(bound.contribution, "PREMISE: the producer recorded the prune's contribution")
        assert.equal(
            bound.contribution!.fullySubsumed,
            true,
            "PREMISE: the compress genuinely swallows the prune's parent",
        )
        assert.equal(bound.contribution!.credit, 0, "PREMISE: the shared rule zeroes it at source")
        assert.equal(
            degraded.credit,
            bound.credit,
            "so both routes credit the same number for a subsumed intent",
        )
    })

    it("CONFUSABLE NEGATIVE: with no compress staged, the record corrects nothing", async () => {
        // Without this, the cases above could pass by correcting unconditionally, which would
        // misreport every queue that has no summary to denominate.
        const f = seeded(await counters())
        f.ready()
        await f.body("prune", "bodyBB")

        const prepared = prepareStagedQueue(
            f.state,
            f.raw,
            f.logger,
            measureMessageTokensFor(f.state, new Set()),
        )
        assert.ok(
            !prepared.effectiveOps.some((o) => o.tool === "compress"),
            "PREMISE: nothing in this queue has a summary",
        )
        const commit = prepareDegradedCommitCandidate(f.state, prepared, null)
        const record = valueQueueApplication(
            commit,
            null,
            {
                countSummaryTokens: () => {
                    throw new Error("must not be called: there is no summary to value")
                },
                // Held to the same standard, and it widens the control: with no compress in the
                // effective set there is no certified closure either, so reaching for this is as
                // much a defect as reaching for the summary counters above.
                valueCertifiedSiblings: () => {
                    throw new Error("must not be called: there is no closure to value")
                },
            },
            f.logger,
        )

        // ASSERT THE ARM RAN, not merely that the numbers are unchanged. Without this the case is
        // degenerate: a mutation that reached for the valuation when no summary exists would throw,
        // be caught by §5.4's all-or-nothing handler, and return the staged plan — whose numbers
        // are byte-identical to the ones below, so all three equalities would still hold. The
        // representation is the only term that distinguishes "corrected nothing because there was
        // nothing to correct" from "tried, failed, and reported the plan".
        assert.equal(
            record.representation,
            "degraded-real-summary",
            "the arm completed cleanly and found nothing to correct — it did not fail into the plan",
        )
        assert.equal(record.perIntentSummaryAfter.size, 0, "no intent carries a committed summary")
        assert.equal(
            record.credit,
            prepared.candidate.creditedTokens,
            "and the credit is the plan's own, uncorrected",
        )
        assert.equal(
            record.totalDelta,
            prepared.candidate.totalDelta,
            "as is every delta term",
        )
    })
})
