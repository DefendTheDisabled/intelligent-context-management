import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { updateContextUsage } from "../lib/hooks.js"
import { resolveStepOverflowCounter } from "../lib/messages/overflow-protection.js"
import { createOrdinaryCounterRegistry, DEFAULT_PROFILE_REGISTRATIONS } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import { productionFixture } from "./cp054-production-fixture.js"

/**
 * CP-ctx-058 B-L6 — T7's Phase-B arm, INVERTED A SECOND TIME: the four MEASURED hosted routes
 * project in their own compact profile; the unmeasured one still falls to its declared incumbent.
 *
 * ⚠ THIS FILE HAS NOW ASSERTED THREE POSITIONS, and the sequence is the evidence story rather than
 * churn. L8a drove `opencode/kimi-k3` through overflow on a vendored-vocabulary profile and
 * asserted the projection was denominated in `kimiK3Literal`. The user's 2026-09-18 ruling
 * withdrew that runtime form on resident memory (CP §7 B1, Rev 7), so L9-U asserted that every
 * Phase-B route projects in bytes. B-L6 measured hosted-route parity per route and promoted four
 * of them, so those four project in their own compact table again — but on a different KIND of
 * evidence than L8a's, which was offline conformance and could never establish what a gateway
 * serves.
 *
 * ⚠ AND THIS IS WHERE THE PROMOTION REACHES FURTHEST. Overflow projection is the consumer that
 * counts TOOL BODIES, so this suite pins the behaviour that rested hardest on the half of the
 * position bound the B-L6 campaign did not measure.
 *
 * ⚠ THAT HALF IS NO LONGER UNMEASURED — corrected at the Phase-B merge, and the correction cuts
 * both ways. This paragraph read "whether a backend transforms TOOL BODIES is unmeasured on these
 * transports." B-L6d measured exactly that, on the four routes a ROSTER AGENT ACTUALLY RUNS, and
 * the result is not uniform:
 *
 *   * `opencode/kimi-k3` CONFIRMED H1 — frames {296}×10, spread 0 — so its tool-result bound is
 *     RETIRED. It is the one row in the table below with its own tool-result lane.
 *   * `opencode-go/deepseek-v4.1-flash` (spread 1) and `opencode-go/glm-5.3-flash` (spread 1) also
 *     confirmed. Neither is a row here: this table holds their BASE routes.
 *   * `google/antigravity-gemini-3.8-flash-high` did NOT confirm, and the row below is therefore
 *     the one to read carefully. The Antigravity transport STRIPS CARRIAGE RETURNS from a
 *     tool-result body, so ICM over-counts a CR-bearing tool output on that route by the CR count
 *     (`known-limitation: google-antigravity-gemini-3-8-flash-high-tool-result-cr-stripped`).
 *     Conservative for overflow ENTRY — it fires early — and unsafe for removal CREDIT.
 *
 * WHAT STAYS BOUND, stated rather than left to be inferred from the list above. `opencode-go/glm-5.3`
 * and `opencode-go/deepseek-v4-pro` — two of the four rows below — carry the tool-result bound
 * WHOLE, because no roster agent runs them and EP-4 forbids inheriting the Flash sibling's lane
 * even though it binds the same packed table. And the NON-FINAL-USER position is unmeasured on
 * every route, on both sides of this file.
 *
 * The trade this suite records is unchanged: bytes over-credit removals against a provider-measured
 * base (CP §2.3), and no plausible body transformation is larger than the error an exact tokenizer
 * retires. The Gemini measurement is the first evidence that a transformation exists at all — it is
 * bounded, and it is smaller than that error. A row here turning red is still the first place a
 * wrong answer to the bet would show.
 *
 * Each promoted row therefore asserts three things — its OWN profile, not bytes, and not a
 * SIBLING's table — and the suite keeps both a Claude control and an unmeasured-route control,
 * because a fixture that answered from the outgoing route unconditionally would pass the promoted
 * rows while telling us nothing.
 *
 * WHAT IS STILL NOT RETAINED. The "no multiplier on a qualified profile" invariance rows and their
 * mutation `l8a-y` tested a property of the WITHDRAWN vendored profiles. The compact-core tables
 * are minted under new profile ids, so those rows return against the compact artifacts when that
 * property is re-established for them, not by inheriting an assertion about code that no longer
 * ships.
 */

/** E stays unscaled legacy: the fixture stamps this on every raw message and on the epoch. */
const LEGACY_E = { providerId: "test", modelId: "test", apiModelId: "test-api" }

/**
 * The four routes B-L6 MEASURED, each with the profile its own campaign qualified.
 *
 * The projection basis is named per route rather than derived, because the failure this table
 * exists to catch is a route bound to a NEIGHBOURING profile — a wrong confident number, which is
 * worse than the declared fallback because the fallback is legible as an estimate.
 */
const MEASURED_ROUTES = [
    { providerId: "opencode", modelId: "kimi-k3", projectsIn: "kimiK3Compact" },
    { providerId: "opencode-go", modelId: "glm-5.3", projectsIn: "glm53Compact" },
    { providerId: "opencode-go", modelId: "deepseek-v4-pro", projectsIn: "deepseekV4ProCompact" },
    {
        providerId: "google",
        modelId: "antigravity-gemini-3.8-flash-high",
        projectsIn: "gemma4E4bItCompact",
    },
] as const
/** Every shipped compact profile, so a row can assert it did NOT reach a sibling's table. */
const ALL_COMPACT = MEASURED_ROUTES.map((r) => r.projectsIn)
/**
 * The Phase-B route B-L6 did NOT measure, and the one that keeps `bytelen` a live answer.
 *
 * Gemini 3.1 Pro was withdrawn at L9-U and was never a hosted-parity subject: the campaign
 * measured the 3.8 tier actually in use. It is the same provider and the same model family as a
 * promoted route, which is what makes it the right negative — EP-4 forbids inheriting a sibling's
 * evidence, and this is where that refusal shows up in the overflow path.
 */
const UNMEASURED_ROUTE = { providerId: "google", modelId: "antigravity-gemini-3.1-pro" }
/** The measured Gemini tier, called out where the registered/unregistered contrast is the subject. */
const MEASURED_GEMINI_ROUTE = { providerId: "google", modelId: "antigravity-gemini-3.8-flash-high" }
/** The control: a Claude route, qualified by a different step, through the same fixture. */
const EXACT_OPUS_ROUTE = { providerId: "anthropic", modelId: "claude-opus-5" }

async function preparedRegistry(route: { providerId: string; modelId: string }) {
    const registry = await createOrdinaryCounterRegistry({
        legacyCounter: LEGACY_BODY_COUNTER,
        logger: { warn: () => {} },
        // THE REAL REGISTRATION TABLE, and it matters as much INVERTED as it did before. At L8a a
        // stub would have made "the Kimi counter denominated it" a claim about the stub; now a stub
        // would make "this route reaches BYTES" a claim about a table that simply never held the
        // profile. Driving the shipped registrations is what makes the absence the product's.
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
    // 3.x has one binder (host/v2/accounting.ts forces awareness on), and no caller passes
    // enabled=false since v1's overflow-only arms retired (necessity recheck N2).
    const bound = f.state.overflowBoundEffects?.transaction
    assert.ok(bound, `fixture: the ${enabled ? "ENROLLED" : "OVERFLOW-ONLY"} binder bound a transaction`)
    f.state.contextAwareness.lastTokenCount = 19_999
    bound.base = 19_999
    return f
}

describe("CP-ctx-058 B-L6 - T7/B8: a MEASURED hosted route projects in its OWN profile", () => {
    for (const route of MEASURED_ROUTES) {
        it(`${route.providerId}/${route.modelId} projects in ${route.projectsIn}, not bytes and not a neighbour`, async () => {
            const f = await stagedPhaseBFixture(route)
            const stepKind = resolveStepOverflowCounter(f.state, f.config, f.raw).kind
            assert.equal(
                stepKind,
                route.projectsIn,
                "a measured hosted route projects in the profile its own campaign qualified",
            )
            // BYTES IS NOW THE NEGATIVE, and naming it keeps the inversion legible: this is the
            // answer the route gave before promotion, so a regression that drops the route
            // qualification lands exactly here.
            assert.notEqual(stepKind, "bytelen", "a measured route no longer over-projects in bytes")
            // NO NEIGHBOURING TABLE. Four vocabularies sit on four dependencies behind one engine,
            // so a mis-bound route produces a confident number from the wrong table rather than an
            // error — which nothing else in this file would notice.
            for (const sibling of ALL_COMPACT) {
                if (sibling === route.projectsIn) continue
                assert.notEqual(stepKind, sibling, `${route.modelId} must not reach ${sibling}`)
            }
            // NAMED NEGATIVES: the four profiles L8a shipped and L9-U withdrew. They are NOT the
            // profiles promoted here — those are the compact-core tables, minted under new ids —
            // so a successor who restores a vendored vocabulary shows up HERE rather than as a
            // silently different projection basis nobody is looking at.
            for (const withdrawn of [
                "kimiK3Literal",
                "glm53Literal",
                "deepseekV4ProLiteral",
                "gemma4E4bItLiteral",
            ]) {
                assert.notEqual(stepKind, withdrawn, `${withdrawn} no longer ships`)
            }
        })
    }

    it(`${UNMEASURED_ROUTE.providerId}/${UNMEASURED_ROUTE.modelId} was NOT measured and still projects in BYTES`, async () => {
        // The declared incumbent for a non-Claude unknown is BYTE LENGTH, and bytes over-credit
        // removals against a provider-measured base (CP §2.3) — so this is a live property with a
        // known cost, not a null result. Without it the four rows above would be equally
        // consistent with "this fixture qualifies every non-Claude route", which is precisely the
        // family inheritance EP-4 refuses.
        const f = await stagedPhaseBFixture(UNMEASURED_ROUTE)
        const stepKind = resolveStepOverflowCounter(f.state, f.config, f.raw).kind
        assert.equal(stepKind, "bytelen", "an unmeasured non-Claude route projects in bytes")
        for (const compact of ALL_COMPACT) {
            assert.notEqual(stepKind, compact, `an unmeasured route must not reach ${compact}`)
        }
    })

    it("CONTROL: an exact Claude route reaches neither bytes nor any compact table", async () => {
        // Claude qualifies through a DIFFERENT registry step than the four rows above, so this is
        // the arm that fails if promotion widened the route-first branch over identities it should
        // never have touched. It also keeps the whole suite honest: without it the rows above are
        // equally consistent with "this fixture answers from the outgoing route unconditionally".
        const f = await stagedPhaseBFixture(EXACT_OPUS_ROUTE)
        const stepKind = resolveStepOverflowCounter(f.state, f.config, f.raw).kind
        assert.notEqual(stepKind, "bytelen", "the fixture does not return bytes unconditionally")
        for (const compact of ALL_COMPACT) {
            assert.notEqual(stepKind, compact, `a Claude route must not reach ${compact}`)
        }
    })

    it("THE REGISTERED PATH AND THE UNREGISTERED PATH NOW DIVERGE, and that is the promotion", async () => {
        // ⚠ RE-AIMED AT B-L6. This leaf used to assert that the registered-BARE route and the
        // unregistered ones reached the SAME answer, because the distinction was invisible in the
        // outcome and needed pinning somewhere. Promotion removed the last bare route and made the
        // distinction visible, so the leaf now asserts the divergence instead of the coincidence.
        //
        // TWO GEMINI ROUTES, SAME PROVIDER, SAME FAMILY, OPPOSITE ANSWERS through one fixture. The
        // 3.8 tier was measured; 3.1 was not. A successor who drops the 3.8 registration collapses
        // them onto bytes, and one who adds a family-wide entry collapses them onto the compact
        // table — different edits, both caught here, and neither visible from either route alone.
        const measured = await stagedPhaseBFixture(MEASURED_GEMINI_ROUTE)
        const unmeasured = await stagedPhaseBFixture(UNMEASURED_ROUTE)
        const measuredKind = resolveStepOverflowCounter(measured.state, measured.config, measured.raw).kind
        const unmeasuredKind = resolveStepOverflowCounter(
            unmeasured.state,
            unmeasured.config,
            unmeasured.raw,
        ).kind
        assert.equal(measuredKind, "gemma4E4bItCompact")
        assert.equal(unmeasuredKind, "bytelen")
        assert.notEqual(measuredKind, unmeasuredKind, "the tier suffix is the whole qualification")
    })
})
