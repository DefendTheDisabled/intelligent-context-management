import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { injectedModernRegistry } from "./cp058-injected-modern-registry.js"
import { setContextCount } from "../lib/state/context-count.js"
import { applyQueueOnOverflowPreflight } from "../lib/hooks.js"
import {
    applyStagedQueue,
    installStagedQueue,
    logQueueExecuted,
    prepareDegradedCommitCandidate,
    prepareStagedQueue,
    valueQueueApplication,
    type RealSummaryValuation,
} from "../lib/state/staged-queue.js"
import { measureMessageTokenPairFor } from "../lib/tools/compress.js"
import { createCertifiedSiblingValuer } from "../lib/messages/certified-closure-valuation.js"
import { activeOrdinaryCounter, countBody } from "../lib/state/ordinary-accounting.js"
import type { StagedCompressOperation } from "../lib/state/types.js"
import { observe, productionFixture } from "./cp054-production-fixture.js"

/**
 * CP-ctx-058 §5.3 step 4 (b1) — the DEGRADED (unbound) application is denominated in the bytes it
 * actually stored, and says so in its own label.
 *
 * ⚠ THE CLAIM THIS SUITE RETIRES. `installStagedQueue` used to fall back to the candidate's
 * placeholder figures on the unbound route, and both `types.ts` and `bind.ts` justified it in
 * prose: *"a batch that never bound a commit has no real summary to be denominated against, so
 * the placeholder figures are what it actually applied."* The premise is false.
 * `buildDegradedRecords` stores `candidate.compressSummaries`, which `computeQueueApplication`
 * built with the REAL allocated block ID rather than
 * `PLACEHOLDER_BLOCK_ID_FOR_STAGED_TOKEN_ESTIMATE` — so a degraded batch commits `s` bytes while
 * crediting `r − p`. What degraded mode lacks is a bound COMMIT, not a real summary.
 *
 * ⚠ WHY A PERTURBATION IS REQUIRED. `productionFixture`'s committed summary happens to cost
 * exactly what its staged placeholder predicted, so the correction is ZERO and every assertion
 * here would hold under either arm — the degeneracy plan §7.26 found by asserting a fixture's own
 * premise rather than by reading. `shift()` below moves the carried placeholder `p` while holding
 * the committed bytes `s` fixed, in BOTH currencies, and every case asserts that its correction is
 * genuinely non-zero before asserting where it landed.
 *
 * Everything drives the real producers — the compress tool stages, `prepareStagedQueue` computes,
 * the execute tool and `applyQueueOnOverflowPreflight` apply (`context-management:1048`
 * technique 11). The one exception is the §5.4 failure case, which injects a throwing valuation
 * into a queue the real producer built, because no fixture lever makes a healthy counter fail.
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
        counterpart: { kind: "common", source: "provider", baseline: { kind: "clear" } },
    })
    return f
}

/**
 * Move the carried placeholders in both currencies, leaving the committed bytes untouched.
 *
 * Deliberately ARTIFICIAL in one respect, stated so no reader mistakes it for a production shape:
 * the ordinary `plannedDelta` is a scalar frozen at staging from the unshifted placeholder, so
 * moving `newSummaryTokens` afterwards makes the two disagree in a way live staging never would.
 * It is the only lever that separates `s` from `p` on the ordinary side, and these cases' subject
 * is which of the two an apply reports.
 */
function shift(f: ReturnType<typeof productionFixture>, by = SHIFT) {
    const op = f.state.stagedOps.find((o) => o.tool === "compress") as StagedCompressOperation
    assert.ok(op, "fixture: a compress reached the queue")
    assert.ok(op.legacyTokens, "fixture: the staged compress carries a legacy pair")
    op.legacyTokens = { ...op.legacyTokens!, summary: op.legacyTokens!.summary + by }
    op.newSummaryTokens = op.newSummaryTokens + by
}

const executed = (f: ReturnType<typeof productionFixture>) =>
    f.events.findLast((e) => e.message === "Queue executed")

/** The candidate the producer computed, before any application denominated itself. */
function candidateOf(f: ReturnType<typeof productionFixture>) {
    return prepareStagedQueue(
        f.state,
        f.raw,
        f.logger,
        measureMessageTokenPairFor(f.state, new Set()),
    ).candidate
}

describe("CP-ctx-058 L5b(b1) — the degraded route is denominated in committed bytes", () => {
    it("DISCRIMINATOR: the placeholder moves the candidate and leaves the DEGRADED applied figures fixed", async () => {
        // The case the landing turns on, and the exact counterpart of the bound-real
        // discriminator in `cp058-l5b-bound-real-preflight.test.ts`. Under the retired claim the
        // degraded applied figures WERE the candidate's, so both columns moved together.
        const registry = await counters()

        const baseline = seeded(registry)
        await baseline.compress()
        const baselineCandidate = candidateOf(baseline)
        await baseline.execute(false)

        const perturbed = seeded(registry)
        await perturbed.compress()
        shift(perturbed)
        const perturbedCandidate = candidateOf(perturbed)
        await perturbed.execute(false)

        // FIXTURE GUARD — the perturbation must reach the staged-placeholder arithmetic, or
        // "the applied figures did not move" is vacuous.
        assert.equal(
            baselineCandidate.legacyTotalDelta - perturbedCandidate.legacyTotalDelta,
            SHIFT,
            "the candidate's legacy total moves by exactly the placeholder shift",
        )
        assert.equal(
            baselineCandidate.totalDelta - perturbedCandidate.totalDelta,
            SHIFT,
            "and so does the ordinary total, so the ordinary side is observable too",
        )

        const a = executed(baseline)
        const b = executed(perturbed)
        assert.ok(a && b, "both degraded applies logged")
        assert.equal(
            a.fields.plannedTokens,
            b.fields.plannedTokens,
            "the degraded arm is r − s and cannot contain the placeholder",
        )
        assert.equal(
            a.fields.legacyPlannedTokens,
            b.fields.legacyPlannedTokens,
            "and likewise in the legacy currency",
        )
    })

    it("the degraded correction is the SAME correction the exact route applies", async () => {
        // "The consumed summary component equals the exact control's." Two routes over one queue:
        // the bound route corrects at bind, the degraded route at install. If the two ever used
        // different summary bytes or a different placeholder rule, one queue would cost two
        // different amounts depending only on whether a commit happened to bind.
        const registry = await counters()

        const bound = seeded(registry)
        await bound.compress()
        shift(bound)
        const boundCandidate = candidateOf(bound)
        await bound.execute(true)

        const degraded = seeded(registry)
        await degraded.compress()
        shift(degraded)
        await degraded.execute(false)

        const b = executed(bound)
        const d = executed(degraded)
        assert.ok(b && d, "both routes logged an application")
        assert.equal(b.fields.legacyPath, "V3-bound-real")
        assert.equal(d.fields.legacyPath, "V3-degraded-real-summary")

        // PREMISE — the correction is genuinely non-zero in BOTH currencies, so the equalities
        // below are not two placeholders agreeing with each other.
        assert.notEqual(
            boundCandidate.totalDelta,
            b.fields.plannedTokens,
            "PREMISE: the ordinary correction is non-zero",
        )
        assert.notEqual(
            boundCandidate.legacyTotalDelta,
            b.fields.legacyPlannedTokens,
            "PREMISE: the legacy correction is non-zero",
        )

        assert.equal(d.fields.plannedTokens, b.fields.plannedTokens, "one queue, one ordinary cost")
        assert.equal(
            d.fields.legacyPlannedTokens,
            b.fields.legacyPlannedTokens,
            "one queue, one legacy cost",
        )
        assert.equal(
            d.fields.preAnchorDelta,
            b.fields.preAnchorDelta,
            "and the anchor partition agrees, so the correction landed on the same side",
        )
    })

    it("SECOND CONSTRUCTION: a direct unbound install values the same queue identically", async () => {
        // Two independent ways of reaching the arm, so its figures are not an artifact of one
        // construction: the explicit CB-3 route through the real execute tool, and a direct
        // unbound `installStagedQueue` over a queue the real producer prepared.
        //
        // ⚠ WHY NOT BIND'S OWN REJECTION ENTRANCE (F-7), WHICH THIS CASE ORIGINALLY CHASED.
        // It is NOT REACHABLE as a degraded APPLICATION from a healthy fixture, and the reason is
        // structural rather than a gap in effort — each branch was driven and measured:
        //
        //   · unresolvable request-tail boundary → `hooks.ts:424` returns BEFORE preparing, so
        //     the preflight applies nothing at all rather than applying degraded;
        //   · `currency.ordinaryCounterEpoch === null` (:2575) → fenced at `execute.ts:87`,
        //     "queue retained";
        //   · a stale `op.counterEpoch` (:2588) → fenced at `execute.ts:100`/`:150`, likewise;
        //   · removing the compress's authoring PARTS, then its whole authoring MESSAGE, from raw
        //     → measured twice: the compile stays VALID and the batch binds. Draft compilation
        //     does not depend on the authoring message's presence.
        //
        // The fences that stop a mixed-currency apply are exactly what make bind's other
        // rejection branches unreachable without manufacturing a state the producers do not
        // produce. And the distinction would buy nothing here: `degradedApplicationEffects`
        // receives `(prepared, candidate, valuation, logger)` and never learns WHY `bound` was
        // null, so the entrances are indistinguishable at the seam under test. Recorded rather
        // than dropped, so the next reader does not repeat the four probes.
        const registry = await counters()

        const viaTool = seeded(registry)
        await viaTool.compress()
        shift(viaTool)
        const candidate = candidateOf(viaTool)
        await viaTool.execute(false)
        const event = executed(viaTool)
        assert.ok(event, "the explicit CB-3 route logged an application")
        assert.equal(event.fields.legacyPath, "V3-degraded-real-summary")

        const direct = seeded(registry)
        await direct.compress()
        shift(direct)
        const prepared = prepareStagedQueue(
            direct.state,
            direct.raw,
            direct.logger,
            measureMessageTokenPairFor(direct.state, new Set()),
        )
        // CP-ctx-058 §5.3 step 4 — the valuation now reaches the installer as a RECORD. The duty
        // is unchanged and so is the independence: this is still a direct unbound install over a
        // producer-built queue, constructed without the tool route, and it must still agree with
        // that route on every figure.
        const directCommit = prepareDegradedCommitCandidate(direct.state, prepared, null)
        const applied = installStagedQueue(
            direct.state,
            directCommit,
            null,
            valueQueueApplication(
                directCommit,
                null,
                {
                    countSummaryTokens: (s: string) =>
                        countBody(activeOrdinaryCounter(direct.state), s),
                    countLegacySummaryTokens: (s: string) =>
                        countBody(direct.state.ordinaryCounters.legacy, s),
                    // The REAL valuer, not a zero stub. This fixture has no certified sibling, so
                    // it short-circuits to a genuine zero — and would start counting if the
                    // fixture ever grew one, which a stub would silently hide.
                    valueCertifiedSiblings: createCertifiedSiblingValuer(
                        direct.state,
                        direct.raw,
                    ),
                },
                direct.logger,
            ),
            direct.logger,
        )

        // PREMISE — the correction is genuinely non-zero, so the agreement below is not two
        // untouched plans matching each other.
        assert.notEqual(
            applied.totalDelta,
            candidate.totalDelta,
            "PREMISE: the ordinary correction is non-zero",
        )
        assert.notEqual(
            applied.legacyTotalDelta,
            candidate.legacyTotalDelta,
            "PREMISE: the legacy correction is non-zero",
        )
        assert.equal(applied.representation, "degraded-real-summary")
        assert.equal(applied.totalDelta, event.fields.plannedTokens, "one queue, one ordinary cost")
        assert.equal(
            applied.legacyTotalDelta,
            event.fields.legacyPlannedTokens,
            "one queue, one legacy cost",
        )
        assert.equal(
            applied.preAnchorDelta,
            event.fields.preAnchorDelta,
            "and one anchor partition",
        )
    })

    it("the correction applies to the POST-WITHHOLDING figures, so withholding and valuation survive together", async () => {
        // §5.3 step 5's conservative treatment, on the route that needs it. The degraded arm is
        // the only one carrying the block/region withholding `installStagedQueue` subtracts —
        // no bound arm describes it, because a degraded batch never bound one. The correction is
        // applied to that post-withholding candidate rather than replacing it, so a landing that
        // denominated the summary correctly while discarding the withholding would pass every
        // assertion above and fail here.
        const f = seeded(await counters())
        await f.compress()
        shift(f)
        await f.body("prune", "bodyBB")
        const candidate = candidateOf(f)
        assert.equal(f.state.stagedOps.length, 2, "PREMISE: both intents are staged")

        await f.execute(false)
        const event = executed(f)
        assert.ok(event, "the degraded apply logged")
        assert.equal(event.fields.legacyPath, "V3-degraded-real-summary")

        // The correction is the ONLY difference between the candidate and the applied figures:
        // derived from the two, not recomputed from summary bytes, so the expectation does not
        // travel through the arithmetic it is checking.
        const ordinaryCorrection = candidate.totalDelta - event.fields.plannedTokens
        const legacyCorrection = candidate.legacyTotalDelta - event.fields.legacyPlannedTokens
        assert.notEqual(ordinaryCorrection, 0, "PREMISE: the ordinary correction is non-zero")
        assert.notEqual(legacyCorrection, 0, "PREMISE: the legacy correction is non-zero")
        assert.equal(
            candidate.preAnchorDelta - event.fields.preAnchorDelta,
            ordinaryCorrection,
            "the whole ordinary correction lands on the compress's own side of the anchor",
        )
        assert.ok(
            !observe(f, f.raw).output("bodyBB")?.includes("RAW bodyBB"),
            "and the body intent in the same batch still applied",
        )
    })

    it("CONFUSABLE NEGATIVE: with no compress there is nothing to correct, and the arm still says so", async () => {
        // Proves the differences above come from the real-summary correction specifically rather
        // than from the degraded arm being derived differently in general. A body operation
        // commits a revision but stores no summary. The LABEL is deliberately unchanged — it
        // names the denomination rule the arm used, not whether that rule found work, exactly as
        // `bound-real` does for a body-only bound batch.
        const f = seeded(await counters())
        await f.body("prune", "bodyBB")
        const candidate = candidateOf(f)
        await f.execute(false)

        const event = executed(f)
        assert.ok(event, "the degraded apply logged")
        assert.equal(event.fields.legacyPath, "V3-degraded-real-summary")
        assert.equal(event.fields.plannedTokens, candidate.totalDelta)
        assert.equal(event.fields.legacyPlannedTokens, candidate.legacyTotalDelta)
        assert.equal(event.fields.preAnchorDelta, candidate.preAnchorDelta)
    })

    it("§5.4: an uncountable summary reports the STAGED PLAN under its own label, and applies anyway", async () => {
        // All-or-nothing, per §5.4's "no number from X reported solely as Y": a half-corrected arm
        // would denominate one term in committed bytes and the rest in the plan. The queue still
        // applies — this is an accounting arm, not a gate, and refusing a queue whose bytes are
        // already committed would be a worse answer than reporting the plan.
        //
        // The queue is built by the REAL producer; only the valuation is injected, because no
        // fixture lever makes a healthy counter fail (T8's "inject a real count error").
        const f = seeded(await counters())
        await f.compress()
        shift(f)
        const prepared = prepareStagedQueue(
            f.state,
            f.raw,
            f.logger,
            measureMessageTokenPairFor(f.state, new Set()),
        )
        const candidate = prepared.candidate
        assert.ok(
            prepared.effectiveOps.some((op) => op.tool === "compress"),
            "PREMISE: a compress survives into the effective set, so there is a summary to fail on",
        )

        const healthy: RealSummaryValuation = {
            countSummaryTokens: (s) => countBody(activeOrdinaryCounter(f.state), s),
            countLegacySummaryTokens: (s) => countBody(f.state.ordinaryCounters.legacy, s),
            valueCertifiedSiblings: createCertifiedSiblingValuer(f.state, f.raw),
        }
        const healthyCommit = prepareDegradedCommitCandidate(f.state, prepared, null)
        const healthyApplied = installStagedQueue(
            seededClone(f),
            healthyCommit,
            null,
            valueQueueApplication(healthyCommit, null, healthy, f.logger),
            f.logger,
        )
        // PREMISE — the healthy control genuinely corrects, so "the failure reports the plan"
        // is a contrast rather than a coincidence.
        assert.equal(healthyApplied.representation, "degraded-real-summary")
        assert.notEqual(
            healthyApplied.totalDelta,
            candidate.totalDelta,
            "PREMISE: a successful valuation moves the ordinary total",
        )

        const failing: RealSummaryValuation = {
            countSummaryTokens: () => {
                throw new Error("injected count failure")
            },
            countLegacySummaryTokens: (s) => countBody(f.state.ordinaryCounters.legacy, s),
            // The REAL valuer here too, so the injected failure is isolated to the SUMMARY term.
            // A throwing stub would make this case pass for either reason and stop
            // discriminating which one §5.4 caught.
            valueCertifiedSiblings: createCertifiedSiblingValuer(f.state, f.raw),
        }
        // The failure now surfaces inside `valueQueueApplication` rather than inside the install.
        // That is the §5.4 contract moving WITH the valuation, not weakening: the record builder
        // catches, logs and returns the staged plan under its own honest label, and the installer
        // reports exactly that record. Every assertion below is unchanged.
        const failingCommit = prepareDegradedCommitCandidate(f.state, prepared, null)
        const applied = installStagedQueue(
            f.state,
            failingCommit,
            null,
            valueQueueApplication(failingCommit, null, failing, f.logger),
            f.logger,
        )

        assert.equal(applied.representation, "staged-placeholder", "the honest label for no correction")
        assert.equal(applied.totalDelta, candidate.totalDelta, "every ordinary term is the plan's")
        assert.equal(applied.legacyTotalDelta, candidate.legacyTotalDelta, "and every legacy term")
        assert.equal(applied.preAnchorDelta, candidate.preAnchorDelta)
        assert.equal(applied.postAnchorDelta, candidate.postAnchorDelta)
        assert.ok(applied.opCount > 0, "and the queue still applied")
        assert.ok(
            f.events.some(
                (e) =>
                    e.level === "warn" &&
                    e.message.startsWith("Degraded queue application could not be denominated"),
            ),
            "§5.4: the failure is RECORDED, never silent",
        )
    })

    it("the label is read off the applied arm, at every caller that logs one", async () => {
        // `logQueueExecuted`'s `legacyPath` is what the field-test corpus analysis discriminates
        // the application paths by, so a stale label there is a wrong answer in the evidence.
        // It used to be a `bound ? … : …` proxy at each caller — a question the caller can no
        // longer answer, since an unbound application reports committed bytes when its valuation
        // succeeds and the plan when it does not.
        const registry = await counters()

        const viaExecute = seeded(registry)
        await viaExecute.compress()
        await viaExecute.execute(true)
        assert.equal(executed(viaExecute)!.fields.legacyPath, "V3-bound-real", "explicit, bound")

        const viaPreflight = seeded(registry)
        await viaPreflight.compress()
        assert.ok(
            applyQueueOnOverflowPreflight(
                viaPreflight.state,
                viaPreflight.config,
                viaPreflight.logger,
                viaPreflight.raw,
                new Set(),
            ),
        )
        assert.equal(
            executed(viaPreflight)!.fields.legacyPath,
            "V3-bound-real",
            "autonomous preflight, bound",
        )

        const viaDegraded = seeded(registry)
        await viaDegraded.compress()
        await viaDegraded.execute(false)
        assert.equal(
            executed(viaDegraded)!.fields.legacyPath,
            "V3-degraded-real-summary",
            "explicit, degraded",
        )

        // ⚠ THE WRAPPER'S LABEL WAS THE LATENT DEFECT, AND ITS BLAST RADIUS IS EXACTLY ZERO.
        // `applyStagedQueue` passed no label at all, so the parameter's `V2-staged-placeholder`
        // default reported the staged plan for every application it made — including bound ones.
        // It has NO production caller (`staged-queue.ts:1017`; every call site in the tree is
        // under `tests/`), so the wrong label never reached a field log. It is fixed because the
        // label now travels on the result and cannot be supplied wrongly, not because the corpus
        // was affected. The wrapper supplies no valuation, so `V2-staged-placeholder` is its
        // TRUTHFUL answer, and that is what this asserts.
        const viaWrapper = seeded(registry)
        await viaWrapper.compress()
        const wrapperCandidate = candidateOf(viaWrapper)
        const applied = applyStagedQueue(viaWrapper.state, viaWrapper.raw, viaWrapper.logger)
        logQueueExecuted(viaWrapper.logger, applied)
        assert.equal(applied.representation, "staged-placeholder")
        assert.equal(executed(viaWrapper)!.fields.legacyPath, "V2-staged-placeholder")
        assert.equal(applied.totalDelta, wrapperCandidate.totalDelta, "and it reports the plan")
    })
})

/**
 * A second live state over the same prepared queue, so the healthy control in the §5.4 case can
 * install without consuming the state the failing install then runs against. Installs mutate.
 */
function seededClone(f: ReturnType<typeof productionFixture>) {
    return structuredClone(f.state) as typeof f.state
}
