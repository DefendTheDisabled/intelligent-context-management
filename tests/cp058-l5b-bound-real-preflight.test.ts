import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { injectedModernRegistry } from "./cp058-injected-modern-registry.js"
import { setContextCount } from "../lib/state/context-count.js"
import { bindPreparedQueue, resolveRequestTailBoundary } from "../lib/state/bind.js"
import { prepareDegradedCommitCandidate, prepareStagedQueue, valueQueueApplication } from "../lib/state/staged-queue.js"
import { resolveQueueCurrencyIdentity } from "../lib/messages/overflow-protection.js"
import { activeOrdinaryCounter, countBody } from "../lib/state/ordinary-accounting.js"
import { measureMessageTokensFor } from "../lib/tools/compress.js"
import { createCertifiedSiblingValuer } from "../lib/messages/certified-closure-valuation.js"
import type { StagedCompressOperation } from "../lib/state/types.js"
import { productionFixture } from "./cp054-production-fixture.js"

/**
 * CP-ctx-058 L5b §5.3 step 5 / §6 row 8 — autonomous preflight consumes the BOUND-REAL transport
 * effect, and the arm it consumes is internally coherent.
 *
 * ⚠ WHY A PERTURBATION IS REQUIRED, AND WHAT IT COST TO LEARN.
 *
 * The obvious version of this suite — stage a compress, compare the candidate to the bound arm —
 * is DEGENERATE, and it passed 4/4 before a premise assertion exposed it. In `productionFixture`
 * the committed summary happens to be exactly the size the staged placeholder predicted
 * (`legacyTotalDelta` 517 under both), so the correction is ZERO and the two representations are
 * numerically identical. Every assertion held under either arm while establishing nothing about
 * which one is applied. The sibling suite
 * `overflow-withheld-compress-valuation.test.ts` sits in that same state today, which is why CP
 * §11's row demands the partition "actually consumed by each caller with distinct staged/real
 * counts" rather than merely a matching number.
 *
 * So discrimination needs `s != p`, and the only lever that separates them is perturbing the
 * carried placeholder `p` while holding the committed bytes `s` fixed.
 *
 * ⚠ CP-ctx-058 L6b — THIS PARAGRAPH USED TO SAY THE LEVER WORKED "IN THE LEGACY CURRENCY
 * SPECIFICALLY", because `legacyTotalDelta` was derived on the fly from the carried pair while the
 * ordinary `plannedDelta` is a scalar frozen at staging. §5.5 row 3 retires that pair, so the
 * legacy lever is gone — and the suite keeps its discriminating power because THE ORDINARY LEVER
 * WAS ALREADY HERE AND ALREADY LOAD-BEARING. `shiftPlaceholders` moves `newSummaryTokens` as well,
 * and the docblock below records why: shifting only legacy left the ordinary correction at zero
 * and let mutation (aj) survive undetected. The currency this suite lost is the one that was
 * covering for the weaker half; what remains is the half a mutation had to earn.
 *
 * Everything runs through the REAL producer chain — the compress tool stages, `prepareStagedQueue`
 * computes the candidate, `bindPreparedQueue` binds it — never a hand-written queue shape
 * (`context-management:1048` technique 11).
 */

const IDENTITY = { providerId: "anthropic", modelId: "opus-alias", apiModelId: "claude-opus-5" }
const BASE = 19_999
const PLACEHOLDER_SHIFT = 250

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
 * Move the carried placeholder `p` without touching the committed bytes `s`.
 *
 * ⚠ THIS LEVER WAS EARNED BY A SURVIVING MUTATION, and CP-ctx-058 L6b is why that matters. An
 * earlier version shifted only `legacyTokens.summary`, which left the ORDINARY correction at zero
 * — and mutation (aj), which moves the entire correction to the wrong side of the anchor by
 * rewriting the two ordinary lines, was therefore a numeric no-op and survived undetected. The
 * ordinary-side assertions were satisfied trivially: `arm.postAnchorDelta ===
 * candidate.postAnchorDelta` holds for free when there is nothing to misplace. Shifting
 * `newSummaryTokens` makes the ordinary correction non-zero, so where it lands becomes observable.
 *
 * §5.5 row 3 has now retired the legacy half, which is precisely the half that was covering for
 * the weaker one. What remains is the lever a mutation forced into existence.
 *
 * The ordinary shift is deliberately ARTIFICIAL in one respect, stated so no reader mistakes it
 * for a production shape: `plannedDelta` is a scalar frozen at staging from the unshifted
 * placeholder, so moving `newSummaryTokens` afterwards makes the two disagree in a way live
 * staging never would. That is sound for these cases, whose subject is WHERE the correction is
 * applied rather than what staging computed.
 */
function shiftPlaceholders(f: ReturnType<typeof productionFixture>, shift: number) {
    const op = f.state.stagedOps[0] as StagedCompressOperation
    const ordinaryBefore = op.newSummaryTokens
    op.newSummaryTokens = ordinaryBefore + shift
    assert.equal(
        op.newSummaryTokens,
        ordinaryBefore + shift,
        "PERTURBATION GUARD: the ordinary shift is present on the staged operation",
    )
}

/**
 * Drive stage -> prepare -> bind and return BOTH representations for the same queue.
 *
 * The candidate is the staged-placeholder account; `bound.stagedApplicationEffects` is what the
 * application paths actually consume. Holding both from one drive is what lets the cases below
 * compare them without recomputing either through the code under test.
 */
function prepareAndBind(f: ReturnType<typeof productionFixture>) {
    const prepared = prepareStagedQueue(
        f.state,
        f.raw,
        f.logger,
        measureMessageTokensFor(f.state, new Set()),
    )
    const commitBoundary = resolveRequestTailBoundary(f.raw)
    assert.ok(commitBoundary, "PREMISE: the fixture resolves a raw request-tail boundary")
    const bound = bindPreparedQueue({
        state: f.state,
        messages: f.raw,
        prepared,
        currency: resolveQueueCurrencyIdentity(f.state, f.config, f.raw),
        commitBoundary,
        countSummaryTokens: (summary: string) => countBody(activeOrdinaryCounter(f.state), summary),
        path: "overflow-preflight",
        logger: f.logger,
    })
    assert.ok(bound, "PREMISE: this fixture binds an exact commit rather than degrading")
    return { prepared, bound }
}

describe("CP-ctx-058 L5b — preflight consumes the bound-real transport effect", () => {
    it("DISCRIMINATOR: the placeholder moves the candidate and leaves the applied arm fixed", async () => {
        // The case the whole suite turns on. Under the old arm the applied figures WERE the
        // candidate's, so both columns below would move together; under bound-real only the
        // candidate responds, because `r - s` does not contain `p`.
        const registry = await counters()

        const baseline = seeded(registry)
        await baseline.compress()
        const unshifted = prepareAndBind(baseline)

        const perturbed = seeded(registry)
        await perturbed.compress()
        shiftPlaceholders(perturbed, PLACEHOLDER_SHIFT)
        const shifted = prepareAndBind(perturbed)

        // FIXTURE GUARD — the perturbation must actually reach the staged-placeholder arithmetic,
        // or "the applied arm did not move" is vacuous rather than meaningful.
        assert.equal(
            unshifted.prepared.candidate.totalDelta - shifted.prepared.candidate.totalDelta,
            PLACEHOLDER_SHIFT,
            "the candidate's total must move by exactly the placeholder shift",
        )
        // THE PROPERTY: committed bytes are unchanged between the runs, so the applied arm must
        // report the identical committed cost.
        assert.equal(
            unshifted.bound.stagedApplicationEffects.totalDelta,
            shifted.bound.stagedApplicationEffects.totalDelta,
            "the applied arm is r - s and cannot contain the placeholder",
        )
        assert.equal(
            unshifted.bound.stagedApplicationEffects.preAnchorDelta,
            shifted.bound.stagedApplicationEffects.preAnchorDelta,
            "and the anchor partition is bound-real for the same reason",
        )
    })

    it("the applied arm is bound-real and agrees with the committed per-intent totals", async () => {
        // The cross-arm invariant `bind.ts` promises at the construction site. `totalDelta` is
        // built from the CANDIDATE corrected by the partitioned summary correction, while
        // `finalSignedDelta` is built from the PLAN corrected by its own aggregate — two
        // producers, two derivations. They are provably equal (both read `countedContributions`,
        // and a fully subsumed intent contributes zero to each); this keeps that an invariant
        // rather than a coincidence that survives until someone edits one of them.
        //
        // Driven WITH the perturbation, so the correction is genuinely non-zero here and the
        // equality is not satisfied by both arms being the same number.
        const f = seeded(await counters())
        await f.compress()
        shiftPlaceholders(f, PLACEHOLDER_SHIFT)
        const { prepared, bound } = prepareAndBind(f)
        const arm = bound.stagedApplicationEffects

        assert.notEqual(
            prepared.candidate.totalDelta,
            arm.totalDelta,
            "PREMISE: the correction is non-zero, so the two arms are distinguishable",
        )
        assert.equal(arm.representation, "bound-real")
        assert.equal(
            arm.totalDelta,
            bound.ordinaryEffects.finalSignedDelta,
            "the applied ordinary total is the committed one",
        )
        // Internal coherence: the split must reconstitute its own total. A correction applied to
        // one side but not counted into the total would pass the assertion above and fail here.
        assert.equal(arm.preAnchorDelta + arm.postAnchorDelta, arm.totalDelta)
    })

    it("the correction lands on the intent's own side of the management anchor", async () => {
        // The property no other hashed arm carries. `ordinaryEffects` holds one signed total and
        // `overflowEffects` partitions by the provider READING, so a correction placed on the
        // wrong side of the ANCHOR would go unnoticed everywhere else in the bound object.
        const f = seeded(await counters())
        await f.compress()
        shiftPlaceholders(f, PLACEHOLDER_SHIFT)
        const { prepared, bound } = prepareAndBind(f)
        const arm = bound.stagedApplicationEffects
        const candidate = prepared.candidate

        // FIXTURE PREMISE, asserted rather than assumed: this fixture's compress targets R1..R2,
        // which precede the tokenized assistant, so every counted intent is PRE-anchor. Without
        // this the post-anchor assertion below would hold vacuously.
        assert.ok(candidate.preAnchorBySeq.size > 0, "the candidate recorded an anchor side")
        assert.ok(
            [...candidate.preAnchorBySeq.values()].every((preAnchor) => preAnchor),
            "PREMISE: every staged intent in this fixture is pre-anchor",
        )
        // ⚠ THE ORDINARY PREMISE, ADDED BECAUSE A MUTATION SURVIVED WITHOUT IT — AND NOW THE ONLY
        // PREMISE, WHICH IS WHY THIS CASE STILL DISCRIMINATES AFTER CP-ctx-058 L6b.
        //
        // The `postAnchorDelta` assertion below is satisfied trivially when the ordinary correction
        // is zero — there is nothing to misplace, so misplacing it changes no number. Mutation (aj)
        // moves the ENTIRE correction to the post-anchor side and initially killed nothing for
        // exactly this reason, while the legacy assertions passed and made the case LOOK covered.
        // §5.5 row 3 has now retired those legacy assertions; had the ordinary premise not been
        // earned back then, this landing would have left the case vacuous and green.
        assert.notEqual(
            candidate.preAnchorDelta,
            arm.preAnchorDelta,
            "PREMISE: the ORDINARY correction is non-zero, so where it lands is observable",
        )

        assert.equal(
            arm.postAnchorDelta,
            candidate.postAnchorDelta,
            "no intent is post-anchor here, so that side must be untouched by the correction",
        )
        // The whole correction is therefore on the pre-anchor side. Derived from the candidate and
        // the arm rather than recomputed from summary bytes, so the expectation does not travel
        // through the same arithmetic it is checking.
        assert.equal(
            candidate.preAnchorDelta - arm.preAnchorDelta,
            candidate.totalDelta - arm.totalDelta,
            "the pre-anchor side carries the entire correction",
        )
    })

    it("CONFUSABLE NEGATIVE: with no compress there is no correction, so both representations agree", async () => {
        // Proves the differences the cases above observe come from the real-summary correction
        // specifically, and not from the bound arm being derived differently in general. A body
        // operation commits a revision but stores no summary, so `boundSummaryTokensBySeq` is
        // empty and the corrected arm must equal the candidate exactly.
        const f = seeded(await counters())
        await f.body("prune", "bodyBB")
        const { prepared, bound } = prepareAndBind(f)
        const arm = bound.stagedApplicationEffects
        const candidate = prepared.candidate

        assert.equal(arm.representation, "bound-real", "the representation is still bound-real")
        assert.equal(arm.totalDelta, candidate.totalDelta)
        assert.equal(arm.preAnchorDelta, candidate.preAnchorDelta)
        assert.equal(arm.postAnchorDelta, candidate.postAnchorDelta)
    })

    it("both application paths report the same representation for the same queue", async () => {
        // "One representation contract serves both" (§5.3 step 5). Explicit execute already
        // substituted bound-real via `withBoundEffects`; autonomous preflight now reads the same
        // arm, so the two must agree on what they applied rather than each carrying its own
        // answer. Perturbed, so the two representations are genuinely apart and an arm that still
        // consumed the placeholder would report a different number here.
        //
        // ICM 3.x: the autonomous caller is the v2 floor. v1's `applyQueueOnOverflowPreflight`,
        // which this case drove, was removed from this line. The floor values its tier zero by
        // prepare -> bind ("overflow-preflight") -> prepareDegradedCommitCandidate ->
        // valueQueueApplication (`host/v2/floor.ts` `projectQueue`) and logs no "Queue executed";
        // that exact chain is run below, so the comparison is between the effects the floor
        // installs and what explicit execute logged.
        const registry = await counters()

        const viaFloor = seeded(registry)
        await viaFloor.compress()
        shiftPlaceholders(viaFloor, PLACEHOLDER_SHIFT)
        const { prepared, bound } = prepareAndBind(viaFloor)
        const ready = prepareDegradedCommitCandidate(viaFloor.state, prepared, bound)
        const floorEffects = valueQueueApplication(ready, bound, {
            countSummaryTokens: (summary: string) => countBody(activeOrdinaryCounter(viaFloor.state), summary),
            valueCertifiedSiblings: createCertifiedSiblingValuer(viaFloor.state, viaFloor.raw),
        }, viaFloor.logger)

        const viaExecute = seeded(registry)
        await viaExecute.compress()
        shiftPlaceholders(viaExecute, PLACEHOLDER_SHIFT)
        await viaExecute.execute()
        const executeEvent = viaExecute.events.findLast((e) => e.message === "Queue executed")

        assert.ok(executeEvent, "explicit execute logged an application")
        // CP-ctx-058 L6b - `legacyPath` is KEPT, name unchanged (R-E2). It is not the twin: it is
        // the REPRESENTATION discriminator (V2-staged-placeholder vs V3-bound-real), a statement
        // about which arithmetic was applied rather than about the Claude-2 counter, and the
        // field-test corpus analysis keys on it. Only `legacyPlannedTokens` - a genuine twin
        // diagnostic - retires from this pair of assertions.
        assert.equal(floorEffects.representation, "bound-real")
        assert.equal(executeEvent.fields.legacyPath, "V3-bound-real")
        // The same staged work through two callers must cost the same committed amount. This is
        // the assertion that fails while one path applies `r - p` and the other `r - s`.
        assert.equal(floorEffects.totalDelta, executeEvent.fields.plannedTokens)
        // PERTURBATION GUARD: the staged-placeholder candidate is genuinely apart, so the equality
        // above could not hold for a caller that applied it.
        assert.notEqual(prepared.candidate.totalDelta, floorEffects.totalDelta)
    })
})
