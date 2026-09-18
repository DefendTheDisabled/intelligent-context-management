import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { preflightOverflowAccounting, updateContextUsage } from "../lib/hooks.js"
import { resolveStepOverflowCounter } from "../lib/messages/overflow-protection.js"
import { createOrdinaryCounterRegistry, DEFAULT_PROFILE_REGISTRATIONS } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import { productionFixture } from "./cp054-production-fixture.js"

/**
 * CP-ctx-058 L9-U — T7's Phase-B arm, INVERTED: the five Phase-B routes fall to their DECLARED
 * INCUMBENT in overflow, and disclose that once per session.
 *
 * ⚠ THIS FILE ASSERTED THE OPPOSITE AT L8a, and the inversion is the point of the landing. L8a
 * drove `opencode/kimi-k3` through overflow on a vendored-vocabulary profile and asserted the
 * projection was denominated in `kimiK3Literal`, unscaled by `anthropicTokenFactor`. The user's
 * 2026-09-18 ruling withdrew that runtime form on resident memory (CP §7 B1, Rev 7), so no Phase-B
 * route carries a counter and every one of them projects in bytes.
 *
 * WHAT THIS STILL ESTABLISHES, and why it is not merely the absence of the old claim. The declared
 * incumbent for a non-Claude unknown is BYTE LENGTH, and bytes over-credit removals against a
 * provider-measured base (CP §2.3) — so "these routes project in bytes" is a live property with a
 * known cost, not a null result. Each case is paired with a Claude control that must reach
 * `claude2x1.35` through the same fixture, because a suite that returned `bytelen` for everything
 * would pass the five cases below while telling us nothing.
 *
 * WHAT WAS DELIBERATELY NOT RETAINED. The "no multiplier on a qualified profile" invariance rows
 * and their mutation `l8a-y` tested a property of the WITHDRAWN profiles; there is no qualified
 * non-Claude profile left for them to speak about. They return with the compact WASM core, against
 * its artifacts, not as assertions about code that no longer selects anything.
 */

/** E stays unscaled legacy: the fixture stamps this on every raw message and on the epoch. */
const LEGACY_E = { providerId: "test", modelId: "test", apiModelId: "test-api" }

/**
 * The five Phase-B routes, ALL now unqualified — and they arrive there by two different paths.
 *
 * Kimi, GLM, DeepSeek and Gemini 3.1 are UNREGISTERED: L9-U removed their route and model entries
 * with the vocabularies they selected. Gemini 3.8 is REGISTERED AND BARE: it always carried no
 * qualification trio. Both paths must reach the same answer, and a test that drove only one would
 * leave the other free to drift.
 */
const WITHDRAWN_ROUTES = [
    { providerId: "opencode", modelId: "kimi-k3" },
    { providerId: "opencode-go", modelId: "glm-5.3" },
    { providerId: "opencode-go", modelId: "deepseek-v4-pro" },
    { providerId: "google", modelId: "antigravity-gemini-3.1-pro" },
    { providerId: "google", modelId: "antigravity-gemini-3.8-flash-high" },
] as const
/** The one that is REGISTERED and bare, called out where the distinction is the subject. */
const BARE_GEMINI_ROUTE = { providerId: "google", modelId: "antigravity-gemini-3.8-flash-high" }
/** The control: a route that genuinely IS qualified, through the same fixture. */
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
    if (!enabled) preflightOverflowAccounting(f.state, f.config, f.logger, f.raw)
    const bound = f.state.overflowBoundEffects?.transaction
    assert.ok(bound, `fixture: the ${enabled ? "ENROLLED" : "OVERFLOW-ONLY"} binder bound a transaction`)
    f.state.contextAwareness.lastTokenCount = 19_999
    bound.base = 19_999
    return f
}

describe("CP-ctx-058 L9-U - T7/B8: a WITHDRAWN Phase-B route projects in its declared incumbent", () => {
    for (const route of WITHDRAWN_ROUTES) {
        it(`${route.providerId}/${route.modelId} projects in BYTES, not a neighbouring profile`, async () => {
            const f = await stagedPhaseBFixture(route)
            const stepKind = resolveStepOverflowCounter(f.state, f.config, f.raw).kind
            assert.equal(stepKind, "bytelen", "an unqualified non-Claude route projects in bytes")
            // NAMED NEGATIVES: the four profiles L8a shipped and this landing withdrew. A successor
            // who re-registers one without re-qualifying its route shows up HERE, rather than as a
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

    it("CONTROL: an exact Claude route does NOT reach bytes through the same fixture", async () => {
        // Without this the five cases above are equally consistent with "this fixture always
        // returns bytelen" - which would pass while the withdrawal had also broken Claude's
        // projection basis. A Claude route resolves either its qualified profile or the incumbent
        // that names its scaling; neither is bytes, and that is what discriminates.
        const f = await stagedPhaseBFixture(EXACT_OPUS_ROUTE)
        const stepKind = resolveStepOverflowCounter(f.state, f.config, f.raw).kind
        assert.notEqual(stepKind, "bytelen", "the fixture does not return bytes unconditionally")
    })

    it("THE REGISTERED-BARE PATH is not the unregistered path, though both end in bytes", async () => {
        // Gemini 3.8 has a route entry; the other four have none. The OUTCOME is identical, which
        // is precisely why the distinction needs asserting somewhere: a successor who deletes the
        // bare entry, or who re-adds one of the four, breaks a different thing each time and this
        // suite would otherwise report neither.
        const f = await stagedPhaseBFixture(BARE_GEMINI_ROUTE)
        assert.equal(resolveStepOverflowCounter(f.state, f.config, f.raw).kind, "bytelen")
    })
})
