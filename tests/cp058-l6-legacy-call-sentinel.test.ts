import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { injectedModernRegistry } from "./cp058-injected-modern-registry.js"
import { setContextCount } from "../lib/state/context-count.js"
import { updateContextUsage } from "../lib/hooks.js"
import { cloneStateForValuation } from "../lib/tools/projection-queue-valuation.js"
import { prepareDegradedCommitCandidate, prepareStagedQueue, valueQueueApplication } from "../lib/state/staged-queue.js"
import { bindPreparedQueue, resolveRequestTailBoundary } from "../lib/state/bind.js"
import { createCertifiedSiblingValuer } from "../lib/messages/certified-closure-valuation.js"
import { resolveQueueCurrencyIdentity } from "../lib/messages/overflow-protection.js"
import { capturePreApplyEvidence } from "../lib/state/reset-eligibility.js"
import { measureMessageTokensFor } from "../lib/tools/compress.js"
import { projectPostInstallState } from "../lib/tools/execute.js"
import {
    activeOrdinaryCounter,
    bodyCounterId,
    countBody,
    resolveEpochBodyCounter,
} from "../lib/state/ordinary-accounting.js"
import { buildOrdinaryCounterEpoch } from "../lib/state/ordinary-counter-epoch.js"
import { refreshToolEntryAmount, syncToolCache } from "../lib/state/tool-cache.js"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"
import { resolveInformationalBasis } from "../lib/messages/informational-basis.js"

/** Cost fix D2b: the sync caches outputs unvalued; the informational amount is valued on demand
 * (promote's size field) through the same shared rule. This drives both steps over every entry. */
function syncAndValue(state: any, config: any, logger: any, raw: any[]) {
    syncToolCache(state, config, logger, raw, new Set())
    const active = buildManagementActiveView(state, raw, [...state.toolParameters.keys()])
    const decision = resolveInformationalBasis(state)
    for (const [callID, entry] of state.toolParameters) refreshToolEntryAmount(entry, decision, active.get(callID))
}
import { armPostManagementBaseline } from "../lib/state/post-management-baseline.js"
import { LEGACY_BODY_PROFILE_ID } from "../lib/accounting/legacy-body-counter.js"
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
 * behaviour: `bodyCounterId(legacy)` and every descriptor-equality check must keep naming the same
 * arithmetic, or a guard would reject the state for a reason this instrument introduced rather
 * than for one the code has. (This note used to cite a `legacyCounterId` witness alongside
 * `bodyCounterId`; that member was removed later in the L6 fixes round as write-only dead code.)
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
 *
 * ⚠ L6 FIXES / AUDIT F-1 — IT NOW COVERS THE DESCRIPTOR ROUTE TOO, and the reason is a measured
 * blind spot rather than symmetry for its own sake. The L6b form replaced `registry.legacy` ONLY,
 * exactly as `recordLegacyCalls` does, so it shared that recorder's measured blind spot: a producer
 * reaching Claude-2 arithmetic through `resolveDescriptor(legacy descriptor)` — `ordinary-accounting.ts:249`
 * and `overflow-currency.ts:623` — passed straight through it. `recordLegacyArithmetic` below was
 * written because that gap produced a confident ZERO on a route that was demonstrably counting;
 * the THROWING form inherited the same gap and nothing said so. It is now wrapped the same way,
 * so the four producer leaves are absences over BOTH registry routes rather than over one.
 *
 * `countBatch` also returns `number`, not `number[]` (`OrdinaryBodyCounter`). The old declaration
 * typechecked only because the assignment target is `any`; a throwing body never returns, so the
 * error was inert — but an untrue signature in an instrument is the kind of thing a later reader
 * reasons from.
 *
 * ⚠ WHAT IT STILL CANNOT SEE, STATED RATHER THAN LEFT FOR A READER TO DISCOVER. Both routes above
 * go through `state.ordinaryCounters`, which is the only thing a registry swap can reach. Claude-2
 * is ALSO reachable with no registry at all — `token-utils.ts`'s module-level `countTokens` calls
 * `countLegacyBody` directly (`:9`, `:266`) — and no instrument in this suite can observe that. It
 * is guarded instead by the source census in `cp058-claude2-reach-census.test.ts`, which is a
 * different KIND of evidence and is labelled as such in CP §11's row.
 */
function forbidLegacyCalls(state: { ordinaryCounters: any }): void {
    const registry = state.ordinaryCounters
    const inner: OrdinaryBodyCounter = registry.legacy
    const forbidding = {
        ...inner,
        count(_value: string): number {
            throw new LegacyCounterInvoked("count")
        },
        countBatch(_values: readonly string[]): number {
            throw new LegacyCounterInvoked("countBatch")
        },
    }
    // Field-by-field, for the reason `recordLegacyArithmetic` gives below: the descriptor reaching
    // `resolveDescriptor` is rebuilt from the epoch STRING, so it is never the same object as the
    // counter it names.
    const isLegacyDescriptor = (d: any) =>
        !!d &&
        d.profileId === inner.profileId &&
        d.algorithmRevision === inner.algorithmRevision &&
        d.assetId === inner.assetId
    state.ordinaryCounters = {
        ...registry,
        legacy: forbidding,
        resolveDescriptor: (d: any) =>
            isLegacyDescriptor(d) ? forbidding : registry.resolveDescriptor(d),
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

/**
 * CP-ctx-058 L6c — a recorder that also observes DESCRIPTOR-RESOLVED legacy counting.
 *
 * ⚠ THIS EXISTS BECAUSE `recordLegacyCalls` MEASURED A CONFIDENT ZERO ON A ROUTE THAT WAS
 * DEMONSTRABLY COUNTING. On the genuine legacy route the HOLD growth walk takes its counter from
 * `resolveEpochBodyCounter(state, ordinaryCurrency.epoch)` (`sync.ts:262`), and that function
 * resolves through `state.ordinaryCounters.resolveDescriptor(descriptor)` — NOT through the
 * registry's `.legacy` property, which is the only thing `recordLegacyCalls` replaces. The swap was
 * therefore invisible to the path under test, and the zero was an artifact of the instrument rather
 * than a fact about the code. It was caught because the leaf demanded a POSITIVE count; a leaf
 * asserting an absence would have passed and established nothing.
 *
 * ⚠ AND IT BOUNDS WHAT THE SIBLING LEAVES ABOVE PROVE, which is worth stating rather than leaving
 * for a reader to discover. `recordLegacyCalls` reaches a producer that reads
 * `state.ordinaryCounters.legacy` DIRECTLY — which is what the retired twin did everywhere, and
 * what `dd`/`de2`/`de3` establish reachability for. It does NOT reach a producer that resolves
 * legacy by descriptor; this recorder and the throwing form both do.
 *
 * ⚠ CORRECTED BY THE L6 AUDIT (F-1). This docblock used to bound that gap with a negative claim —
 * "on a MODERN route … every remaining legacy read in `lib/` is a direct `.legacy` read
 * (`reading-provenance.ts:289` builds the legacy epoch from `counters.legacy` itself)" — and plan
 * §7.57 finding 3 carried the same sentence. IT IS FALSE AS WRITTEN, and the audit measured the
 * consequence rather than arguing it: a restoring mutation identical to `dd` in every respect but
 * ONE — where the legacy counter comes from — killed 6 leaves through `state.ordinaryCounters` and
 * **0 of 4,352** when it reached the same arithmetic registry-externally.
 *
 * `lib/` reaches Claude-2 by THREE routes, enumerated rather than sampled:
 *
 *   1. `registry.legacy` — 7 sites (`context-observation.ts:255,881,888`; `ordinary-accounting.ts:257`;
 *      `reading-provenance.ts:289,299`; and, until the L6 fixes round removed it as write-only dead
 *      code, `overflow-protection.ts:708`). Seen by all three instruments here.
 *   2. `registry.resolveDescriptor(legacy descriptor)` — `ordinary-accounting.ts:249` and
 *      `overflow-currency.ts:623`. Seen by this recorder and, since the L6 fixes round, by
 *      `forbidLegacyCalls`. NOT seen by `recordLegacyCalls`.
 *   3. module-level `countLegacyBody`, OUTSIDE the registry entirely — `token-utils.ts:9,266`
 *      (`countTokens`) → `estimateTokensBatch:269`. **No instrument in this suite can see route 3**,
 *      and no registry swap ever could: there is no registry in the path to swap.
 *
 * So the sibling absences stand over routes 1 and 2 on this instrument's reach, and route 3 is
 * guarded by a different kind of evidence — the source census in
 * `cp058-claude2-reach-census.test.ts`, which enumerates every reach in `lib/` and fails on an
 * unsanctioned one. CP §11's row states that split rather than rounding it up to "the sentinel
 * covers it": the forward risk F-1 names is a future producer pricing a body with `countTokens` on
 * a qualified modern route, which would break §6's endpoint and leave every leaf here green.
 */
function recordLegacyArithmetic(state: { ordinaryCounters: any }): () => number {
    const registry = state.ordinaryCounters
    const inner: OrdinaryBodyCounter = registry.legacy
    let calls = 0
    const wrapped: OrdinaryBodyCounter = {
        ...inner,
        count(value: string) {
            calls++
            return inner.count(value)
        },
        countBatch(values: readonly string[]) {
            calls++
            return inner.countBatch(values)
        },
    } as OrdinaryBodyCounter
    // The identity triple `bodyCounterId` uses, compared field-by-field rather than by object
    // identity: the descriptor reaching `resolveDescriptor` is rebuilt from the epoch STRING, so it
    // is never the same object as the counter it names.
    const isLegacyDescriptor = (d: any) =>
        !!d &&
        d.profileId === inner.profileId &&
        d.algorithmRevision === inner.algorithmRevision &&
        d.assetId === inner.assetId
    state.ordinaryCounters = {
        ...registry,
        legacy: wrapped,
        resolveDescriptor: (d: any) =>
            isLegacyDescriptor(d) ? wrapped : registry.resolveDescriptor(d),
    }
    return () => calls
}

/** The held estimate a legacy HOLD carries. Distinctive, so it can be traced rather than matched. */
const HOLD_BASELINE = 15_000

/**
 * CP-ctx-058 L6c — the legacy calls ONE HOLD growth walk makes on the genuine legacy route.
 *
 * MEASURED, not predicted, then pinned. ONE — the walk batches the post-anchor bodies into a single
 * `countBatch`, and nothing else in the step reaches legacy arithmetic: the projection's own
 * counter is resolved from the overflow registry, not from the ordinary one, so a legacy-HOLD
 * transaction does not add a second observation here. Its value is not the interesting part; its
 * STABILITY is —
 * restoring mutation `de2` adds one legacy call inside `estimatePostAnchorGrowth` and moves it,
 * which is what shows the assertion discriminates rather than merely reporting that legacy was
 * reached at all. A `> 0` assertion here would survive `de2` and establish nothing about "once".
 */
const LEGACY_GROWTH_CALLS = 1

/**
 * A post-anchor assistant message in the fixture's own identity.
 *
 * The identity rewrite matters: `productionFixture` rewrites every message it authors to the
 * fixture identity, but a message appended by a test is not rewritten, and a provider/model
 * mismatch would send the currency observer down a different branch than the one under test.
 */
function postAnchorMessage(id: string, created: number, body: string) {
    const m = message(id, created, [text(`${id}-text`, body)])
    ;(m.info as any).providerID = IDENTITY.providerId
    ;(m.info as any).modelID = IDENTITY.modelId
    ;(m.info as any).model = { providerID: IDENTITY.providerId, modelID: IDENTITY.modelId }
    return m
}

/**
 * The genuine legacy route carrying a live HOLD.
 *
 * ⚠ WHY THIS ROUTE IS LEGACY, STATED EXACTLY. "No accepted epoch" is the whole of it:
 * `activeOrdinaryCounter` falls back to the declared legacy counter when
 * `ordinaryCounterEpoch === null`, and `observeReadingCurrency` then reports
 * `relation: "unestablished"` with `preserveLegacyBaseline: true` once `canPreserveLegacyBaseline`
 * admits the baseline (`reading-provenance.ts:320-324`). That admission is exactly what
 * `sync.ts:251-253` consults to let a baseline survive an unestablished currency — the mechanism
 * restoring mutation `di` breaks — and what `hooks.ts:1540-1543` reads as `heldLegacy` to give the
 * projection §5.2 row 4's unscaled P.
 *
 * Both clearings are required, not belt-and-braces: a retained epoch would make the relation
 * `same`/`refinement` instead of `unestablished`, and a retained binding sends
 * `canPreserveLegacyBaseline` down its saved-binding arm, which demands a legacy
 * `state.ordinaryCounterEpoch` this route does not have.
 */
function legacyHoldFixture() {
    const f = productionFixture({ identity: IDENTITY })
    f.state.ordinaryCounterEpoch = null
    f.state.acceptedReadingBinding = null
    f.state.ordinaryReadingIdentity = null
    assert.equal(
        activeOrdinaryCounter(f.state).profileId,
        f.state.ordinaryCounters.legacy.profileId,
        "PREMISE: with no accepted epoch the selected counter IS the declared legacy fallback",
    )
    // The REAL management-op producer — `hooks.ts:673`, `execute.ts:808` and `sweep.ts:498` are its
    // only production callers — anchored on the fixture's last assistant, which is also the message
    // carrying its provider reading. That coincidence is deliberate: it puts the selected reading
    // AT the anchor, so the HOLD is held rather than released, which is the state under test.
    armPostManagementBaseline(f.state, f.raw, HOLD_BASELINE, 60)
    assert.equal(
        f.state.contextAwareness.postManagementBaseline?.active,
        true,
        "PREMISE: the real producer armed a live baseline on the legacy route",
    )
    return f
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

    it("AUTONOMOUS TIER ZERO: the overflow queue-application chain NEVER invokes the legacy counter", async () => {
        // Producer: the v2 floor's tier zero (`host/v2/floor.ts` `projectQueue`). This is the path
        // the agent does not invoke, so it is the one a producer census by inspection is most likely
        // to miss - and it is the transport floor's own recovery tier. ICM 3.x: v1's
        // `applyQueueOnOverflowPreflight`, which this case drove, was removed from this line; the
        // floor's exact primitive chain is run below, on a valuation clone as the floor does.
        //
        // SUPERSEDED BY L6: 5.5 rows 3 and 6 - the legacy aggregates it applies
        // (`legacyPreAnchorDelta`) and the diagnostics that report them both go.
        const f = await modernFixture()
        assertModernSelection(f)
        await f.compress()

        forbidLegacyCalls(f.state)
        const local = cloneStateForValuation(f.state)
        const prepared = prepareStagedQueue(local, f.raw, f.logger, measureMessageTokensFor(local, new Set()))
        const commitBoundary = resolveRequestTailBoundary(f.raw)
        assert.ok(commitBoundary, "PREMISE: the fixture resolves a request-tail boundary")
        const valuation = { countSummaryTokens: (summary: string) => countBody(activeOrdinaryCounter(local), summary),
            valueCertifiedSiblings: createCertifiedSiblingValuer(local, f.raw) }
        const bound = bindPreparedQueue({ state: local, messages: f.raw, prepared,
            currency: resolveQueueCurrencyIdentity(local, f.config, f.raw), commitBoundary, ...valuation,
            path: "overflow-preflight", logger: f.logger })
        const ready = prepareDegradedCommitCandidate(local, prepared, bound)
        const effects = valueQueueApplication(ready, bound, valuation, f.logger)
        const evidence = capturePreApplyEvidence(local, f.config.contextAwareness.thresholds.managementPhase, "overflow")
        const projected = projectPostInstallState(local, ready, bound, Date.now(), evidence, f.config, f.raw, effects, () => {})
        assert.ok(bound, "PREMISE: the tier-zero chain bound an exact commit")
        assert.equal(projected.stagedOps.length, 0, "PREMISE: the projected install consumed the staged queue")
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

    it("LEGACY HOLD: growth is counted in legacy EXACTLY ONCE, and transport prices the held estimate UNSCALED", async () => {
        // CP-ctx-058 L6c — CP §5.6 row 1 / §5.2 row 4, the LIVE half of the legacy persisted HOLD.
        //
        // ⚠ SCOPE, STATED SO IT IS NOT OVERCLAIMED. The ADMISSION half — a sidecar written by the
        // REAL `54a33bc` writer being admitted by this build's reader, with its carry, and
        // re-persisted byte-identically — is measured in `cp058-persisted-populations.test.ts`
        // leaf (b). This leaf exercises what happens to such a HOLD once it is live: growth, and
        // the currency the transport floor prices it in. Splitting them keeps each instrument
        // simple; neither leaf claims the other's result.
        //
        // ⚠ THE THROWING FORM WOULD BE WRONG HERE, AND THAT IS THE POINT. Every sibling leaf in
        // this file asserts that the twin is NOT invoked on a modern route. This route is genuinely
        // legacy — §7.52's census records it as the one producer that must keep calling legacy, and
        // §6's endpoint is "no routine Claude-2 computation on a QUALIFIED MODERN route", not "no
        // Claude-2 computation anywhere". So the instrument is the RECORDER, and the claim is a
        // count rather than an absence.
        const f = legacyHoldFixture()
        // Distinguishable on purpose: with the factor at 1.35 an unqualified Claude route's
        // declared incumbent is `claude2x1.35`, which is NOT unscaled legacy. At a factor of 1 the
        // two spellings are numerically identical and `normalizedIncumbentIdentity` maps them
        // together (B8) — so a 1 here would make the arm below pass for the wrong reason.
        f.config.contextAwareness.overflowProtection.anthropicTokenFactor = 1.35

        const growth = postAnchorMessage("growth", 10, "new content ".repeat(60))
        // ⚠ THE DESCRIPTOR-AWARE RECORDER, AND THE REASON IS MEASURED RATHER THAN STYLISTIC. The
        // plain `recordLegacyCalls` reports ZERO here while the walk is demonstrably counting,
        // because this route's counter arrives via `resolveDescriptor` and not via `.legacy`. The
        // INSTRUMENT SCOPE leaf below drives both instruments over this identical path and measures
        // them disagreeing, so that claim is a measurement rather than an argument.
        const calls = recordLegacyArithmetic(f.state)
        updateContextUsage(f.state, f.config, f.logger, [...f.raw, growth], new Set(), false)

        // PREMISE: the step actually took the derived HOLD path. Without this a step that adopted a
        // fresh reading would walk nothing and every count below would describe a different event.
        assert.equal(
            f.state.contextAwareness.lastTokenCountProvenance,
            "derived",
            "PREMISE: the HOLD was admitted and held — this is the growth path, not a fresh reading",
        )
        assert.equal(
            f.state.contextAwareness.postManagementBaseline?.active,
            true,
            "PREMISE: the baseline is still active, so the growth walk had a HOLD to grow",
        )
        // THE COUNT. Measured, then pinned — not predicted. `de2` (one extra legacy call inside
        // `estimatePostAnchorGrowth`) is the restoring mutation that proves this number
        // discriminates: it moves it by exactly one. An assertion of `> 0` would survive `de2` and
        // would therefore establish only that legacy was reached, never that it was reached ONCE.
        assert.equal(
            calls(),
            LEGACY_GROWTH_CALLS,
            "a genuine legacy route counts its HOLD growth through legacy exactly once per walk — never twice, which is what the retired second walk did",
        )

        // ── TRANSPORT: §5.2 ROW 4's UNSCALED P ─────────────────────────────────────────────────
        const transaction = f.state.overflowBoundEffects.transaction
        assert.ok(transaction, "PREMISE: the ordinary binder bound a projection transaction")
        assert.equal(
            transaction.currency.identity,
            LEGACY_BODY_PROFILE_ID,
            "a resumed legacy HOLD is priced in its UNSCALED legacy descriptor",
        )
        assert.notEqual(
            transaction.currency.identity,
            "claude2x1.35",
            "the ×1.35 addition/removal policy is retired for this held estimate — it already IS the old value",
        )
        assert.equal(transaction.origin, "legacy-hold")

        // ⚠ THE CONFUSABLE NEGATIVE, ONE VARIABLE CHANGED: the same route, the same factor, the
        // same binder — but no HOLD. `heldLegacy` is then false, the legacy descriptor stops being
        // a qualified E and means "no qualified profile applies", and the declared incumbent IS the
        // scaled kind. Without this, an implementation that returned unscaled legacy for EVERY
        // Claude route would satisfy every assertion above.
        const noHold = legacyHoldFixture()
        noHold.config.contextAwareness.overflowProtection.anthropicTokenFactor = 1.35
        noHold.state.contextAwareness.postManagementBaseline = null
        updateContextUsage(
            noHold.state,
            noHold.config,
            noHold.logger,
            [...noHold.raw, postAnchorMessage("growth", 10, "new content ".repeat(60))],
            new Set(),
            false,
        )
        const fresh = noHold.state.overflowBoundEffects.transaction
        assert.ok(fresh, "PREMISE: the control bound a transaction too, so it differs only in the HOLD")
        assert.equal(
            fresh.currency.identity,
            "claude2x1.35",
            "CONTROL: with no HOLD the same route's declared incumbent IS the scaled kind — so the unscaled answer above is the HOLD doing work",
        )
    })

    it("INSTRUMENT SCOPE: swapping `.legacy` alone CANNOT observe a descriptor-resolved legacy count", async () => {
        // ⚠ A MEASURED BOUND ON THIS FILE'S OTHER INSTRUMENT, recorded because an unstated
        // instrument scope is how an absence comes to mean more than it should. SAMS
        // `context-management:1048` technique 8: a negative is bounded by what its signature can
        // express, and here the signature is "a producer that reads `state.ordinaryCounters.legacy`
        // directly". A producer that resolves the same arithmetic through
        // `resolveDescriptor` is outside it.
        //
        // Two instruments, ONE path, one variable. Both fixtures are the identical legacy route
        // with the identical growth; only the wrapper differs. They must disagree — and the
        // disagreement is the result, not a defect in either.
        const blind = legacyHoldFixture()
        const blindCalls = recordLegacyCalls(blind.state)
        updateContextUsage(
            blind.state,
            blind.config,
            blind.logger,
            [...blind.raw, postAnchorMessage("growth", 10, "new content ".repeat(60))],
            new Set(),
            false,
        )
        assert.equal(
            blind.state.contextAwareness.lastTokenCountProvenance,
            "derived",
            "PREMISE: the blind arm really did run the HOLD growth walk — it is not reporting zero because nothing happened",
        )

        const aware = legacyHoldFixture()
        const awareCalls = recordLegacyArithmetic(aware.state)
        updateContextUsage(
            aware.state,
            aware.config,
            aware.logger,
            [...aware.raw, postAnchorMessage("growth", 10, "new content ".repeat(60))],
            new Set(),
            false,
        )
        assert.equal(
            aware.state.contextAwareness.lastTokenCountProvenance,
            "derived",
            "PREMISE: the aware arm ran the same walk, so the two arms differ only in instrument",
        )

        assert.ok(
            awareCalls() > 0,
            "the descriptor-aware recorder DOES observe this route's legacy counting",
        )
        assert.equal(
            blindCalls(),
            0,
            "and the `.legacy`-only recorder observes NONE of it — which is exactly why an absence measured with that instrument cannot speak for a descriptor-resolved producer",
        )
    })

    it("LEGACY HOLD: a genuine strictly-post-anchor reading RELEASES it, and the release is measured", async () => {
        // CP §5.6 row 1's "freshness release", and CP §11's row requires it by name. The rule is
        // `resolvePostManagementUsage`'s R1: a reading strictly after the anchor is adopted
        // unconditionally. Driven through the real producer rather than by clearing the baseline.
        const f = legacyHoldFixture()
        assert.equal(
            f.state.contextAwareness.postManagementBaseline?.active,
            true,
            "PREMISE: a HOLD exists to release",
        )
        // A genuine provider reading, strictly after the anchor, in the same identity — the shape
        // `productionFixture` uses for its own accepted reading.
        const released = postAnchorMessage("fresh", 11, "a genuinely newer measured step")
        ;(released.info as any).tokens = {
            input: 14_000, output: 5, reasoning: 0, cache: { read: 0, write: 0 },
        }

        updateContextUsage(f.state, f.config, f.logger, [...f.raw, released], new Set(), false)

        assert.equal(
            f.state.contextAwareness.lastTokenCountProvenance,
            "measured",
            "a strictly-post-anchor reading is adopted, so the count is measured rather than derived",
        )
        assert.equal(
            f.state.contextAwareness.postManagementBaseline,
            null,
            "the HOLD is released rather than held alongside the newer reading",
        )
        assert.equal(
            f.state.contextAwareness.lastTokenCount,
            14_005,
            "the adopted base is the new reading's own raw total (input + output + cache), not the held estimate",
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

    it("INSTRUMENT CALIBRATION (throwing form, DESCRIPTOR route): the forbidding counter fires through `resolveDescriptor`, and a genuine legacy route still counts ONCE", async () => {
        // ⚠ THE SECOND HALF OF THE CALIBRATION ABOVE, added by the L6 fixes round for audit F-1.
        //
        // The leaf above establishes that the forbidding counter raises when legacy is reached as
        // `registry.legacy` — route 1. The four producer leaves now also claim an absence over
        // route 2, `registry.resolveDescriptor(legacy descriptor)`, and an absence is worth exactly
        // what its instrument's reach is worth. Before the fixes round the throwing form did not
        // wrap `resolveDescriptor` at all, so its route-2 absences were vacuous in the precise way
        // `recordLegacyArithmetic`'s docblock describes: the swap was invisible to the path under
        // test. This leaf is what stops that from silently recurring.
        //
        // ONE VARIABLE, and it is the instrument. Both arms take the identical genuine legacy
        // route, build the identical epoch, resolve the identical descriptor, and invoke the
        // resolved counter with the identical body. Only the wrapper installed on the registry
        // differs, so the two answers can only differ because of it.
        const BODY = "a body a descriptor-resolved legacy route would count"

        // ── ARM 1 — THE POSITIVE, asserted as a COUNT ───────────────────────────────────────
        // CP §10.3 discriminator 1: "A true legacy route must invoke legacy." The modern arms
        // assert silence, and silence is what a broken instrument also produces — so the positive
        // is asserted here as a number rather than inferred from the modern leaves passing.
        const recorded = legacyHoldFixture()
        const legacyEpoch = buildOrdinaryCounterEpoch(IDENTITY, recorded.state.ordinaryCounters.legacy)
        assert.ok(legacyEpoch, "PREMISE: the legacy counter yields a well-formed epoch to resolve")
        const calls = recordLegacyArithmetic(recorded.state)
        const resolvedRecorder = resolveEpochBodyCounter(recorded.state, legacyEpoch)
        assert.ok(
            resolvedRecorder,
            "PREMISE: the registry RESOLVES the legacy descriptor — route 2 exists on this fixture",
        )
        const counted = resolvedRecorder.count(BODY)
        assert.ok(counted > 0, "PREMISE: the resolved counter produced a real count, not a zero")
        assert.equal(
            calls(),
            1,
            "a descriptor-resolved legacy route counts through legacy exactly once — never zero, never twice",
        )

        // ── ARM 2 — THE THROWING FORM, SAME PATH ───────────────────────────────────────────
        // The epoch is built BEFORE the wrapper is installed, matching the after-construction
        // scoping both instruments use, and then asserted EQUAL to arm 1's: without that, the two
        // arms could be resolving different descriptors and the comparison would be void.
        const forbidden = legacyHoldFixture()
        const forbiddenEpoch = buildOrdinaryCounterEpoch(
            IDENTITY,
            forbidden.state.ordinaryCounters.legacy,
        )
        assert.equal(
            forbiddenEpoch,
            legacyEpoch,
            "PREMISE: both arms resolve the IDENTICAL descriptor — the only variable is the instrument",
        )
        forbidLegacyCalls(forbidden.state)
        const resolvedForbidder = resolveEpochBodyCounter(forbidden.state, forbiddenEpoch!)
        assert.ok(
            resolvedForbidder,
            "PREMISE: the throwing form RESOLVES the descriptor rather than refusing it — a null here would make the throw below unreachable for the wrong reason",
        )
        // Invoked DIRECTLY, for the reason the leaf above gives: `countBody` wraps any counter
        // failure into an `OrdinaryAccountingError`, so going through it would let an unrelated
        // failure inside the bracket read as this one.
        assert.throws(
            () => resolvedForbidder.count(BODY),
            (error: unknown) => error instanceof LegacyCounterInvoked,
            "the forbidding counter must raise ITS OWN named error through the DESCRIPTOR seam, not merely fail somehow",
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
        syncAndValue(f.state, f.config, f.logger, f.raw)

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
        syncAndValue(f.state, f.config, f.logger, f.raw)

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
