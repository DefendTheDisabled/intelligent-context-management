import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    createOrdinaryBodyCounter,
    type OrdinaryCounterProfileRegistration,
} from "../lib/accounting/ordinary-body-counter.js"
import {
    createOrdinaryCounterRegistry,
    DEFAULT_PROFILE_REGISTRATIONS,
} from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import { GPT_GENERATION_CLASS_POLICY_ID } from "../lib/accounting/model-registrations.js"
import { createSessionState } from "../lib/state/state.js"
import {
    createReadingProvenanceHandler,
    observeReadingCurrency,
} from "../lib/state/reading-provenance.js"
import { selectProviderReading } from "../lib/messages/sync.js"
import { decideObservationCounter } from "../lib/messages/context-observation.js"
import {
    countInformational,
    resolveInformationalBasis,
} from "../lib/messages/informational-basis.js"

/**
 * CP-ctx-058 L8a item 1 — BASIS TEXT FOR A CLASS PROXY, at the surfaces that render it.
 *
 * ⚠⚠ RESCOPED AGAIN AT L10c (2026-09-18). **NO SURFACE RENDERS BASIS TEXT ANY MORE.** The two this
 * file found — `basis-notice.ts`'s first-use sentence and `topology-surface.ts`'s `basis:` line —
 * were removed by the user's rulings at L10a and L10c respectively, the second being *"That also
 * should be removed."* Section A, which pinned the topology line's text across four leaves, is
 * therefore gone; what replaced it is recorded at the section-A marker below.
 *
 * WHAT SURVIVES IS THE PROPERTY, WHICH WAS NEVER THE LINE'S. A class-proxy count must be
 * describable by its POLICY and never by the o200k EXECUTABLE that an exact `gpt-6-astra`
 * registration also selects. That is a fact about the DECISION. Section C below still pins it at
 * the decision the three amount surfaces share, and `cp058-route-first-registry.test.ts` pins it
 * structurally at both registration levels (`:399` route-level, `:468-472` model-level, with the
 * policy roster at `:415-420` and the no-catch-all guard at `:434-440`).
 *
 * ⚠ RESCOPED AT L9-U (2026-09-18). This file was written for a MODEL-LEVEL class proxy, and its
 * subject was Gemini 3.1 Pro with Kimi K3 as the route-level equality control. The user's ruling
 * withdrew both vocabularies, so production carries no model-level proxy at all and the GPT
 * generation class is the one live class proxy left. The PROPERTY under test is unchanged — a
 * described class-proxy count names the POLICY and never the EXECUTABLE — and the withdrawn
 * identities are retained as silence controls rather than deleted, because the regression a
 * successor would introduce is re-registering one without its policy. [SUPERSEDED BY L10c: those
 * silence controls asserted against a RENDERED block, so with the line gone they would pass
 * against an empty string. They are deleted, and the registration-level guards named in the L10c
 * banner above are the stronger home for the same regression.] The model-level RENDERING
 * PATH (`registry.ts` step 2) is untouched and still covered by the field assertions in
 * `cp058-route-first-registry.test.ts`; what it has lost is a production instance, not its code.
 *
 * ============================================================================================
 * THE PREMISE THIS FILE CORRECTS BEFORE TESTING IT
 * ============================================================================================
 *
 * The brief for this landing asked that FIVE surfaces — the list/cache basis, promote,
 * `/icm context`, the topology fixed tier, and the first-use notice — render
 * `declared fallback (<classProxyId>)`. Two facts about the shipped code make that premise false
 * as written, and both are established by reading the producers rather than inferred:
 *
 *  1. ONLY TWO SURFACES RENDER A BASIS STRING AT ALL — and as of L10c, **neither does**:
 *     `topology-surface.ts:258` rendered `basis: declared fallback (<classProxyId ?? counterId>)`
 *     until L10c removed it, and `basis-notice.ts:228` rendered the first-use sentence until L10a
 *     removed that. The finding below stands as the reason the other three were never in scope,
 *     and section C still asserts their silence. The other three consume the SAME decision through
 *     `resolveInformationalBasis` in order to COUNT (`tool-cache.ts:86,144`, `promote.ts:182`,
 *     `context.ts:428`) and emit no basis text whatsoever — `/icm context`'s only basis-derived
 *     string is `unavailable (<cause>)` for a withheld category (`context.ts:566`).
 *  2. THE FIRST-USE NOTICE DELIBERATELY DOES NOT SAY "declared fallback". Its docblock forbids the
 *     vocabulary outright ("no 'basis', no 'admission', no 'declared fallback', no profile ids"),
 *     and `cp058-l4b-notices-and-gates.test.ts` pins that prohibition. It names the policy inside a
 *     plain-language sentence instead.
 *
 * So the property actually owed — and tested here — is ONE property with two renderings and three
 * silences: wherever a class-proxy count is described, the description names the POLICY and never
 * the EXECUTABLE; and where nothing is described, nothing leaks.
 *
 * ⚠ AND THE RENDERING ALREADY LANDED. `2026-09-11T16-04_handoff…` §7.63 deviation 7 records that
 * "`topology-surface.ts` does not yet RENDER the policy into basis text", citing the comment at
 * `context-observation.ts:870`. The comment is stale: L4b landed the render at `1a1e268`
 * (`git log -S 'classProxyId ?? d.basis.counterId'`), and `topology-observation.ts:256-258` says so
 * in the same commit. The stale comment is corrected in this landing. This is the portfolio's
 * technique 9 in a new dress — a claim about behaviour verified against a NEIGHBOURING ARTIFACT
 * (a comment) rather than against the mechanism.
 *
 * ============================================================================================
 * WHY THE MODEL-LEVEL CASE WAS A SEPARATE CASE — retained as the reason to restore it
 * ============================================================================================
 *
 * The route-level proxies resolve at `registry.ts` step 1; Gemini 3.1 Pro resolved at step 2, a
 * different branch that carried a HARDCODED `classProxyId: null` until `01a54b6`. T2 pinned the
 * FIELD on that branch. This file pinned the STRING, which is the thing a reader actually sees,
 * and it pinned it through the producers rather than by constructing a `CounterDecision` by hand —
 * a hand-built decision would render correctly no matter which branch production takes.
 *
 * That defect was in step 2 specifically, and step 2 currently has no production instance. So the
 * string-level guard on that branch is DORMANT, not discharged: whoever re-registers a model-level
 * proxy — the compact WASM core's Gemini row is the expected one — restores a case here rather
 * than assuming the route-level cases below cover it. They do not; that is the whole point of the
 * paragraph above.
 */

// ---------------------------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------------------------

const noopLogger = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return this
    },
}

/**
 * Every registered profile, stubbed with its OWN arithmetic.
 *
 * Distinct per profile so a case cannot pass by selecting the wrong stub: the counts differ, and
 * the fixture guard below checks the descriptor each identity actually reaches. Stubbing ALL of
 * them (not only Phase B) keeps the suite hermetic — no 32 MB vocabulary and no gpt-tokenizer load
 * — and means `synchronousFallbacks()` must stay empty for the whole run.
 */
function stubbedProfiles(): OrdinaryCounterProfileRegistration[] {
    return DEFAULT_PROFILE_REGISTRATIONS.map((entry, index) => {
        const stub = createOrdinaryBodyCounter(
            entry.descriptor,
            (text) => LEGACY_BODY_COUNTER.count(text) + index + 1,
        )
        return { descriptor: entry.descriptor, load: async () => stub }
    })
}

let sequence = 0

/**
 * Drive a model identity through the production reading path to a live observation decision.
 *
 * Mirrors `cp058-route-first-registry.test.ts`'s `readThrough` deliberately rather than importing
 * it: importing a `.test.ts` module would re-register every one of its suites in this run. The
 * PRODUCERS are the production ones either way — `createReadingProvenanceHandler`,
 * `observeReadingCurrency`, `decideObservationCounter`.
 */
async function liveDecision(identity: {
    providerId: string
    modelId: string
    apiModelId: string | null
}) {
    const registry = await createOrdinaryCounterRegistry({
        legacyCounter: LEGACY_BODY_COUNTER,
        logger: noopLogger,
        profiles: stubbedProfiles(),
    })
    // Preparation is an ingress's job; `reading-provenance.ts` performs none. Without it a
    // qualified identity reports `engine-not-prepared` and its epoch names legacy, which would
    // make every assertion below pass for the wrong reason.
    await registry.prepareFor(identity)
    assert.deepEqual(
        registry.synchronousFallbacks(),
        [],
        "fixture: a stubbed registry must never reach an engine through the synchronous bounded fallback",
    )

    const state = createSessionState(registry)
    const sessionId = `ses_cp058_l8a_basis_${++sequence}`
    state.sessionId = sessionId
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    const handler = createReadingProvenanceHandler(new Map([[sessionId, state]]))
    await handler({
        sessionID: sessionId,
        assistantMessageID: "a1",
        model: {
            providerID: identity.providerId,
            id: identity.modelId,
            api: { id: identity.apiModelId },
        },
    } as any)
    const reading: any = {
        info: {
            id: "a1",
            sessionID: sessionId,
            role: "assistant",
            providerID: identity.providerId,
            modelID: identity.modelId,
            time: { created: 100 },
            tokens: { input: 79_900, output: 100, reasoning: 17, cache: { read: 0, write: 0 } },
        },
        parts: [{ type: "step-finish", id: "a1-finish" }],
    }
    const observed = observeReadingCurrency(state, [reading], selectProviderReading([reading])!)
    assert.ok(observed, "fixture: the production path must produce a currency observation")
    state.ordinaryReadingIdentity = observed.identity
    state.ordinaryCounterEpoch = observed.epoch
    state.modelLimitsFor = observed.identity
    return { state, sessionId, registry, decision: decideObservationCounter(state) }
}

/**
 * The live GPT CLASS PROXY — moved at L7 from `gpt-6-astra` to `gpt-5.6-terra`.
 *
 * Section C below asserts that a class-proxy count is described by its POLICY and never by the
 * o200k executable, so this constant must name a route that actually carries a `classProxyId`.
 * L7 promoted astra and sol to `exact` on their own route evidence; terra was not measured and
 * is now the only GPT route that still carries the policy. Re-pointing this at a promoted route
 * would make section C assert the policy property of a route that has none.
 */
const GPT = { providerId: "openai", modelId: "gpt-5.6-terra", apiModelId: null } as const
// ---------------------------------------------------------------------------------------------
// A. The topology basis line — REMOVED AT L10c, with its four leaves
// ---------------------------------------------------------------------------------------------
//
// ⚠ THE PHASE-B MERGE RE-AIMED THIS SECTION ON THE PHASE-B SIDE AND THE RE-AIM DOES NOT SURVIVE,
// because it asserts against a renderer this merge's other parent deleted. B-L6 rewrote leaf 2
// here as "PROMOTED route-level (Kimi K3): renders NO basis line" — `assert.equal(basisLine(block),
// null)` — which is a TRUE statement about a promoted route and a VACUOUS one after L10c, since
// `basisLine` now returns null for every route including the class proxy. Leaf 3 (the live GPT
// proxy rendering `basis: declared fallback (<policy>)`) asserts text that no longer exists at all.
// Taking the deletion is therefore the conservative resolution, not the lossy one: keeping the
// Phase-B section would have kept four assertions that pass against an empty block.
//
// WHERE THE PHASE-B SIDE'S OWN PROPERTIES LIVE, checked rather than assumed:
//
//   * "a promoted route's decision is `validated`, binds its own profile, and leaks neither its
//     profile id nor its evidence" — `cp058-bl6-hosted-parity-promotion.test.ts` holds this for
//     Kimi and for the two later-promoted roster routes, through the same real
//     `decideObservationCounter` path this file uses, and with its own local `basisLine` helper.
//   * "Gemini 3.1 stays unregistered and inherits no policy" —
//     `cp058-route-first-registry.test.ts`'s class-pattern loop, which refuses every Gemini tier
//     sibling by name. That is a registration-level guard and strictly stronger than a render one.
//
// Section A pinned the TEXT of `topology-surface.ts`'s `basis:` line across four leaves: the two
// withdrawn routes falling back to legacy and naming no policy, the live GPT proxy rendering its
// policy and never the o200k executable, and an exact Claude route rendering no line at all. The
// user removed that line on 2026-09-18, so there is no text left to pin and every one of those
// assertions would now pass against an empty block — the degrading-equality failure this
// portfolio has paid for before.
//
// EACH PROPERTY'S SURVIVING HOME, checked rather than assumed:
//
//   * "a class-proxy count is described by its POLICY, never by the executable" — section C below,
//     at the decision the cache, promote and `/icm context` share; and structurally at both
//     registration levels in `cp058-route-first-registry.test.ts` (`:399` route-level,
//     `:468-472` model-level).
//   * "the withdrawn routes are unregistered and inherit no policy" —
//     `cp058-route-first-registry.test.ts` pins the policy roster exactly (at L7 that is
//     `gpt-5.6-terra` alone, astra and sol having been promoted out of the policy),
//     and `:434-440` pins that no class pattern catches a hosted open-weight route. That is a
//     stronger guard than this section's: it fails on the registration, not on a render.
//   * "an exact registration is validated and names no policy" —
//     `cp058-route-first-registry.test.ts:471`, and the fixture guard in
//     `cp058-l10c-basis-line.test.ts`.
//   * "the line is gone on every route" — `cp058-l10c-basis-line.test.ts`, through the real
//     producer, by byte equality against the measured pre-removal form.
//
// The model-level rendering path (registry step 2) remains without a production instance; that
// dormancy is recorded in the file header above and is unchanged by this removal.

// ---------------------------------------------------------------------------------------------
// C. The three amount surfaces — what they actually do, asserted as what they actually do
// ---------------------------------------------------------------------------------------------

describe("CP-058 L8a item 1 — the amount surfaces carry the policy's COUNT and render no basis text", () => {
    it("the one decision the cache, promote and `/icm context` share carries the policy", async () => {
        // A4: "One report and its component estimates use that same decision." All three reach it
        // through `resolveInformationalBasis`, so pinning the decision pins all three at once —
        // and the count they take is the PROXY'S engine, not legacy arithmetic.
        const { state } = await liveDecision(GPT)
        const decision = resolveInformationalBasis(state)
        assert.equal(decision.kind, "declared-fallback")
        assert.equal(
            decision.kind === "declared-fallback" ? decision.classProxyId : "MISSING",
            GPT_GENERATION_CLASS_POLICY_ID,
        )
        const viaProxy = countInformational(decision, "abcdefghij")
        assert.notEqual(viaProxy, undefined)
        assert.notEqual(
            viaProxy,
            LEGACY_BODY_COUNTER.count("abcdefghij"),
            "the amount surfaces must count with the proxy's engine, not with legacy arithmetic",
        )
    })

    it("MEASURED, NOT ASSUMED: no amount surface emits basis text, so none can leak the executable", async () => {
        // The brief expected a rendered `declared fallback (<policy>)` here. It does not exist:
        // these surfaces render AMOUNTS. Asserting the silence is what keeps the finding honest —
        // if a future landing adds basis text to `/icm context` or promote, this fails and the
        // author is sent to the two renderers above rather than inventing a third phrasing.
        const sources = ["lib/commands/context.ts", "lib/commands/promote.ts", "lib/state/tool-cache.ts"]
        const { readFileSync } = await import("node:fs")
        const root = new URL("../", import.meta.url)
        for (const relative of sources) {
            const text = readFileSync(new URL(relative, root), "utf8")
            // POSITIVE CONTROL for the read itself: each of these files demonstrably reaches the
            // shared decision, so an empty or wrong read cannot pass as "no basis text".
            // Cost fix D2b: `tool-cache.ts` now values under the decision its caller (promote)
            // resolved, so it reaches the shared decision as a `CounterDecision` parameter.
            assert.ok(
                text.includes("resolveInformationalBasis") || (relative.endsWith("tool-cache.ts") && text.includes("CounterDecision")),
                `instrument: ${relative} must be the file that resolves (or receives) the shared basis`,
            )
            const code = text
                .split("\n")
                .filter((line) => !/^\s*(\*|\/\*|\/\/)/.test(line))
                .join("\n")
            assert.equal(
                /declared fallback/.test(code),
                false,
                `${relative} now renders basis text; the two renderers in this file are its precedent`,
            )
        }
    })
})
