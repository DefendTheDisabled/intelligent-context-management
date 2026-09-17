import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { injectedModernRegistry } from "./cp058-injected-modern-registry.js"
import { setContextCount } from "../lib/state/context-count.js"
import { applyQueueOnOverflowPreflight, updateContextUsage } from "../lib/hooks.js"
import { activeOrdinaryCounter, bodyCounterId, countBody } from "../lib/state/ordinary-accounting.js"
import { syncToolCache } from "../lib/state/tool-cache.js"
import type { OrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter.js"
import { message, productionFixture, text } from "./cp054-production-fixture.js"

/**
 * CP-ctx-058 L6 — THE LEGACY-CALL SENTINEL, in its pre-removal (characterization) form.
 *
 * ⚠ WHAT THIS FILE IS FOR, AND WHY IT EXISTS BEFORE THE REMOVAL RATHER THAN AFTER IT.
 *
 * CP §10.3 discriminator 1 specifies the endpoint: "a valid distinct modern counter plus a legacy
 * counter that THROWS if called; drive actual stage→compile→bind→explicit/preflight, sweep and
 * HOLD. A true legacy route must invoke legacy. Restoring the universal L pass must fail the modern
 * case, even when numeric results would coincide." Plan §4 row L6 specifies the ordering: "write
 * the legacy-call sentinel and the producer-driven tests FIRST, against the unchanged tree, so they
 * are RED before the change and GREEN after."
 *
 * A throwing counter is RED today by construction, and a red leaf cannot be committed (gate 2). So
 * the sentinel lands in the form that is green today and carries the same information: the same
 * instrument, at the same producers, asserting the twin's LIVE FOOTPRINT rather than its absence.
 * Each case below asserts `> 0` — this producer computes a second Claude-2 count today — and names
 * the duty that supersedes it. L6's removal replaces the recorder with the throwing counter CP
 * §10.3 names and flips each assertion to absence; the POSITIVE CONTROL at the bottom is the one
 * case that must keep invoking legacy, and it is unchanged by that flip.
 *
 * ⚠ WHY A MEASURED PRODUCER CENSUS RATHER THAN A READ ONE. This CP has produced the same error
 * three times (plan §7.20): a producer list established by reading the callers of a helper, and a
 * real producer reaching around it. "The question was never 'who calls this helper' — it was 'who
 * counts'." `pairedBodyCounter` is ONE producer among several: the baseline witnesses, the bind
 * callback, the current-count counterpart and sweep's detached base each come from their own
 * caller. An instrument that observes the COUNTER cannot miss a producer the way a grep can, and
 * that is the whole reason this file is a test rather than a table.
 *
 * INSTRUMENT DISCIPLINE. The recorder delegates, so every number a run produces is the real
 * counter's and no arm's arithmetic is perturbed by being observed. Every case asserts its own
 * premise — that the compress reached the queue, that the apply actually applied, that the growth
 * walk actually ran — so an arm that silently failed to drive its producer fails as a FIXTURE
 * rather than reporting a spurious zero, which after the removal would read as success.
 */

const IDENTITY = { providerId: "anthropic", modelId: "opus-alias", apiModelId: "claude-opus-5" }
const BASE = 19_999

type Fixture = ReturnType<typeof productionFixture>

/**
 * Replace the registry's legacy counter with a recorder, in place, on a live state.
 *
 * Post-construction replacement is the proven shape (`cp058-l5b-once-valued-applied-effects.ts`):
 * every twin producer reads `state.ordinaryCounters.legacy` at call time rather than capturing it,
 * so the wrapper is observed by all of them, and scoping the swap to after construction keeps the
 * measurement about the ARM rather than about fixture setup.
 *
 * The descriptor fields are spread through unchanged, because they are identity rather than
 * behaviour: `bodyCounterId(legacy)` and the `legacyCounterId` witness must keep naming the same
 * arithmetic, or the counterpart guards would reject the state for a reason this instrument
 * introduced.
 */
function recordLegacyCalls(state: { ordinaryCounters: any }): () => number {
    const registry = state.ordinaryCounters
    const inner: OrdinaryBodyCounter = registry.legacy
    let calls = 0
    state.ordinaryCounters = {
        ...registry,
        legacy: {
            ...inner,
            count(value: string) {
                calls++
                return inner.count(value)
            },
            countBatch(values: readonly string[]) {
                calls++
                return inner.countBatch(values)
            },
        },
    }
    return () => calls
}

/** CP-ctx-058 L6b — the error the forbidding counter raises. A named class rather than a bare
 *  `Error` so the calibration below can assert that the throw came from THIS instrument and not
 *  from some unrelated failure on the same path, which would otherwise read as a pass. */
class LegacyCounterInvoked extends Error {
    constructor(method: string) {
        super(`LEGACY COUNTER INVOKED via ${method}`)
        this.name = "LegacyCounterInvoked"
    }
}

/**
 * CP-ctx-058 L6b — CP §10.3 discriminator 1: the recorder becomes a counter that THROWS.
 *
 * Installed exactly as `recordLegacyCalls` installs its wrapper — same registry spread, same two
 * methods, same after-construction scoping — so the two instruments observe the identical surface
 * and reachability established for one transfers to the other. The descriptor fields are spread
 * through unchanged for the same reason given above: they are identity, not behaviour.
 *
 * WHY A THROW RATHER THAN A ZERO. A recorder asserting `calls() === 0` cannot distinguish "the
 * twin was never invoked" from "my wrapper was never installed on the path that runs" — both
 * report zero, and the second is a vacuous pass. A throw converts the negative claim into a
 * positive event: the leaf can only pass by actually executing the producer to completion. The
 * calibration leaf below closes the remaining half by proving this instrument DOES fire when a
 * genuine legacy route reaches it.
 */
function forbidLegacyCalls(state: { ordinaryCounters: any }): void {
    const registry = state.ordinaryCounters
    const inner: OrdinaryBodyCounter = registry.legacy
    state.ordinaryCounters = {
        ...registry,
        legacy: {
            ...inner,
            count(_value: string): number {
                throw new LegacyCounterInvoked("count")
            },
            countBatch(_values: readonly string[]): number[] {
                throw new LegacyCounterInvoked("countBatch")
            },
        },
    }
}

async function modernFixture(): Promise<Fixture> {
    const { registry } = await injectedModernRegistry()
    const f = productionFixture({ identity: IDENTITY, ordinaryCounters: registry })
    setContextCount(f.state, {
        count: BASE,
        usagePct: 100,
        provenance: "measured",
        basis: { kind: "establish" },
    })
    return f
}

/** PREMISE HELPER — the modern selection is genuinely distinct from legacy, so a second count is a
 *  second count rather than the same arithmetic reached twice. Without this every case below would
 *  hold trivially on a session whose selected counter IS legacy. */
function assertModernSelection(f: Fixture) {
    assert.notEqual(
        activeOrdinaryCounter(f.state).profileId,
        f.state.ordinaryCounters.legacy.profileId,
        "PREMISE: this session's selected ordinary counter is a distinct modern profile",
    )
}

describe("CP-ctx-058 L6 — legacy-call sentinel: the twin is never invoked, per producer", () => {
    it("EXPLICIT EXECUTE (bound): stage→compile→bind→install NEVER invokes the legacy counter", async () => {
        // Producer: the bind callback (`hooks.ts`/`execute.ts` supply `countLegacySummaryTokens`,
        // guard site #7 at `bind.ts:565-572`) plus every per-target legacy valuation the staging
        // tools carried into the commit.
        //
        // SUPERSEDED BY L6: `§5.5` row 3 removes the legacy summary callbacks and the per-target
        // `legacyTokens`/`targetDeltas.legacy` they price, so this path must reach a THROWING
        // legacy counter without invoking it.
        const f = await modernFixture()
        assertModernSelection(f)
        await f.compress()
        assert.ok(
            f.state.stagedOps.some((o) => o.tool === "compress"),
            "PREMISE: a compress reached the queue",
        )

        forbidLegacyCalls(f.state)
        const applied = await f.execute(true)
        // The claim is the ABSENCE of a throw: reaching this line means the whole
        // stage→compile→bind→install path ran to completion without touching the twin. The
        // premise guards the vacuous reading — a path that produced nothing would also not throw.
        assert.ok(applied, "PREMISE: the explicit execute produced a result")
    })

    it("EXPLICIT EXECUTE (degraded): the unbound install NEVER invokes the legacy counter", async () => {
        // A DISTINCT PRODUCER, not a second sample of the one above. On the bound route `bind`
        // evaluates the summary valuation once in `prepare`; the degraded route values inside
        // `valueQueueApplication`'s own arm (`staged-queue.ts` degraded accumulator). Plan §7.29
        // established that these are different call sites by measuring a divergence between them.
        //
        // SUPERSEDED BY L6: the same §5.5 row 3 removal, on the degraded arm.
        const f = await modernFixture()
        assertModernSelection(f)
        await f.compress()

        forbidLegacyCalls(f.state)
        const degraded = await f.execute(false)
        // As above, the absence of a throw is the claim; the premise keeps a no-op from reading
        // as a clean run. The degraded arm still returns a result — it is unbound, not inert.
        assert.ok(degraded, "PREMISE: the degraded execute produced a result")
    })

    it("AUTONOMOUS PREFLIGHT: the overflow queue-application path NEVER invokes the legacy counter", async () => {
        // Producer: `applyQueueOnOverflowPreflight` → `applyStagedQueue`. This is the path the
        // agent does not invoke, so it is the one a producer census by inspection is most likely to
        // miss — and it is the transport floor's own recovery tier.
        //
        // SUPERSEDED BY L6: §5.5 rows 3 and 6 — the legacy aggregates it applies
        // (`legacyPreAnchorDelta`) and the diagnostics that report them both go.
        const f = await modernFixture()
        assertModernSelection(f)
        await f.compress()

        forbidLegacyCalls(f.state)
        const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
        assert.ok(applied, "PREMISE: the preflight actually applied the staged queue")
    })

    it("HOLD GROWTH: the ordinary binder's post-management growth walk NEVER invokes the legacy counter", async () => {
        // Producer: the SECOND growth walk (`sync.ts:324-328`, guard site #5) and the counterpart
        // baseline arithmetic (`post-management-baseline.ts:128-129`, guard site #6). Neither is
        // reachable from `pairedBodyCounter`'s call sites — they resolve their own counters — which
        // is exactly why the census has to observe the counter rather than the helper.
        //
        // SUPERSEDED BY L6: §5.5 row 4 removes the second legacy growth walk and the counterpart
        // baseline arithmetic, preserving E, freshness and the separate reasoning carry.
        const f = await modernFixture()
        assertModernSelection(f)
        await f.compress()
        await f.execute(true)
        assert.ok(
            f.state.contextAwareness.postManagementBaseline,
            "PREMISE: the apply armed a post-management baseline, so a HOLD exists to grow",
        )

        const grown = [...f.raw, message("growth", 10, [text("growth-text", "new content ".repeat(60))])]
        forbidLegacyCalls(f.state)
        updateContextUsage(f.state, f.config, f.logger, grown, new Set(), false)
        // The `derived` provenance is the load-bearing premise here: it establishes that the step
        // actually took the HOLD growth path. Without it a step that adopted a fresh reading would
        // walk nothing, touch no counter, and pass this leaf while testing nothing at all.
        assert.equal(
            f.state.contextAwareness.lastTokenCountProvenance,
            "derived",
            "PREMISE: the step took the derived HOLD path rather than adopting a fresh reading",
        )
    })

    it("HOLD GROWTH ACROSS A MODEL SWITCH: growth continues in the ACCEPTED EPOCH's counter, not the twin", async () => {
        // CP-ctx-058 L6c — CP §5.6 row 2 ("modern in-process HOLD"), whose obligation is to
        // "preserve meaning across profile/model transitions ... and subsequent growth; no
        // duplicate legacy valuation". §12.1 names this one of exactly two cases STILL OWED at
        // release, so it is driven here rather than argued from the unswitched arm above.
        //
        // WHY A SWITCH IS THE DISCRIMINATING CASE. On a same-model step, "priced by the accepted
        // epoch's counter" and "priced by the outgoing request's counter" name the same object, so
        // no assertion can tell them apart. Changing the outgoing model separates them: EP-7 fixes
        // the basis of the starting count, so a HOLD's growth must continue in the counter that
        // produced the baseline — re-selecting on the new model would value one population in two
        // currencies, which is the defect §5.5 row 4 retires the second walk to prevent.
        const f = await modernFixture()
        assertModernSelection(f)
        await f.compress()
        await f.execute(true)
        assert.ok(
            f.state.contextAwareness.postManagementBaseline,
            "PREMISE: the apply armed a post-management baseline, so a HOLD exists to grow",
        )

        const epochBefore = f.state.ordinaryCounterEpoch
        const pricedBefore = activeOrdinaryCounter(f.state).profileId
        assert.ok(epochBefore, "PREMISE: an ordinary counter epoch is accepted before the switch")

        // The outgoing request is a DIFFERENT model. The growth message carries it, which is where
        // the fixture expresses the request's model.
        const switched = message("growth", 10, [
            text("growth-text", "new content ".repeat(60)),
        ])
        ;(switched.info as any).providerID = "anthropic"
        ;(switched.info as any).modelID = "sonnet-alias"
        ;(switched.info as any).model = { providerID: "anthropic", modelID: "sonnet-alias" }
        assert.notEqual(
            (switched.info as any).modelID,
            (f.raw.at(-1)!.info as any).modelID,
            "PREMISE: the outgoing model genuinely DIFFERS from the one that armed the baseline",
        )

        forbidLegacyCalls(f.state)
        updateContextUsage(f.state, f.config, f.logger, [...f.raw, switched], new Set(), false)

        // Reaching here means the growth walk ran to completion without touching the twin — the
        // absence claim this file exists for, now on the transition path.
        assert.equal(
            f.state.contextAwareness.lastTokenCountProvenance,
            "derived",
            "PREMISE: the step took the derived HOLD path rather than adopting a fresh reading",
        )
        // THE POSITIVE HALF, and it is what makes this more than another absence: the accepted
        // epoch is unchanged and the counter pricing the growth is still the one that armed the
        // baseline. An implementation that re-selected on the outgoing model would leave both of
        // these pointing at a different profile while every "no legacy call" assertion still held.
        assert.equal(
            f.state.ordinaryCounterEpoch,
            epochBefore,
            "an outgoing MODEL change does not re-select the accepted ordinary epoch",
        )
        assert.equal(
            activeOrdinaryCounter(f.state).profileId,
            pricedBefore,
            "the HOLD's growth continues in the counter that produced its baseline (EP-7)",
        )
    })

    it("INSTRUMENT CALIBRATION (throwing form): the forbidding counter DOES fire when a legacy route reaches it", async () => {
        // ⚠ THE LEAF THAT STOPS THE FOUR ABOVE FROM PASSING VACUOUSLY. Each of them asserts an
        // ABSENCE — no throw escaped the producer. An absence is satisfied just as well by an
        // instrument that was never reached as by a twin that is genuinely gone, and those two
        // readings are indistinguishable from a green tree. This leaf discriminates them.
        //
        // WHAT THIS ESTABLISHES, EXACTLY, and what it leans on. It shows the forbidding counter
        // raises when legacy resolution reaches it. It does NOT by itself show that the four
        // producer paths resolve to an installed counter — that half is carried by the recorder
        // calibration below, which drives a REAL production path (`syncToolCache` under a legacy
        // basis) through the identical installation and observes the wrapper being hit. The two
        // instruments install the same way, over the same two methods, at the same point in the
        // fixture's life, so reachability shown for one transfers to the other and only the
        // raising behaviour was left to demonstrate. Stated rather than assumed, because a
        // calibration whose scope is overclaimed is worse than none.
        //
        // The counter is invoked DIRECTLY rather than through `countBody`, which wraps any
        // counter failure into an `OrdinaryAccountingError`; going through it would test the
        // wrapper's behaviour and let a different failure inside the bracket read as this one.
        const f = await modernFixture()
        f.state.ordinaryCounterEpoch = null
        forbidLegacyCalls(f.state)
        assert.equal(
            activeOrdinaryCounter(f.state).profileId,
            f.state.ordinaryCounters.legacy.profileId,
            "PREMISE: with no accepted epoch the selected counter IS the declared legacy fallback",
        )
        assert.throws(
            () => activeOrdinaryCounter(f.state).count("a body a legacy route would count"),
            (error: unknown) => error instanceof LegacyCounterInvoked,
            "the forbidding counter must raise ITS OWN named error, not merely fail somehow",
        )
    })

    it("INFORMATIONAL SYNC: already single-basis — the tool-cache valuation does NOT invoke legacy", async () => {
        // ⚠ A MEASURED ABSENCE, NOT A CHARACTERIZATION. This arm was written expecting `> 0` like
        // its five siblings and measured ZERO. The zero is correct and already settled: L4a
        // replaced the two inline valuation expressions with the shared `valueOutput`/
        // `applyValuation` pair over ONE `resolveInformationalBasis` decision per pass (§6 row 11,
        // "explicit basis/form identity, invalidation and withhold-on-failure"). The informational
        // surface therefore carries no twin for L6 to retire.
        //
        // NOT SUPERSEDED BY L6 — this is a STANDING REGRESSION GUARD, and it is the one arm whose
        // assertion is identical before and after the removal.
        //
        // ⚠ WHY THE PREMISE IS A LIVE AMOUNT AND NOT `toolParameters.size`. `valueOutput` returns
        // the WITHHELD triple — not zero — for any form with no `canonicalPart`, and
        // `resolveInformationalBasis` can decline outright. Either way the entries still exist, so
        // a size assertion would let "valuation never ran" masquerade as "valuation ran without
        // legacy". The zero below means something only because the valuation is proven to have
        // produced a real amount on the modern basis. The recorder's ability to observe a call is
        // established independently by the five arms above and by the positive control below, so
        // this absence is the instrument reporting, not the instrument failing.
        const f = await modernFixture()
        assertModernSelection(f)
        // The basis id is `decision.counterId` — `bodyCounterId`'s [profileId, algorithmRevision,
        // assetId] triple, NOT a bare profile id (`informational-basis.ts` `basisIdentityOf`).
        // Pinned POSITIVELY against the modern counter rather than merely `notEqual` to legacy: a
        // format mismatch would make an inequality pass vacuously, whereas this equality fails.
        const modernBasisId = bodyCounterId(activeOrdinaryCounter(f.state))
        // THE CURRENT REQUEST, and it is load-bearing rather than decoration. `productionFixture`
        // models the apply paths, which do not need one, so it leaves `modelLimitsFor` null — and
        // A4's shared basis decision then reports `unavailable (noCurrentRequest)` and withholds
        // EVERY informational amount. Measured: without this line the premise below fails, which
        // is the whole reason it is asserted. Same identity the epoch was built from, so the
        // request/reading relation resolves and matches; it manufactures no agreement production
        // lacks (`tests/ordinary-epoch-fixture.ts`, `createTestSessionState` docblock).
        f.state.modelLimitsFor = { ...IDENTITY }

        const calls = recordLegacyCalls(f.state)
        syncToolCache(f.state, f.config, f.logger, f.raw, new Set())

        const valued = [...f.state.toolParameters.values()].filter(
            (entry: any) => typeof entry.tokenCount === "number" && entry.tokenBasisId,
        )
        assert.ok(
            valued.length > 0,
            "PREMISE: the sync produced at least one LIVE informational amount — not the withheld triple",
        )
        assert.ok(
            valued.every((entry: any) => entry.tokenBasisId === modernBasisId),
            `PREMISE: every live amount is denominated in the selected modern basis (${modernBasisId})`,
        )
        assert.equal(
            calls(),
            0,
            "informational valuation is single-basis since L4a and must stay so — a second pass here would reintroduce the twin on a surface L6 does not otherwise touch",
        )
    })

    it("INSTRUMENT CALIBRATION: the SAME informational path does invoke legacy when legacy is the selected basis", async () => {
        // THE CONFUSABLE POSITIVE FOR THE ZERO ABOVE. The informational arm is this file's only
        // NEGATIVE claim, and a negative is bounded by whether its instrument could have reported
        // a positive through the same path. The five sibling arms prove the recorder observes
        // calls, but they drive different producers — none of them proves that `syncToolCache`'s
        // valuation is reachable by the recorder at all. If `valueOutput` captured a counter
        // before the swap, the zero above would be an artifact and would read as success after
        // L6's removal, when it is the assertion carrying the whole claim for this surface.
        //
        // Identical path, identical fixture, identical helper — one variable changed: the selected
        // basis. It must return the opposite answer.
        const f = await modernFixture()
        f.state.modelLimitsFor = { ...IDENTITY }
        f.state.ordinaryCounterEpoch = null
        const legacyBasisId = bodyCounterId(f.state.ordinaryCounters.legacy)

        const calls = recordLegacyCalls(f.state)
        syncToolCache(f.state, f.config, f.logger, f.raw, new Set())

        const valued = [...f.state.toolParameters.values()].filter(
            (entry: any) => typeof entry.tokenCount === "number" && entry.tokenBasisId,
        )
        assert.ok(
            valued.length > 0,
            "PREMISE: this arm produced live amounts too, so it differs from the arm above only in basis",
        )
        assert.ok(
            valued.every((entry: any) => entry.tokenBasisId === legacyBasisId),
            "PREMISE: with no accepted epoch the informational basis IS the declared legacy fallback",
        )
        assert.ok(
            calls() > 0,
            "the recorder CAN observe this path — so the zero in the arm above is a real absence, not a blind instrument",
        )
    })

    it("POSITIVE CONTROL: a genuine legacy route MUST invoke the legacy counter — and still must after L6", async () => {
        // THE CONTROL THAT MAKES EVERY ZERO ABOVE MEAN SOMETHING. CP §10.3: "A true legacy route
        // must invoke legacy." Without it, L6's removal could be satisfied by an instrument that
        // cannot observe a call at all — the self-referential-control failure mode SAMS
        // `context-management:1048` technique 2 records, where a control passes while proving
        // nothing.
        //
        // NOT SUPERSEDED BY L6. The Claude-2 COUNTER is not retired: it remains the declared
        // ordinary fallback for unqualified routes (CP §3 EP-2, "keep old-count continuity and
        // unsupported-model fallback separate from historical readability"). A session whose
        // SELECTED counter is Claude-2 counts ONCE, in Claude-2, through the same session-bound
        // marking path as any other profile — which is what this case pins.
        const f = await modernFixture()
        f.state.ordinaryCounterEpoch = null
        const calls = recordLegacyCalls(f.state)
        assert.equal(
            activeOrdinaryCounter(f.state).profileId,
            f.state.ordinaryCounters.legacy.profileId,
            "PREMISE: with no accepted epoch the selected counter IS the declared legacy fallback",
        )
        const counted = countBody(activeOrdinaryCounter(f.state), "a body this route must count")
        assert.ok(counted > 0, "PREMISE: the route produced a real count")
        assert.equal(
            calls(),
            1,
            "a genuine legacy route counts through legacy exactly once — never zero, never twice",
        )
    })
})
