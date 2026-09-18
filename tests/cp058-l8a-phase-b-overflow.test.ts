import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    updateContextUsage,
    applyQueueOnOverflowPreflight,
    preflightOverflowAccounting,
} from "../lib/hooks.js"
import {
    projectionBindInputsFor,
    valueStagedQueueInProjectionCurrency,
} from "../lib/tools/projection-queue-valuation.js"
import { resolveStepOverflowCounter } from "../lib/messages/overflow-protection.js"
import { createOrdinaryCounterRegistry, DEFAULT_PROFILE_REGISTRATIONS } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import { productionFixture } from "./cp054-production-fixture.js"

/**
 * CP-ctx-058 L8a — T7's Phase-B arm: a QUALIFIED route denominates the projection in its OWN
 * arithmetic, with NO multiplier, and a BARE route falls to its declared incumbent.
 *
 * WHAT WAS MISSING. The B8 outcome matrix in `cp058-l5b-ii-b-projection-valuation.test.ts` drives
 * three P currencies — `bytelen`, `claude2x1.35` and `o200k` — and every one of them is either an
 * incumbent kind or a scaled Claude count. No row had ever driven a VENDORED-VOCABULARY profile
 * through overflow, so nothing established that a Phase-B route's projection spends the Phase-B
 * counter rather than degrading to bytes. Measured before writing: `kimi-k3`/`kimiK3Literal` appears
 * in no overflow or projection suite at all.
 *
 * WHY THE `counterKind` ASSERTION CARRIES THE "NO MULTIPLIER" CLAIM, rather than a separate check
 * for the absence of a factor. `resolveTransactionCounter` reports `kind: resolved.profileId` for a
 * qualified profile (`overflow-currency.ts:649`), while an incumbent reports a kind that NAMES its
 * scaling — `claude2x1.35`. So a factor cannot be applied to a qualified profile without either
 * changing that kind or making the arithmetic disagree with the profile's own count; this suite
 * asserts both, and mutation `l8a-y` applies a factor to prove the pair is load-bearing.
 *
 * ⚠ THE PREMISE IS ALSO THE TRAP-GUARD. An unprepared engine yields `engine-not-prepared` and a
 * truthful declared fallback — which for this route is `bytelen`. A row that merely asserted "the
 * base moved" would therefore PASS while testing the fallback instead of the profile. Asserting the
 * `counterKind` by name is what makes the preparation real rather than assumed.
 */

/** E stays unscaled legacy: the fixture stamps this on every raw message and on the epoch. */
const LEGACY_E = { providerId: "test", modelId: "test", apiModelId: "test-api" }

/** The qualified Phase-B route — a class proxy whose executable is a vendored vocabulary. */
const KIMI_ROUTE = { providerId: "opencode", modelId: "kimi-k3" }
/** The BARE route: registered, corroboration null, no qualification trio. */
const BARE_GEMINI_ROUTE = { providerId: "google", modelId: "antigravity-gemini-3.8-flash-high" }

async function preparedRegistry(route: { providerId: string; modelId: string }) {
    const registry = await createOrdinaryCounterRegistry({
        legacyCounter: LEGACY_BODY_COUNTER,
        logger: { warn: () => {} },
        // The REAL loaders on the REAL vendored assets. A stub would make "the Kimi counter
        // denominated it" a claim about the stub's arithmetic.
        profiles: DEFAULT_PROFILE_REGISTRATIONS,
    })
    await registry.prepareFor({ ...route, apiModelId: route.modelId })
    return registry
}

/**
 * A fixture that binds a transaction and genuinely triggers overflow with a queue staged.
 *
 * Mirrors `stagedOverflowFixture` in the projection-valuation suite rather than importing it:
 * importing a `.test.ts` re-registers its suites. ORDER MATTERS — bind first, then seed, because
 * `updateContextUsage` recomputes `lastTokenCount` from the actual messages.
 */
async function stagedPhaseBFixture(
    outgoing: { providerId: string; modelId: string },
    enabled = true,
    factor = 1,
    /**
     * The SESSION's own identity — E. Defaults to an unregistered route so E stays unscaled legacy
     * and P != E; the disclosure suite overrides it, because that arm is about the basis the
     * session is counted with rather than about the route it is sending to.
     */
    identity: { providerId: string; modelId: string } = LEGACY_E,
) {
    const f = productionFixture({
        identity: { ...identity, apiModelId: (identity as any).apiModelId ?? identity.modelId } as any,
        ordinaryCounters: (await preparedRegistry(outgoing)) as any,
    })
    ;(f.config as any).contextAwareness.enabled = enabled
    // THE OUTGOING ROUTE MOVES IN TWO PLACES, and the first attempt at this fixture moved only one.
    //
    //  (1) `state.modelLimitsFor` — what `outgoingRequestProfile` (`hooks.ts:1391`) resolves through
    //      `resolvePreferred` to decide Q. THIS is what makes a Phase-B route qualify; without it Q
    //      is null and the transaction falls to the declared incumbent.
    //  (2) the last user message's route — what `resolveOverflowCounterIdentity` reads
    //      (`overflow-protection.ts:615`) for the projection IDENTITY.
    //
    // Setting only (2) produced `bytelen` and the row's own premise caught it. Both are set here,
    // and E stays on `LEGACY_E` because the epoch comes from the fixture identity, not from either
    // of these — which is exactly the cross-model separation that makes P != E real.
    ;(f.state as any).modelLimitsFor = {
        providerId: outgoing.providerId,
        modelId: outgoing.modelId,
        apiModelId: outgoing.modelId,
    }
    const lastUser = [...f.raw].reverse().find((m: any) => m.info.role === "user")
    assert.ok(lastUser, "fixture: a user message carries the outgoing route")
    Object.assign(lastUser.info as any, {
        providerID: outgoing.providerId,
        modelID: outgoing.modelId,
        model: { providerID: outgoing.providerId, modelID: outgoing.modelId },
    })
    ;(f.config as any).contextAwareness.overflowProtection.anthropicTokenFactor = factor
    const staged: any = await f.compress([f.outputRef("keepAA")])
    assert.ok(!staged?.isError, `fixture: compress staged (${JSON.stringify(staged)?.slice(0, 160)})`)
    assert.equal(f.state.stagedOps.length, 1, "fixture: exactly one queued operation")
    updateContextUsage(f.state, f.config, f.logger, f.raw, new Set(), false)
    // TWO BINDERS, gated from opposite sides of the same flag, and exactly one binds.
    if (!enabled) preflightOverflowAccounting(f.state, f.config, f.logger, f.raw)
    const bound = f.state.overflowBoundEffects?.transaction
    assert.ok(bound, `fixture: the ${enabled ? "ENROLLED" : "OVERFLOW-ONLY"} binder bound a transaction`)
    f.state.contextAwareness.lastTokenCount = 19_999
    bound.base = 19_999
    return f
}

describe("CP-ctx-058 L8a — T7/B8: a QUALIFIED Phase-B route denominates P in its own arithmetic", () => {
    for (const enabled of [true, false]) {
        const binder = enabled ? "ENROLLED" : "OVERFLOW-ONLY"
        it(`${binder} binder: P is the Kimi profile, unscaled, and the base moves by the P figure`, async () => {
            const f = await stagedPhaseBFixture(KIMI_ROUTE, enabled)
            const tx = f.state.overflowBoundEffects!.transaction!
            // ⚠ THE TWO BINDERS REACH THE SAME PROFILE BY DIFFERENT §5.2 ROWS, and that was
            // MEASURED before it was asserted. The enrolled binder observes a provider reading, so
            // `measuredBase` is true and the profile arrives as Q — the outgoing route's
            // (`hooks.ts:1579-1589`). The overflow-only binder runs when ordinary awareness is off
            // and takes the epoch row instead. Asserting `provider-measured` for BOTH was this
            // suite's first expectation and it was simply wrong about the overflow-only path.
            //
            // What matters for Phase B is the same on both, and is what the rest of the row pins:
            // the profile that denominates P is the vendored-vocabulary one, not a fallback.
            assert.equal(
                tx.origin,
                enabled ? "provider-measured" : "ordinary-epoch",
                `${binder}: the row this binder takes`,
            )
            assert.equal(tx.currency.profile?.profileId, "kimiK3Literal", "P is the Kimi profile")
            assert.equal(tx.requiresPValuation, true, "PREMISE: P != E")
            const baseBefore = tx.base
            assert.ok(baseBefore !== null, "fixture carries a base")

            // PREMISE AND TRAP-GUARD: the profile id, not `bytelen`, and no `x<factor>` in it.
            const stepKind = resolveStepOverflowCounter(f.state, f.config, f.raw).kind
            assert.equal(stepKind, "kimiK3Literal", "PREMISE: the step resolved the Kimi profile")
            assert.doesNotMatch(stepKind, /x\d/, "a qualified profile's kind carries NO scaling factor")

            const valued = valueStagedQueueInProjectionCurrency({
                state: f.state,
                config: f.config,
                logger: f.logger,
                messages: f.raw,
                compressionOmittedMessageIds: new Set<string>(),
                bind: projectionBindInputsFor(f.state, f.config, f.raw),
            })
            assert.equal(valued.counterKind, "kimiK3Literal", "the queue was valued in the Kimi profile")

            const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
            assert.ok(applied, "the queue installs")
            assert.equal(f.state.stagedOps.length, 0, "the queue was consumed")
            assert.ok(valued.preAnchorDelta !== 0, "PREMISE: the P figure is non-zero")
            assert.notEqual(
                valued.preAnchorDelta,
                applied.preAnchorDelta,
                "PREMISE: P and E differ, so the base can match only one",
            )
            assert.equal(
                tx.base,
                Math.max(0, baseBefore - valued.preAnchorDelta),
                "the base moved by the P figure",
            )
            console.log(
                `[B8 outcome | ${binder}] kimiK3Literal: P=${valued.preAnchorDelta} ` +
                    `E=${applied.preAnchorDelta} Ptotal=${valued.totalDelta} Ppost=${valued.postAnchorDelta}`,
            )
        })
    }

    it("NO MULTIPLIER, tested as INVARIANCE: `anthropicTokenFactor` does not reach a qualified profile", async () => {
        // ⚠ WHY THIS ARM EXISTS AT ALL. Every other row here pins `factor = 1`, where applying a
        // multiplier would be arithmetically inert — so none of them can fail if the factor DID
        // reach a qualified profile. "No multiplier" is only testable as invariance under a
        // non-unit factor, which is what this measures: the same route, the same queue, 1 vs 1.35.
        //
        // The factor is real on the incumbent path — the B8 matrix's `claude2x1.35` cell turns on
        // it — so this is not asserting that the config key is dead; it is asserting the boundary.
        const atOne = await stagedPhaseBFixture(KIMI_ROUTE, true, 1)
        const atFactor = await stagedPhaseBFixture(KIMI_ROUTE, true, 1.35)
        for (const [name, f] of [["1", atOne], ["1.35", atFactor]] as const) {
            assert.equal(
                resolveStepOverflowCounter(f.state, f.config, f.raw).kind,
                "kimiK3Literal",
                `factor ${name}: PREMISE — still the qualified profile`,
            )
        }
        const value = (f: any) =>
            valueStagedQueueInProjectionCurrency({
                state: f.state,
                config: f.config,
                logger: f.logger,
                messages: f.raw,
                compressionOmittedMessageIds: new Set<string>(),
                bind: projectionBindInputsFor(f.state, f.config, f.raw),
            }).preAnchorDelta
        const pAtOne = value(atOne)
        assert.ok(pAtOne !== 0, "PREMISE: a non-zero P, or invariance is vacuous")
        assert.equal(value(atFactor), pAtOne, "a qualified profile's P is UNSCALED by the factor")
    })

    it("BARE ROUTE CONTROL: an unqualified route falls to its DECLARED INCUMBENT, which is bytes", async () => {
        // The confusable case. Gemini 3.8 is REGISTERED — it is not an unknown string — but it
        // carries no qualification trio, so the route declares an incumbent instead. For a
        // non-Claude route that incumbent is byte length. If this said `kimiK3Literal`, the suite
        // above would be measuring registration rather than qualification.
        const f = await stagedPhaseBFixture(BARE_GEMINI_ROUTE)
        const stepKind = resolveStepOverflowCounter(f.state, f.config, f.raw).kind
        assert.equal(stepKind, "bytelen", "a bare route projects in its declared incumbent")
        assert.notEqual(stepKind, "kimiK3Literal", "and emphatically not a neighbouring route's profile")
    })
})

/**
 * ⚠ NOT DONE HERE, AND NAMED RATHER THAN FAKED — the first-use disclosure on a Phase-B route.
 *
 * The brief also asks that the disclosure name the proxy exactly once per (session, model, status)
 * and stay quiet on the second transform. That arm is NOT in this suite, because the attempt
 * measured something I could not yet explain and a green assertion would have been invented rather
 * than earned. What IS established, by direct measurement (diagnostic run 2026-09-17, since deleted):
 *
 *   - `resolveInformationalBasis(state)` on a Kimi-identity session DOES resolve the proxy:
 *     `classProxyId = "hosted-open-weight-offline-conformance"`, counter id
 *     `["kimiK3Literal","kimi-k3-tiktoken-1.0.22-raw-literal-r1","vocabulary-sha256:cee3634…"]`.
 *   - `noticeStatusFor(...)` on that value returned `"unqualified"`, NOT `"unconfirmed-class-proxy"`,
 *     and `basis.admission` read `undefined` — which says the value it was handed is not the shape
 *     it reads. `noticeStatusFor` takes an `OrdinaryCounterSelection` (`basis-notice.ts:90`);
 *     `resolveInformationalBasis` returns a `CounterDecision`. The two are not the same object.
 *   - With that mismatch upstream, the ledger recorded nothing and both drains were empty, so the
 *     "quiet on the second transform" half could not be distinguished from "never spoke at all" —
 *     the precise degeneracy this portfolio's premise assertions exist to refuse.
 *
 * NEXT STEP for whoever closes it: drive the disclosure through the producer that supplies a real
 * `OrdinaryCounterSelection` rather than through `resolveInformationalBasis`, then assert the
 * once-per-key property against `keyOf(ownerSessionId, modelLabel, status)` (`basis-notice.ts:107`),
 * which is already exactly the (session, model, status) triple the brief names. The vocabulary
 * prohibition and the two proxy levels' sentences are ALREADY pinned by
 * `cp058-l8a-basis-text.test.ts` and `cp058-l4b-notices-and-gates.test.ts:780`, so what remains is
 * the ledger's once-only behaviour on a Phase-B route specifically.
 */
