import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    createOrdinaryBodyCounter,
    type OrdinaryCounterProfileRegistration,
} from "../lib/accounting/ordinary-body-counter.js"
import { createOrdinaryCounterRegistry, type ClassProxyPolicy } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import { unwrapCounter } from "../lib/state/ordinary-accounting.js"
import {
    MODEL_REGISTRATIONS,
    corroboratesReportedApiModelId,
    GPT_GENERATION_CLASS_POLICY_ID,
    isQualifiedRegistration,
    modelQualificationOf,
    PROVIDER_CORROBORATION,
    ROUTE_REGISTRATIONS,
    routeKey,
    routeSelfQualification,
    type IdentityCorroboration,
    type ModelProfileRegistration,
    type RouteRegistration,
} from "../lib/accounting/model-registrations.js"
import {
    CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
    CLAUDE_UTOK_V5_SONNET_DESCRIPTOR,
} from "../lib/accounting/claude-utok-all-family.js"
import { SELECTED_CTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/selected-ctok-v5-opus.js"
import { DEFAULT_CLASS_PROXIES, DEFAULT_PROFILE_REGISTRATIONS } from "../lib/accounting/registry.js"
import { createSessionState } from "../lib/state/state.js"
import {
    createReadingProvenanceHandler,
    observeReadingCurrency,
} from "../lib/state/reading-provenance.js"
import { selectProviderReading } from "../lib/messages/sync.js"
import { COUNTER_CAUSES, decideObservationCounter } from "../lib/messages/context-observation.js"
import { parseOrdinaryCounterEpoch } from "../lib/state/ordinary-counter-epoch.js"

/**
 * CP-ctx-058 L1 — the route-first registry, its four admission statuses, and the admission ->
 * observation-decision mapping.
 *
 * WHY THESE CASES AND NOT MORE. The defect this landing exists to prevent is not "modern counting
 * is off"; it is an UNCORROBORATED PROXY INHERITING ANOTHER MODEL'S QUALIFICATION. Deleting the
 * `providerId === "anthropic"` conjunct breaks no typecheck and no pre-existing test — it silently
 * widens admission. So every case below pairs the intended selection with a CONFUSABLE that must
 * reach a different answer through the same path; a case without its confusable would pass under
 * the naive widening and establish nothing.
 */

const noopLogger = { warn() {} }

/**
 * A modern counter with the qualified descriptor `claude-opus-5` now selects — the all-family
 * artifact's Opus facade — distinguishable from legacy by its arithmetic.
 */
function modernCounter() {
    return createOrdinaryBodyCounter(
        CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
        (text) => LEGACY_BODY_COUNTER.count(text) + 1,
    )
}

/** The Sonnet facade's stand-in: a different rule, the SAME dependency, distinct arithmetic. */
function sonnetCounter() {
    return createOrdinaryBodyCounter(
        CLAUDE_UTOK_V5_SONNET_DESCRIPTOR,
        (text) => LEGACY_BODY_COUNTER.count(text) + 2,
    )
}

/**
 * A deliberately unadmitted registration, and the production table with it layered on top.
 *
 * CP-ctx-058 L7 admitted `claude-fable-5-1`, which was the last registered-but-unadmitted id in
 * `MODEL_REGISTRATIONS` — opus, sonnet and fable are now all `exact`. The cases that prove
 * "registered and declined" is discriminable from "never heard of it" still have a real product
 * behaviour to check; what they no longer have is a shipped specimen to check it with.
 *
 * `claude-unadmitted-probe-0` is NOT a model and must never become one. It exists so the registry
 * has something to answer `unavailable` about. It is layered OVER the production table rather than
 * replacing it, so every genuine registration still resolves exactly as production resolves it and
 * the only difference is the specimen itself.
 */
const UNADMITTED_PROBE_ID = "claude-unadmitted-probe-0"
const REGISTRATIONS_WITH_UNADMITTED: ReadonlyMap<string, ModelProfileRegistration> = new Map([
    ...MODEL_REGISTRATIONS,
    [
        UNADMITTED_PROBE_ID,
        Object.freeze({ apiModelId: UNADMITTED_PROBE_ID, admission: "unavailable" as const }),
    ] as const,
])

async function registryWith(
    options: {
        routes?: ReadonlyMap<string, RouteRegistration>
        classProxies?: readonly ClassProxyPolicy[]
        loader?: () => Promise<ReturnType<typeof modernCounter>>
        /**
         * CP-ctx-058 L8a — override the registered profile table.
         *
         * Added so a T2 case can drive an ADMITTED Phase-B selection through the real producer
         * path. Without it, a Phase-B identity resolves correctly and then reports
         * `engine-not-prepared`, so the policy that qualified it never reaches the observation
         * decision and the case cannot see what it exists to check. Supplying a stub loader for one
         * profile keeps the 32 MB Gemma vocabulary out of this suite while leaving every other
         * profile, route and registration exactly as production has them.
         */
        profiles?: readonly OrdinaryCounterProfileRegistration[]
        /**
         * CP-ctx-058 L7 — override the registered model table.
         *
         * Added because promoting Fable to `exact` leaves NO registered-but-unadmitted id in
         * `MODEL_REGISTRATIONS`: opus, sonnet and fable are now all admitted. Two cases below exist
         * to prove that "registered and declined" stays discriminable from "never heard of it", and
         * that duty belongs to the REGISTRY'S BEHAVIOUR, not to any particular model — it already
         * rode on `claude-sonnet-5` until L2b admitted that one, and moved to Fable then.
         *
         * The alternative moves were both worse. Deleting the cases would drop a real behaviour
         * that product code still implements. Holding some model unadmitted so a fixture has a
         * specimen would let the test table dictate the product's qualification state. Injecting an
         * unadmitted id keeps the duty under test and leaves every other registration, route and
         * profile exactly as production has them.
         */
        registrations?: ReadonlyMap<string, ModelProfileRegistration>
    } = {},
) {
    const selected = modernCounter()
    const registry = await createOrdinaryCounterRegistry({
        legacyCounter: LEGACY_BODY_COUNTER,
        logger: noopLogger,
        selectedCounterLoader: options.loader ?? (async () => selected),
        // Declared, so a loader that FAILS is still attributable to a dependency. Inference works
        // only on the success path, and with two registered dependencies there is nothing to guess.
        selectedCounterProfileId: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
        registrations: options.registrations ?? MODEL_REGISTRATIONS,
        routes: options.routes,
        classProxies: options.classProxies,
        profiles: options.profiles,
    })
    return { registry, selected }
}

/**
 * A registry carrying BOTH all-family facades through the registered-loader path.
 *
 * Injection publishes exactly the facade it names, and an injected dependency is closed to loading
 * — deliberately, so a caller's object can never be replaced mid-process by real artifact bytes. So
 * the two-admitted cases cannot be driven through `registryWith`; they need real registrations.
 * `synchronousFallback: false` is the belt: nothing here can reach a real artifact even by mistake.
 */
async function bothFacadesRegistry(
    options: { routes?: ReadonlyMap<string, RouteRegistration> } = {},
) {
    const opus = modernCounter()
    const sonnet = sonnetCounter()
    const registry = await createOrdinaryCounterRegistry({
        legacyCounter: LEGACY_BODY_COUNTER,
        logger: noopLogger,
        registrations: MODEL_REGISTRATIONS,
        routes: options.routes,
        synchronousFallback: false,
        profiles: [
            { descriptor: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR, load: async () => opus },
            { descriptor: CLAUDE_UTOK_V5_SONNET_DESCRIPTOR, load: async () => sonnet },
        ],
    })
    return { registry, opus, sonnet }
}

const DIRECT_OPUS = {
    providerId: "anthropic",
    modelId: "claude-opus-5",
    apiModelId: "claude-opus-5",
}
const DIRECT_SONNET = {
    providerId: "anthropic",
    modelId: "claude-sonnet-5",
    apiModelId: "claude-sonnet-5",
}

describe("CP-ctx-058 L1 — route-first resolution and scoped corroboration", () => {
    it("admits a direct first-party route, and REFUSES a gateway echoing the same API model id", async () => {
        const { registry, selected } = await registryWith()

        const direct = registry.selectPreferred(DIRECT_OPUS)
        assert.equal(direct.counter, selected)
        assert.equal(direct.admission, "exact")
        assert.equal(direct.basis, "corroborated-model")

        // THE DISCRIMINATOR. Same reported `apiModelId`, same registrations, same registry — only
        // the route differs. A naive `apiModelId`-first order admits this; route-first must not.
        //
        // ⚠ MODEL NAME CHANGED AT L8a, AND THE REASON MATTERS MORE THAN THE CHANGE. This used
        // `glm-5.3`, chosen precisely because it was an UNREGISTERED gateway model. Phase B
        // registered `opencode-go/glm-5.3`, so the identity resolved at STEP 1 to its own qualified
        // profile and reached the legacy counter only because that engine was unprepared in this
        // registry. Every assertion below was still satisfied — `counter`, `admission`, `basis` and
        // `evidenceRef` are identical for both causes — so the case went on passing while testing
        // nothing it claims to. Only `fallbackCause` separates them, which is why it is asserted.
        //
        // L9-U withdrew that registration and `glm-5.3` is unregistered again, so the original
        // spelling would work today. It is NOT restored: binding this duty to a model whose
        // registration status has now changed twice is the fragility itself, and a name nothing
        // registers is what makes the case independent of the registration table.
        for (const gateway of ["opencode-go", "openrouter", "some-proxy"]) {
            const echoed = registry.selectPreferred({
                providerId: gateway,
                modelId: "unregistered-gateway-model",
                apiModelId: "claude-opus-5",
            })
            assert.equal(echoed.counter, registry.legacy, gateway)
            assert.equal(echoed.admission, "unavailable", gateway)
            assert.equal(echoed.basis, "declared-fallback", gateway)
            assert.equal(echoed.evidenceRef, null, gateway)
            assert.equal(
                echoed.fallbackCause,
                "no-qualified-profile",
                `${gateway} must earn NOTHING from the echoed name — not merely lack a prepared engine`,
            )
        }
        // THE CONFUSABLE THAT PROVES THE ABOVE DISCRIMINATES: an identity this registry DOES
        // register reaches the legacy counter through a different door, and the cause names it.
        //
        // ⚠ WAS `opencode-go/glm-5.3` UNTIL L9-U. That worked because Phase B registered the route;
        // the withdrawal unregisters it, so it now returns `no-qualified-profile` — the SAME cause
        // as the gateway loop above, which would collapse this confusable into a restatement.
        // Re-aimed at Sonnet, which reaches the other door for a reason this fixture owns:
        // `registryWith` INJECTS a counter for `claudeUtokV5Opus`, the Sonnet facade shares that
        // artifact's `assetId`, and an injected dependency is closed to loading
        // (`registry.ts:407`) — so Sonnet is registered, admitted, and genuinely unprepared here.
        const registeredButUnprepared = registry.selectPreferred(DIRECT_SONNET)
        assert.equal(registeredButUnprepared.counter, registry.legacy)
        assert.equal(registeredButUnprepared.fallbackCause, "engine-not-prepared")
    })

    it("lets a corroborating gateway route reach the model level, proving the refusal is scope and not provider spelling", async () => {
        // The refusal above must be about RECORDED CORROBORATION. If it were really about the
        // literal provider name, registering the gateway as corroborating would change nothing.
        const corroboratingGateway: RouteRegistration = {
            providerId: "trusted-gw",
            modelId: "passthrough-opus",
            apiModelId: null,
            corroboration: {
                source: "registered-gateway-attestation",
                scope: "reported-api-model-id",
                namespace: "claude",
            },
        }
        const routes = new Map([
            [
                routeKey(corroboratingGateway.providerId, corroboratingGateway.modelId),
                corroboratingGateway,
            ],
        ])
        const { registry, selected } = await registryWith({ routes })

        const identity = {
            providerId: "trusted-gw",
            modelId: "passthrough-opus",
            apiModelId: "claude-opus-5",
        }
        const admitted = registry.selectPreferred(identity)
        assert.equal(admitted.counter, selected)
        assert.equal(admitted.admission, "exact")
        assert.equal(admitted.basis, "corroborated-model")

        // CONFUSABLE NEGATIVE: the same provider, an UNREGISTERED model, same echoed API id.
        const unregisteredRoute = registry.selectPreferred({ ...identity, modelId: "other-model" })
        assert.equal(unregisteredRoute.counter, registry.legacy)
        assert.equal(unregisteredRoute.admission, "unavailable")
    })

    it("resolves a self-qualifying route at step 1, without any corroborated API identity", async () => {
        const hosted: RouteRegistration = {
            providerId: "opencode",
            modelId: "kimi-k3",
            apiModelId: null,
            corroboration: null,
            bodyProfileId: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
            admission: "qualified-proxy",
            evidenceRef: "testing/model-tokenizers/cp-ctx-058/test-only-route-evidence.md",
        }
        const routes = new Map([[routeKey(hosted.providerId, hosted.modelId), hosted]])
        const { registry, selected } = await registryWith({ routes })

        const identity = { providerId: "opencode", modelId: "kimi-k3", apiModelId: null }
        const qualified = registry.selectPreferred(identity)
        assert.equal(qualified.counter, selected)
        assert.equal(qualified.admission, "qualified-proxy")
        assert.equal(qualified.basis, "route-qualification")
        assert.match(qualified.evidenceRef ?? "", /test-only-route-evidence/)

        // CONFUSABLE NEGATIVE: the SAME identity against a registry where the route carries no
        // self-qualification. If step 1 were not doing the work, this would still be admitted.
        const { registry: bare } = await registryWith({
            routes: new Map([
                [
                    routeKey(hosted.providerId, hosted.modelId),
                    {
                        providerId: hosted.providerId,
                        modelId: hosted.modelId,
                        apiModelId: null,
                        corroboration: null,
                    } satisfies RouteRegistration,
                ],
            ]),
        })
        assert.equal(bare.selectPreferred(identity).counter, bare.legacy)
        assert.equal(bare.selectPreferred(identity).admission, "unavailable")
    })

    it("labels a class proxy distinctly even when it shares the exact profile's executable counter", async () => {
        // The hard case: the class proxy resolves to the SAME counter object as exact Opus, so a
        // label derived from the counter cannot tell them apart. Only admission can.
        const policy: ClassProxyPolicy = {
            id: "test-only-generation-class",
            bodyProfileId: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
            evidenceRef: "testing/model-tokenizers/cp-ctx-058/test-only-class-evidence.md",
            matches: (identity) => identity.modelId.startsWith("claude-future-"),
        }
        const { registry, selected } = await registryWith({ classProxies: [policy] })

        const proxied = registry.selectPreferred({
            providerId: "anthropic",
            modelId: "claude-future-9",
            apiModelId: "claude-future-9",
        })
        const exact = registry.selectPreferred(DIRECT_OPUS)
        assert.equal(proxied.counter, selected)
        assert.equal(exact.counter, selected, "shared executable is the premise of this case")
        assert.notEqual(proxied.admission, exact.admission)
        assert.equal(proxied.admission, "class-proxy")
        assert.equal(proxied.basis, "class-proxy")

        // An EXACT registration must win over a class match, never be demoted by one.
        const policyMatchingOpus: ClassProxyPolicy = { ...policy, matches: () => true }
        const { registry: both } = await registryWith({ classProxies: [policyMatchingOpus] })
        assert.equal(both.selectPreferred(DIRECT_OPUS).admission, "exact")
        assert.equal(both.selectPreferred(DIRECT_OPUS).basis, "corroborated-model")
    })

    it("reports a registered-but-unadmitted model differently from an entirely unknown one", async () => {
        // SUPERSEDED SUBJECT, SAME DUTY - FOR THE SECOND TIME. This case used `claude-sonnet-5`
        // until L2b admitted it, then `claude-fable-5-1` until L7 admitted that too. The duty -
        // that "registered and declined" is discriminable from "never heard of it" - has not
        // changed once; only the specimen has. With every shipped registration now admitted, the
        // specimen is injected rather than borrowed from the product, so qualifying another model
        // can never again silently retire this case.
        const { registry } = await registryWith({
            registrations: REGISTRATIONS_WITH_UNADMITTED,
        })
        const registered = registry.selectPreferred({
            providerId: "anthropic",
            modelId: UNADMITTED_PROBE_ID,
            apiModelId: UNADMITTED_PROBE_ID,
        })
        const unknown = registry.selectPreferred({
            providerId: "anthropic",
            // CP065 admits recognizable 5+ successors by CLASS, not exact qualification.
            modelId: "claude-nonesuch-4",
            apiModelId: "claude-nonesuch-4",
        })
        assert.equal(registered.counter, registry.legacy)
        assert.equal(unknown.counter, registry.legacy)
        assert.match(registered.reason ?? "", /registered but not admitted/)
        assert.match(unknown.reason ?? "", /no qualified profile/)
        assert.notEqual(registered.reason, unknown.reason)
    })
})

describe("CP-ctx-058 L1 — representation guards", () => {
    it("rejects a half-qualified route at construction, not at a live count", async () => {
        const partial = {
            providerId: "opencode",
            modelId: "half-qualified",
            apiModelId: null,
            corroboration: null,
            bodyProfileId: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
            // admission and evidenceRef deliberately absent
        } as RouteRegistration
        await assert.rejects(
            () =>
                registryWith({
                    routes: new Map([[routeKey("opencode", "half-qualified"), partial]]),
                }),
            /half-qualified/,
        )
        // POSITIVE COUNTERPART: the guard can pass — a wholly unqualified route is legitimate.
        const complete: RouteRegistration = {
            providerId: "opencode",
            modelId: "half-qualified",
            apiModelId: null,
            corroboration: null,
        }
        assert.equal(routeSelfQualification(complete), null)
        await registryWith({
            routes: new Map([[routeKey("opencode", "half-qualified"), complete]]),
        })
    })

    it("enforces the minting rule: a changed algorithm revision under a reused profileId is not admitted", async () => {
        // EP-D-ii — any changed rule/preprocessing/frame/asset mints a NEW profileId. Reusing the
        // id with different arithmetic identity must fail to load, not silently count.
        const mutated = createOrdinaryBodyCounter(
            {
                ...CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
                algorithmRevision: "utok-wasm-all-family-v1-tweaked",
            },
            (text) => LEGACY_BODY_COUNTER.count(text) + 1,
        )
        const warnings: unknown[] = []
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: { warn: (_m, details) => warnings.push(details) },
            selectedCounterLoader: async () => mutated,
        })
        assert.equal(registry.selectPreferred(DIRECT_OPUS).counter, registry.legacy)
        assert.equal(warnings.length, 1)
        const failed = registry.selectPreferred(DIRECT_OPUS)
        assert.match(failed.reason ?? "", /failed to initialize/)
        assert.match(failed.reason ?? "", /unqualified descriptor/)
    })

    it("ships no fictitious production registration, and every admitted one carries its OWN evidence", () => {
        // SUPERSEDED by L3: "no route entry is earned yet; A3 and Phase B add them" — A3 is what
        // earns them. The duty is unchanged (no fictitious production registration ships); its
        // subject is now three named GPT roster routes, each SELF-QUALIFYING as a class proxy because
        // which encoding they serve is an open cell until L7's walkthrough confirms it.
        // SUPERSEDED by L8a: the set was the three GPT roster routes. Phase B adds three hosted
        // open-weight routes that qualify themselves, plus ONE BARE route (Gemini 3.8) that
        // deliberately does not.
        // SUPERSEDED by L9-U: the user's 2026-09-18 ruling withdrew the vendored-vocabulary runtime
        // form, so the three open-weight routes carry NO registration at all and reach the declared
        // fallback that way. The duty is unchanged and the set is back to the GPT roster plus the
        // one bare route.
        // SUPERSEDED by B-L6: hosted-route parity was MEASURED for all four Phase-B routes —
        // provider input-usage differencing against a fixed control, 14 requests each, every target
        // delta equal to its committed prediction — so the three open-weight routes return WITH
        // registrations and the Gemini 3.8 route gains the trio it deliberately lacked. The duty is
        // unchanged throughout; the set is now the GPT roster plus four measured hosted routes, and
        // NO BARE ROUTE REMAINS.
        // SUPERSEDED by B-L6b: a FIFTH hosted route, `opencode-go/deepseek-v4.1-flash`, measured on
        // its own 16-request lane. The duty is still unchanged. What is new is that the table now
        // holds TWO routes bound to ONE profile, which is precisely the shape a family-inheritance
        // defect would produce — so the entry below is admitted here only because the per-route
        // loop that follows checks its OWN evidence file, not merely that it has one.
        // SUPERSEDED by B-L6c: a SIXTH hosted route, `opencode-go/glm-5.3-flash`. The duty is still
        // unchanged, and this entry is the one that most needed the per-route evidence check below,
        // because BOTH of its distinguishing marks are shared: it binds `glm-5.3`'s profile AND its
        // published tokenizer is byte-identical to `glm-5.3`'s. Its evidence file is the only field
        // that separates it from an inherited row. It is also the first route qualified on a
        // DIFFERENT INSTRUMENT from its siblings — a frame-consistency rule, because this gateway's
        // envelope drifts and envelope-differencing was refuted for it.
        // SUPERSEDED by the Phase-B MERGE: the key set is unchanged (the combined line's four
        // registered routes are a strict subset of these nine), but the ADMISSIONS behind three of
        // them are not. `google/antigravity-gemini-3.8-flash-high` was the combined line's one bare
        // route and is exact here; `gpt-6-astra` and `gpt-5.6-sol` were class proxies on the
        // Phase-B line and are exact here. The duty is still unchanged — no fictitious registration
        // ships, and every admitted one carries its OWN evidence — and the partition below is what
        // keeps two separately earned `exact` claims from laundering into each other.
        assert.deepEqual(
            [...ROUTE_REGISTRATIONS.keys()].sort(),
            [
                "google/antigravity-gemini-3.8-flash-high",
                "opencode-go/deepseek-v4-pro",
                "opencode-go/deepseek-v4.1-flash",
                "opencode-go/glm-5.3",
                "opencode-go/glm-5.3-flash",
                "opencode/kimi-k3",
                "openai/gpt-5.6-sol",
                "openai/gpt-5.6-terra",
                "openai/gpt-6-astra",
            ].sort(),
        )
        // SUPERSEDED by the Phase-B MERGE: the two sides of this merge each carried a blanket
        // "every route not in MY exact set is class-proxy" arm, and each was true only of its own
        // branch. Merged, the registered population splits THREE ways — the six routes B-L6/b/c
        // measured, the two GPT routes L7 measured, and `openai/gpt-5.6-terra` alone on the class
        // policy — so the partition below names all three rather than relaxing either arm. The
        // combined side's `BARE_ROUTE` constant and its `own === null` arm are DROPPED here, not
        // weakened: they existed because `google/antigravity-gemini-3.8-flash-high` carried no
        // trio on that branch, and B-L6 gave it one. The property they held is asserted more
        // strongly further down by the `must not be bare` loop, which covers EVERY route rather
        // than the one that used to be bare.
        /**
         * The routes L7 measured on their own OAuth routes on 2026-09-19 (12 requests each, all 8
         * committed rows exact, envelope constant, repeat stable). Named as a SET rather than
         * derived from the registry, so this case states what the roster ought to be and fails if
         * the roster drifts — deriving it from `ROUTE_REGISTRATIONS` would make the assertion agree
         * with whatever ships.
         */
        const L7_EXACT_ROUTES = new Set(["openai/gpt-6-astra", "openai/gpt-5.6-sol"])
        /**
         * The four routes B-L6 measured, each with the profile its OWN campaign qualified.
         *
         * Written as an explicit route -> profile table rather than derived from the registry,
         * because deriving it would make the assertion agree with whatever the registry says. A
         * successor who rebinds GLM to Kimi's table fails here.
         */
        const MEASURED_HOSTED: ReadonlyMap<string, string> = new Map([
            ["opencode-go/glm-5.3", "glm53Compact"],
            ["opencode-go/deepseek-v4-pro", "deepseekV4ProCompact"],
            ["opencode/kimi-k3", "kimiK3Compact"],
            ["google/antigravity-gemini-3.8-flash-high", "gemma4E4bItCompact"],
            // B-L6b, and the first row whose profile is NOT unique to it. The value column is
            // therefore no longer a route fingerprint: two rows legitimately name one table, so
            // "binds its own profile" is satisfied by BOTH deepseek rows and the thing that
            // separates a measured route from an inherited one is its evidence file, asserted in
            // `cp058-bl6-hosted-parity-promotion.test.ts`. Kept here anyway, because this loop is
            // what decides `exact` versus `class-proxy` for every registered route.
            ["opencode-go/deepseek-v4.1-flash", "deepseekV4ProCompact"],
            // B-L6c, and the SECOND shared-profile row — so the value column is now doubly not a
            // fingerprint. This row is also the one a "rebind GLM to Kimi's table" defect would
            // have to get past twice, since both glm rows name `glm53Compact` independently here.
            ["opencode-go/glm-5.3-flash", "glm53Compact"],
        ])
        // THE THREE PARTITIONS ARE DISJOINT AND EXHAUSTIVE over the registered population, asserted
        // here rather than left to the loop's control flow: a route appearing in both exact sets,
        // or a fourth route silently falling into the class-proxy arm, is a registration-truth
        // defect this merge is precisely the place to catch.
        for (const key of L7_EXACT_ROUTES) {
            assert.ok(!MEASURED_HOSTED.has(key), `${key} cannot be both L7-exact and Phase-B-exact`)
        }
        assert.deepEqual(
            [...ROUTE_REGISTRATIONS.keys()].filter(
                (key) => !MEASURED_HOSTED.has(key) && !L7_EXACT_ROUTES.has(key),
            ),
            ["openai/gpt-5.6-terra"],
            "exactly one registered route remains on the class policy after the merge",
        )
        for (const [key, route] of ROUTE_REGISTRATIONS) {
            assert.equal(
                key,
                routeKey(route.providerId, route.modelId),
                "route key is its identity",
            )
            const own = routeSelfQualification(route)
            assert.ok(own, `${key} must qualify itself; it reports no trustworthy API identity`)
            assert.ok(own.evidenceRef.length > 0)
            // SUPERSEDED by L7, AGAIN by B-L6/b/c, and REPARTITIONED at the Phase-B merge. The set
            // used to be uniformly class-proxy, so this asserted that no route "claims exact
            // validation". Two independent campaigns then EARNED that claim on different evidence
            // — L7 by measuring two OAuth routes, B-L6/b/c by measuring six hosted routes — so the
            // duty splits rather than relaxes. Each branch of this partition asserts the SPECIFIC
            // property its own evidence supports, and no branch's answer is acceptable for another
            // route: the Phase-B arm additionally pins which profile the route binds, the L7 arm
            // additionally pins which evidence file it cites, and the class arm is now reached by
            // exactly one route.
            const measured = MEASURED_HOSTED.get(key)
            if (measured !== undefined) {
                // PROMOTED ON THIS ROUTE'S OWN MEASUREMENT. `exact` here is exact about WHICH ROUTE
                // WAS MEASURED, not about a model identity the gateway never disclosed — which is
                // why `apiModelId` and `corroboration` both stay null below.
                assert.equal(own.admission, "exact", `${key} was measured, not inferred`)
                assert.equal(own.bodyProfileId, measured, `${key} must bind its OWN profile`)
                // EP-4, at the point it is most tempting to break: an exact route is keyed at
                // itself and names no class policy. `routeSelfQualification` types this non-null
                // only for `class-proxy`, so a `classProxyId` added here throws at construction —
                // the guard that makes the absence enforceable rather than conventional.
                assert.equal(own.classProxyId, null, `${key} is keyed at its own route`)
                assert.equal(route.corroboration, null, `${key} reports no trustworthy identity`)
            } else if (L7_EXACT_ROUTES.has(key)) {
                assert.equal(own.admission, "exact", `${key} was measured; it must claim exact`)
                // An exact route is keyed at itself and has NO policy to name. This is the
                // type-level guard restated as behaviour: `routeSelfQualification` throws on any
                // non-undefined `classProxyId` for a non-class-proxy admission, so a null here is
                // the discriminated return, not an omission.
                assert.equal(own.classProxyId, null, `${key} must name no class policy`)
                assert.match(
                    own.evidenceRef,
                    /gpt-exact-route-post-relogin/,
                    `${key} must cite its OWN route evidence, not the shared adapter record`,
                )
            } else {
                assert.equal(
                    own.admission,
                    "class-proxy",
                    `${key} was not measured; it must not claim exact validation`,
                )
                // A class-proxy route MUST name its policy — the L4a guard. It covered three
                // routes at L4a and two at B-L6c; after the merge it covers exactly ONE,
                // `openai/gpt-5.6-terra`, which is asserted by name above rather than left to be
                // inferred from this arm being reached.
                assert.ok(
                    own.classProxyId && own.classProxyId.length > 0,
                    `${key} must name its policy`,
                )
            }
            // The open cell, asserted rather than assumed: an exact API identity would let step 2
            // qualify the model, and claiming one here is what L7/L8b must EARN, not inherit.
            assert.equal(route.apiModelId, null)
        }
        // EVERY MEASURED ROUTE IS PRESENT, not merely every present route well-formed. The loop
        // above is vacuous for a route that was silently dropped; this is the arm that catches it.
        for (const key of MEASURED_HOSTED.keys()) {
            assert.ok(ROUTE_REGISTRATIONS.has(key), `${key} must remain registered`)
        }
        // NO BARE ROUTE SURVIVES B-L6, asserted rather than left implicit. A bare route is the
        // design's way of saying "known, and no counter", and Gemini 3.8 was the only instance;
        // its promotion empties the class. A successor re-introducing one is making a real design
        // choice, and should have to change this line to do it.
        for (const [key, route] of ROUTE_REGISTRATIONS) {
            assert.notEqual(routeSelfQualification(route), null, `${key} must not be bare`)
        }
        // ONE POLICY FAMILY, and at L8a there were two. The GPT roster is admitted on the o200k
        // generation-class evidence; the three open-weight routes were admitted on offline
        // conformance against vendored official vocabularies, a different KIND of evidence and so a
        // separate policy. L9-U withdrew that runtime form, so the second policy has no members and
        // is not declared — an unreferenced policy identity is a claim with nothing behind it.
        // STILL ONE AT B-L6, and for a stronger reason than at L9-U: the four hosted routes came
        // back on evidence that is not a CLASS claim at all. Each was measured on its own route, so
        // each is keyed at that route and belongs to no family — which is why promotion added four
        // registrations and zero policies.
        const byPolicy = new Map<string, string[]>()
        for (const [key, route] of ROUTE_REGISTRATIONS) {
            const own = routeSelfQualification(route)
            if (!own?.classProxyId) continue
            byPolicy.set(own.classProxyId, [...(byPolicy.get(own.classProxyId) ?? []), key].sort())
        }
        assert.deepEqual([...byPolicy.keys()], [GPT_GENERATION_CLASS_POLICY_ID])
        // SUPERSEDED by L7: the policy's membership was all three GPT roster routes. Promotion
        // REMOVES a route from its class policy — that is what promotion means — so the two
        // measured routes have left and only the unmeasured one remains. The policy itself stays
        // declared, and must: it still has this member, and it still catches unregistered
        // generation-class successors. One member is not the same as none.
        assert.deepEqual(byPolicy.get(GPT_GENERATION_CLASS_POLICY_ID), ["openai/gpt-5.6-terra"])
        for (const promoted of L7_EXACT_ROUTES) {
            assert.ok(
                !(byPolicy.get(GPT_GENERATION_CLASS_POLICY_ID) ?? []).includes(promoted),
                `${promoted} is exact and must no longer be counted as a policy member`,
            )
        }
        // NO SURVIVING REFERENCE TO THE WITHDRAWN FIXTURES. The three open-weight routes cited
        // `tests/fixtures/cp058-phase-b/<profile>.json`, which moved to the evidence home with the
        // rest of the compact core's acceptance oracle. A registration still citing that path would
        // name evidence this package no longer ships.
        //
        // LIVE AGAIN AT B-L6, having been dormant while no route carried evidence. The in-package
        // copies at `tests/fixtures/cp058-phase-b/` still EXIST — they are the compact core's
        // acceptance oracle — so a successor promoting a fifth route has a plausible wrong path
        // ready to hand. Hosted-parity evidence lives in the PROJECT repo's evidence home, which is
        // a different tree and is never dereferenced by product code.
        for (const route of ROUTE_REGISTRATIONS.values()) {
            const own = routeSelfQualification(route)
            if (!own) continue
            assert.doesNotMatch(own.evidenceRef, /cp058-phase-b/)
        }
        // AND NO CATCH-ALL — re-aimed at B-L6 onto the routes where it would now do the damage.
        //
        // `opencode-go/glm-5.3` was this probe's subject while it was unregistered. It is now
        // registered by measurement, so a pattern matching it would be masked in ordinary use and
        // the probe has lost its bite. The routes that would actually be captured by a prefix
        // policy are the DELIBERATELY ABSENT SIBLINGS of the promoted ones — the most tempting
        // inheritance EP-4 forbids. The three Gemini tiers differ from the measured one only in a
        // route-id suffix.
        //
        // ⚠ RE-AIMED A THIRD TIME AT B-L6c, and the repetition is the finding. B-L6 aimed this
        // probe off `glm-5.3`, B-L6b off `deepseek-v4.1-flash`, and now B-L6c off `glm-5.3-flash`
        // — every time for the SAME reason: the subject got measured and registered, so a pattern
        // matching it would be masked in ordinary use. A real-but-unmeasured route is a wasting
        // asset as a negative, because this CP's whole trajectory is to measure them.
        //
        // **The replacement is therefore FICTITIOUS.** `glm-5.3-air` is not a route anyone runs and
        // never will be; it has no registration and no asset, and it shares the `opencode-go/glm-`
        // prefix that a catch-all would swallow. It cannot be promoted out from under this probe,
        // which is the property the three previous subjects all lacked.
        for (const policy of DEFAULT_CLASS_PROXIES) {
            for (const [providerId, modelId] of [
                // The promoted routes themselves: keyed by measurement, never by family.
                ["opencode-go", "glm-5.3"],
                ["opencode", "kimi-k3"],
                // Promoted at B-L6c on a frame-consistency lane after its envelope-differencing
                // lane was refuted — it must be matched by NO policy either, for the same reason.
                ["opencode-go", "glm-5.3-flash"],
                // The siblings, which is where a catch-all would silently qualify a model nobody
                // measured. The first is fictitious by design; see above.
                ["opencode-go", "glm-5.3-air"],
                ["google", "antigravity-gemini-3.8-flash-low"],
                ["google", "antigravity-gemini-3.8-flash-medium"],
                ["google", "antigravity-gemini-3.8-flash-tiered"],
            ] as const) {
                assert.equal(
                    policy.matches({ providerId, modelId, apiModelId: null }),
                    false,
                    `${policy.id} must not pattern-match ${providerId}/${modelId}`,
                )
            }
            // THE PROBE CAN SAY YES. Without this the loop above is equally consistent with
            // "`matches` returns false for everything", which would pass while the GPT policy had
            // been broken into inertness.
            assert.equal(
                policy.id === "claude-generation-class-modern"
                    ? policy.matches(
                          { providerId: "anthropic", modelId: "claude-opus-6", apiModelId: null },
                          {
                              corroboration: {
                                  source: "configured-provider-id",
                                  scope: "reported-api-model-id",
                                  namespace: "claude",
                              },
                              corroboratedApiModelId: null,
                          },
                      )
                    : policy.matches({
                          providerId: "openai",
                          modelId: "gpt-6-astra",
                          apiModelId: null,
                      }),
                true,
                `${policy.id} must still match the roster it exists for`,
            )
        }
        // SUPERSEDED by L3: the corroborated-provider set was `["anthropic"]`. Same duty — only
        // first-party configured provider IDs corroborate a reported API identity — now including
        // `openai`, which changes nothing for GPT today (no `openai` model registration exists, so
        // step 2 finds none) and is what lets L7 promote by adding one.
        // SUPERSEDED by L8a: the corroborated-provider set was `["anthropic", "openai"]`, and L8a
        // added `google` so Gemini 3.1 could be keyed at the MODEL rather than a route.
        // SUPERSEDED by L9-U, back to two: the Gemini row that grant existed to reach is withdrawn
        // with its vocabulary, and a corroboration grant whose only consumer is gone is a standing
        // trust grant with nothing behind it. Same duty throughout — only first-party configured
        // provider IDs corroborate a reported API identity.
        assert.deepEqual([...PROVIDER_CORROBORATION.keys()].sort(), ["anthropic", "openai"])
        const admitted: string[] = []
        // KEYED BY MODEL, NOT BY PROFILE — changed at CP-ctx-058 L7, and the change is the point.
        // This was `Map<bodyProfileId, evidenceRef>`, which silently assumed one admitted model per
        // rule. Fable is the first model to share another model's rule, so under the old shape its
        // row OVERWROTE Opus's and the `opus-profile2-conformance` assertion below began checking
        // Fable's reference while still reading as though it checked Opus's. Keying by model makes
        // "every admitted one carries its OWN evidence" — this test's actual name — checkable for
        // every row instead of for every profile.
        const evidenceByModel = new Map<string, string>()
        const profileByModel = new Map<string, string>()
        for (const [key, registration] of MODEL_REGISTRATIONS) {
            assert.equal(key, registration.apiModelId, "registration key is its API model id")
            // EVERY row is validated, not only the admitted ones — the construction-time guard as a
            // table-level assertion, so a malformed dormant row is caught here too.
            const own = modelQualificationOf(registration)
            if (registration.admission === "unavailable") {
                assert.equal(own, null, `${key} must yield no qualification`)
                continue
            }
            assert.ok(own, `${key} must qualify`)
            admitted.push(key)
            assert.ok(own.bodyProfileId.length > 0)
            assert.ok(own.evidenceRef.length > 0)
            // A model-level class proxy MUST name its policy; an exact one must NOT.
            if (own.admission === "class-proxy") {
                assert.ok(own.classProxyId.length > 0, `${key} must name its class policy`)
            } else {
                assert.equal(own.classProxyId, null, `${key} is keyed at its own identity`)
            }
            evidenceByModel.set(key, own.evidenceRef)
            profileByModel.set(key, own.bodyProfileId)
        }
        // SUPERSEDED TWICE: first "the one admitted profile"; then L2b's Opus+Sonnet. L8a added
        // `gemini-3.1-pro-preview` as the first MODEL-LEVEL class proxy — admitted on a documented
        // genai mapping to the Gemma-4 weights, not on parity with Google's hosted counter.
        // SUPERSEDED by L9-U, back to Opus+Sonnet: the ruling withdrew the Gemma-4 vocabulary that
        // row selected. The model level remains open to any provider — that is A1's design and the
        // machinery is untouched — but no non-Anthropic row is admitted today.
        // SUPERSEDED AGAIN by CP-ctx-058 L7, which admits Fable on its own position-gate and
        // shared-core evidence. THREE models, still only TWO rules — the first time those counts
        // differ, and the reason the evidence checks below are now per-model.
        assert.deepEqual(admitted, ["claude-opus-5", "claude-sonnet-5", "claude-fable-5-1"])

        // TWO RULES OVER ONE ASSET, so each cites ITS OWN conformance result. Sharing one reference
        // would let either rule's qualification stand in for the other's — which is precisely what
        // A2 qualifies the facades separately to prevent (3,095 body rows at family 2; 63
        // full-message rows at family 3 are different populations, not one).
        assert.deepEqual([...new Set(profileByModel.values())].sort(), [
            "claudeUtokV5Opus",
            "claudeUtokV5Sonnet",
        ])
        assert.notEqual(
            evidenceByModel.get("claude-opus-5"),
            evidenceByModel.get("claude-sonnet-5"),
            "two rules over one asset must not share one evidence reference",
        )
        assert.match(evidenceByModel.get("claude-opus-5") ?? "", /opus-profile2-conformance\.json$/)
        assert.match(
            evidenceByModel.get("claude-sonnet-5") ?? "",
            /sonnet-profile3-conformance\.json$/,
        )

        // ONE RULE, TWO MODELS, TWO EVIDENCE FILES — the L7 case, and the one that distinguishes
        // "shares a counting rule" from "inherits a qualification". Fable counts by the Opus rule
        // because its own campaign measured that rule; it does not ride on Opus's conformance run.
        assert.equal(
            profileByModel.get("claude-fable-5-1"),
            profileByModel.get("claude-opus-5"),
            "Fable is admitted onto the family-2 rule, the same rule Opus selects",
        )
        assert.notEqual(
            evidenceByModel.get("claude-fable-5-1"),
            evidenceByModel.get("claude-opus-5"),
            "sharing a rule is a finding; sharing an evidence reference would be inheritance",
        )
        assert.match(evidenceByModel.get("claude-fable-5-1") ?? "", /fable-5-1-shared-core\.json$/)

        // THE GENERAL INVARIANT, which the three named checks above are instances of. Stated over
        // the whole table so a fourth admitted model cannot quietly reuse an existing reference:
        // every admitted row's evidence is distinct, whatever rule it counts by.
        assert.equal(
            new Set(evidenceByModel.values()).size,
            evidenceByModel.size,
            "no two admitted models may cite the same evidence reference",
        )

        // COHERENCE ACROSS THE TWO TABLES, which nothing else checks. The qualification table may
        // admit only a profile the registry actually REGISTERS. Admitting a name no loader provides
        // is not a construction error — it yields `engine-unavailable` at selection — so the
        // mismatch would reach production as a silent legacy fallback for a model we believe is
        // qualified. This is the assertion that would have caught a half-done L2b flip.
        const registeredProfiles = DEFAULT_PROFILE_REGISTRATIONS.map((p) => p.descriptor.profileId)
        for (const profileId of new Set(profileByModel.values())) {
            assert.ok(
                registeredProfiles.includes(profileId),
                `${profileId} is admitted but not registered`,
            )
        }
        // THE SAME COHERENCE, EXTENDED TO ROUTES at L3. A self-qualifying route names a profile
        // directly, bypassing the model table entirely, so the model-level loop above cannot see it.
        // Without this, a route naming an unregistered profile would reach production as a silent
        // legacy fallback for a route we believe is qualified — the identical failure the model-level
        // check exists to catch, through the door route-first resolution opened.
        for (const route of ROUTE_REGISTRATIONS.values()) {
            const own = routeSelfQualification(route)
            if (!own) continue
            assert.ok(
                registeredProfiles.includes(own.bodyProfileId),
                `route ${routeKey(route.providerId, route.modelId)} names unregistered profile ${own.bodyProfileId}`,
            )
        }

        // THE CONVERSE CASE, and the reason the retained profile is not dead weight: registered so
        // a persisted epoch can still resolve its descriptor, admitted by nothing so no fresh
        // selection can reach it.
        assert.ok(registeredProfiles.includes(SELECTED_CTOK_V5_OPUS_DESCRIPTOR.profileId))
        assert.equal(
            new Set(profileByModel.values()).has(SELECTED_CTOK_V5_OPUS_DESCRIPTOR.profileId),
            false,
        )
        // And it sits on its OWN dependency, so neither artifact's failure can disable the other,
        // while the two facades share theirs — the asymmetry A2 and T8 both turn on.
        assert.notEqual(
            SELECTED_CTOK_V5_OPUS_DESCRIPTOR.assetId,
            CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.assetId,
        )
        assert.equal(
            CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.assetId,
            CLAUDE_UTOK_V5_SONNET_DESCRIPTOR.assetId,
        )
    })

    it("refuses an injected counter naming a profile it does not register, rather than synthesizing one", async () => {
        // THE TRAP. The natural descriptor-driven rewrite resolves the injected counter's declared
        // `profileId` and SYNTHESIZES a registration when it misses. That makes the minting check
        // compare the candidate against a descriptor derived FROM the candidate — so it can never
        // fail, and the mutated-descriptor test above silently stops discriminating anything.
        //
        // These two cases are the same shape as that test, differing only in what the injected
        // counter names, and they must reach OPPOSITE outcomes.
        const unregistered = createOrdinaryBodyCounter(
            { profileId: "notARegisteredProfile", algorithmRevision: "rev-1", assetId: "asset-1" },
            (text) => LEGACY_BODY_COUNTER.count(text) + 1,
        )
        await assert.rejects(
            () =>
                createOrdinaryCounterRegistry({
                    legacyCounter: LEGACY_BODY_COUNTER,
                    logger: noopLogger,
                    selectedCounterLoader: async () => unregistered,
                }),
            /names profile notARegisteredProfile, which this registry does not register/,
        )
        // A DECLARED id that is not registered is refused on the same ground, before any load.
        await assert.rejects(
            () =>
                createOrdinaryCounterRegistry({
                    legacyCounter: LEGACY_BODY_COUNTER,
                    logger: noopLogger,
                    selectedCounterLoader: async () => modernCounter(),
                    selectedCounterProfileId: "notARegisteredProfile",
                }),
            /declares profile notARegisteredProfile, which this registry does not register/,
        )
        // CONFUSABLE POSITIVE through the same path: the registered profile is accepted, so the
        // refusals above discriminate registration rather than rejecting every injection.
        const { registry, selected } = await registryWith()
        assert.equal(registry.selectPreferred(DIRECT_OPUS).counter, selected)

        // And an injection whose loader FAILS without declaring a profile is refused too: with two
        // registered dependencies there is nothing to attribute the failure to, and recording it
        // against a guessed dependency is how the old hardcoded branch would have decayed.
        await assert.rejects(
            () =>
                createOrdinaryCounterRegistry({
                    legacyCounter: LEGACY_BODY_COUNTER,
                    logger: noopLogger,
                    selectedCounterLoader: async () => {
                        throw new Error("seeded injection failure")
                    },
                }),
            /failed before naming a profile/,
        )
    })
})

describe("CP-ctx-058 L2b — two admitted facades on one dependency", () => {
    it("selects each facade's OWN rule, and one preparation readies both", async () => {
        const { registry, opus, sonnet } = await bothFacadesRegistry()
        // Nothing is prepared yet, and the fallback is disabled, so this is a true cold start.
        assert.equal(registry.isPrepared(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR), false)
        assert.equal(registry.isPrepared(CLAUDE_UTOK_V5_SONNET_DESCRIPTOR), false)

        // ONE preparation, keyed on the shared artifact, readies BOTH facades. This is A2's
        // structural claim: admitting Sonnet costs no second dependency.
        const prepared = await registry.prepareFor(DIRECT_OPUS)
        assert.equal(prepared?.dependencyId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.assetId)
        assert.equal(prepared?.ready, true)
        assert.equal(registry.isPrepared(CLAUDE_UTOK_V5_SONNET_DESCRIPTOR), true)

        const opusSelection = registry.selectPreferred(DIRECT_OPUS)
        const sonnetSelection = registry.selectPreferred(DIRECT_SONNET)
        assert.equal(opusSelection.counter, opus)
        assert.equal(sonnetSelection.counter, sonnet)
        assert.equal(opusSelection.admission, "exact")
        assert.equal(sonnetSelection.admission, "exact")
        assert.equal(sonnetSelection.basis, "corroborated-model")

        // THE DISCRIMINATOR: two admitted profiles on one dependency must not collapse onto one
        // counter. A selector that ignored `bodyProfileId` would satisfy every assertion above.
        assert.notEqual(opusSelection.counter, sonnetSelection.counter)
        assert.notEqual(opusSelection.counter.profileId, sonnetSelection.counter.profileId)
        assert.notEqual(
            opusSelection.evidenceRef,
            sonnetSelection.evidenceRef,
            "each facade reports its own conformance evidence",
        )
        assert.deepEqual(registry.synchronousFallbacks(), [])
    })

    it("admits Sonnet only through corroboration — a gateway echoing the name is still refused", async () => {
        const { registry, sonnet } = await bothFacadesRegistry()
        await registry.prepareFor(DIRECT_SONNET)
        assert.equal(registry.selectPreferred(DIRECT_SONNET).counter, sonnet)

        // Same reported `apiModelId`, same registrations — only the route differs. Sonnet's new
        // admission must not become a new way for an uncorroborated proxy to inherit it.
        //
        // ⚠ MODEL NAME CHANGED AT L8a for the reason recorded on the Opus case above: `glm-5.3` was
        // then a REGISTERED route, so it would have reached legacy via `engine-not-prepared` and
        // this case would have passed without testing name-inheritance at all. L9-U unregisters it
        // again; the registration-independent name is retained deliberately, not restored.
        for (const gateway of ["opencode-go", "openrouter", "some-proxy"]) {
            const echoed = registry.selectPreferred({
                providerId: gateway,
                modelId: "unregistered-gateway-model",
                apiModelId: "claude-sonnet-5",
            })
            assert.equal(echoed.counter, registry.legacy, gateway)
            assert.equal(echoed.admission, "unavailable", gateway)
            assert.equal(echoed.evidenceRef, null, gateway)
            assert.equal(echoed.fallbackCause, "no-qualified-profile", gateway)
        }
    })

    it("keeps the retained profile registered and resolvable, but selected by nothing", async () => {
        const { registry } = await bothFacadesRegistry()
        // It is not in this fixture's `profiles`, so it is not registered HERE — which is exactly
        // what makes the production-table assertion above the load-bearing one. What this case
        // establishes is the selection half: no identity reaches it.
        for (const identity of [DIRECT_OPUS, DIRECT_SONNET]) {
            const selection = registry.selectPreferred(identity)
            assert.notEqual(
                selection.counter.profileId,
                SELECTED_CTOK_V5_OPUS_DESCRIPTOR.profileId,
                `${identity.modelId} must not select the retired profile`,
            )
        }
        assert.equal(registry.describeDescriptor(SELECTED_CTOK_V5_OPUS_DESCRIPTOR), null)
    })
})

// ---------------------------------------------------------------------------------------------
// T2 — selection driven through the REAL producer.
//
// A registry-level assertion proves the registry; it does not prove that production ever reaches
// the registry with the identity it thinks it does. These drive `observeReadingCurrency` — the
// real consumer at `reading-provenance.ts:283-284` — through `createReadingProvenanceHandler`,
// the real host hook, so the identity under test is the one production actually builds.
// ---------------------------------------------------------------------------------------------

let sequence = 0
async function readThrough(
    identity: { providerId: string; modelId: string; apiModelId: string | null },
    registryOptions: Parameters<typeof registryWith>[0] = {},
    /**
     * CP-ctx-058 L8a — run the preparation ingress before observing.
     *
     * `reading-provenance.ts` does NOT prepare engines (verified: it calls neither `prepareFor` nor
     * `prepareDescriptor`); preparation belongs to other ingresses. So a qualified-but-unprepared
     * identity observed through this path reports `engine-not-prepared` and its epoch names legacy
     * — truthful, and useless for checking that a POLICY reaches the decision surface. Setting this
     * performs the same `prepareFor` an ingress performs, leaving resolution and observation on the
     * real path.
     */
    prepare = false,
) {
    const { registry, selected } = await registryWith(registryOptions)
    if (prepare) await registry.prepareFor(identity)
    const state = createSessionState(registry)
    state.sessionId = `ses_cp058_${++sequence}`
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    const handler = createReadingProvenanceHandler(new Map([[state.sessionId, state]]))
    await handler({
        sessionID: state.sessionId,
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
            sessionID: state.sessionId,
            role: "assistant",
            providerID: identity.providerId,
            modelID: identity.modelId,
            time: { created: 100 },
            tokens: { input: 79_900, output: 100, reasoning: 17, cache: { read: 0, write: 0 } },
        },
        parts: [{ type: "step-finish", id: "a1-finish" }],
    }
    const observed = observeReadingCurrency(state, [reading], selectProviderReading([reading])!)
    assert.ok(observed, "the production path must produce a currency observation")
    // Establish the accepted reading + matching current request so the EP-G mapping is reached
    // rather than short-circuited by an upstream gate.
    state.ordinaryReadingIdentity = observed.identity
    state.ordinaryCounterEpoch = observed.epoch
    state.modelLimitsFor = observed.identity
    return { state, registry, selected, observed, decision: decideObservationCounter(state) }
}

describe("CP-ctx-058 L1 — T2: real-registry selection through observeReadingCurrency", () => {
    it("a corroborated direct Opus reading counts modern and is VALIDATED", async () => {
        const { observed, selected, decision } = await readThrough(DIRECT_OPUS)
        assert.equal(parseOrdinaryCounterEpoch(observed.epoch)?.bodyProfileId, selected.profileId)
        assert.equal(decision.kind, "validated")
    })

    it("an alias route still reuses its corroborated model's evidence", async () => {
        // CP A1: "a new alias for an already established API model can reuse that model's profile
        // evidence" — the alias reaches the model level through provider corroboration.
        const { observed, selected, decision } = await readThrough({
            providerId: "anthropic",
            modelId: "opus-alias",
            apiModelId: "claude-opus-5",
        })
        assert.equal(parseOrdinaryCounterEpoch(observed.epoch)?.bodyProfileId, selected.profileId)
        assert.equal(decision.kind, "validated")
    })

    it("an uncorroborated gateway echoing `claude-opus-5` counts LEGACY and is a declared fallback", async () => {
        // ⚠ MODEL NAME CHANGED AT L8a: `glm-5.3` was a REGISTERED route from Phase B onward, so it
        // would have reached legacy through `engine-not-prepared` and this case would have stopped
        // testing name-inheritance. L9-U unregisters it again, but the duty still needs a model
        // nothing registers — the point is independence from the registration table, not the name.
        const { observed, registry, decision } = await readThrough({
            providerId: "opencode-go",
            modelId: "unregistered-gateway-model",
            apiModelId: "claude-opus-5",
        })
        assert.equal(
            parseOrdinaryCounterEpoch(observed.epoch)?.bodyProfileId,
            registry.legacy.profileId,
        )
        assert.equal(decision.kind, "declared-fallback")
        // CP-ctx-058 L4 fixes 4: the decision's counter is SESSION-BOUND, so it is structurally
        // identical to the registry's legacy counter but not reference-equal. The duty here is
        // "this identity resolves to LEGACY arithmetic", which unwrapping preserves exactly.
        assert.equal(
            decision.kind === "declared-fallback" && unwrapCounter(decision.counter),
            registry.legacy,
        )
    })

    it("an unknown route and an unregistered exact id both reach the declared alternative", async () => {
        for (const identity of [
            { providerId: "mystery", modelId: "mystery-1", apiModelId: null },
            { providerId: "anthropic", modelId: "claude-legacy-2", apiModelId: "claude-legacy-2" },
        ]) {
            const { observed, registry, decision } = await readThrough(identity)
            assert.equal(
                parseOrdinaryCounterEpoch(observed.epoch)?.bodyProfileId,
                registry.legacy.profileId,
                JSON.stringify(identity),
            )
            assert.equal(decision.kind, "declared-fallback", JSON.stringify(identity))
        }
    })

    it("a class proxy counts with its counter but is reported as a DECLARED FALLBACK, not validated", async () => {
        // EP-G's whole point: the value is modern-counted, and the label still must not claim
        // exact-model validation. Without the mapping this returns `validated` at step 6.
        const policy: ClassProxyPolicy = {
            id: "test-only-generation-class",
            bodyProfileId: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
            evidenceRef: "testing/model-tokenizers/cp-ctx-058/test-only-class-evidence.md",
            matches: (identity) => identity.modelId.startsWith("claude-future-"),
        }
        const { observed, selected, decision } = await readThrough(
            { providerId: "anthropic", modelId: "claude-future-9", apiModelId: "claude-future-9" },
            { classProxies: [policy] },
        )
        assert.equal(
            parseOrdinaryCounterEpoch(observed.epoch)?.bodyProfileId,
            selected.profileId,
            "the class proxy really did count with the modern counter",
        )
        assert.equal(decision.kind, "declared-fallback")

        // CONFUSABLE POSITIVE: the same registry, the same counter, an EXACT identity -> validated.
        // Same executable, opposite label: the assertion discriminates admission, not arithmetic.
        const exact = await readThrough(DIRECT_OPUS, { classProxies: [policy] })
        assert.equal(exact.decision.kind, "validated")
        assert.equal(
            parseOrdinaryCounterEpoch(exact.observed.epoch)?.bodyProfileId,
            selected.profileId,
        )
    })
})

/**
 * CP-ctx-058 B-L6 - T2: the four MEASURED hosted routes select their own profile, through the REAL
 * producer; the unmeasured ones still reach the declared fallback.
 *
 * THIS BLOCK HAS NOW ASSERTED THREE DIFFERENT THINGS, and the sequence is the evidence story. L8a
 * asserted three open-weight routes resolving at step 1 to vendored-vocabulary profiles, with
 * Gemini 3.1 Pro resolving at step 2 to Gemma-4. L9-U inverted it: the user's 2026-09-18 ruling
 * withdrew that runtime form, so all of them reached `no-qualified-profile`. B-L6 inverts it again
 * — but NOT back to L8a's position, and the difference is the whole point. L8a qualified these
 * routes on OFFLINE CONFORMANCE, which establishes that the RULE is right and says nothing about
 * what a gateway serves. B-L6 measured the GATEWAY, per route, by provider input-usage
 * differencing against a fixed control. So the selections return on a different KIND of evidence
 * than the one that was withdrawn, and they return as `exact` rather than `class-proxy`.
 *
 * TWO POPULATIONS, KEPT APART DELIBERATELY. The four measured routes resolve at step 1 to their
 * own compact profile. `google/antigravity-gemini-3.1-pro` remains UNREGISTERED — it was never
 * measured, and its `gemini-3.1-pro-preview` identity is the arm that matters, because `google`
 * does not corroborate and step 2 is therefore SKIPPED rather than reached and found empty.
 * Asserting only the promoted population would leave the refusal path untested, and a suite that
 * qualified everything would pass it.
 */
describe("CP-ctx-058 B-L6 - T2: the measured hosted routes through observeReadingCurrency", () => {
    /** Route -> the profile ITS OWN campaign qualified. Wrong-binding is the failure to catch. */
    for (const [providerId, modelId, bodyProfileId, evidenceFile] of [
        ["opencode", "kimi-k3", "kimiK3Compact", "phase-b-hosted-parity-kimi-20260919.json"],
        ["opencode-go", "glm-5.3", "glm53Compact", "phase-b-hosted-parity-glm53-20260919.json"],
        [
            "opencode-go",
            "deepseek-v4-pro",
            "deepseekV4ProCompact",
            "phase-b-hosted-parity-deepseek-20260919.json",
        ],
        // B-L6b — the route PRODUCTION runs, measured on its own 16-request lane. It is the first
        // row here that shares a PROFILE with the row above it, which is what makes the
        // `evidenceFile` assertion below load-bearing rather than incidental: binding is identical
        // on both rows, so only the evidence distinguishes a measured route from an inherited one.
        [
            "opencode-go",
            "deepseek-v4.1-flash",
            "deepseekV4ProCompact",
            "phase-b-roster-parity-deepseek-v41-flash-retry-20260919.json",
        ],
        // B-L6c — the SECOND shared-profile row, and the strongest case for the `evidenceFile`
        // assertion above it. This route shares `glm-5.3`'s profile AND its published tokenizer is
        // byte-identical to `glm-5.3`'s, so BOTH of the marks that usually distinguish a route are
        // shared and only the evidence file separates measured from inherited. It is also the first
        // row qualified on a DIFFERENT INSTRUMENT from every other row here: this gateway's envelope
        // drifts (~2 tokens/hour, measured), which refutes envelope-differencing outright, so it was
        // qualified by a frame-consistency rule committed before the run — target spread 1 against
        // the nearest rival's 30.
        [
            "opencode-go",
            "glm-5.3-flash",
            "glm53Compact",
            "phase-b-roster-frame-consistency-glm53-flash-20260919.json",
        ],
    ] as const) {
        it(`${providerId}/${modelId} is MEASURED and selects ${bodyProfileId}`, async () => {
            const identity = { providerId, modelId, apiModelId: null }
            const { observed, registry, decision } = await readThrough(identity)
            const selection = registry.selectPreferred(identity)
            assert.equal(selection.admission, "exact")
            // STEP 1, not step 2. These routes report no trustworthy API identity, so the answer
            // must come from the route's own measurement rather than from a model row it matched.
            assert.equal(selection.basis, "route-qualification")
            assert.notEqual(selection.counter, registry.legacy)
            assert.equal(selection.counter.profileId, bodyProfileId)
            // EP-4: an exact route is keyed at itself and inherits no family's policy.
            assert.equal(selection.classProxyId, null)
            // ITS OWN evidence, named rather than merely non-null: a shared campaign is not a
            // shared qualification, and the file is what distinguishes them.
            assert.ok(
                selection.evidenceRef?.endsWith(evidenceFile),
                selection.evidenceRef ?? "null",
            )
            // Nothing fell back: not `engine-not-prepared`, not `engine-unavailable`, not
            // `no-qualified-profile`. A promoted route that silently failed to load would show up
            // here rather than as a quietly legacy count.
            assert.equal(selection.fallbackCause, null)
            // It really counted with THAT counter. The epoch is what proves the `exact` label is
            // not decorating a legacy number.
            assert.equal(parseOrdinaryCounterEpoch(observed.epoch)?.bodyProfileId, bodyProfileId)
            assert.notEqual(
                parseOrdinaryCounterEpoch(observed.epoch)?.bodyProfileId,
                registry.legacy.profileId,
            )
            assert.equal(decision.kind, "validated")
        })
    }

    it("google/antigravity-gemini-3.1-pro is UNMEASURED and takes the declared fallback", async () => {
        // THE REFUSAL ARM, retained from L9-U unchanged. Gemini 3.1 reports a corroborated-LOOKING
        // identity; `google` does not corroborate, so step 2 is SKIPPED rather than reached and
        // found empty. It is also the sibling case for the promoted 3.8 route below — same
        // provider, same family, no measurement, no qualification.
        const identity = {
            providerId: "google",
            modelId: "antigravity-gemini-3.1-pro",
            apiModelId: "gemini-3.1-pro-preview",
        }
        const { observed, registry, decision } = await readThrough(identity)
        const selection = registry.selectPreferred(identity)
        assert.equal(selection.admission, "unavailable")
        assert.equal(selection.basis, "declared-fallback")
        assert.equal(selection.counter, registry.legacy)
        assert.equal(selection.classProxyId, null)
        assert.equal(selection.evidenceRef, null)
        // NOT `engine-not-prepared`: there is no profile to prepare, so the cause is "nothing
        // qualified this" rather than "something qualified it and failed to load".
        assert.equal(selection.fallbackCause, "no-qualified-profile")
        assert.equal(
            parseOrdinaryCounterEpoch(observed.epoch)?.bodyProfileId,
            registry.legacy.profileId,
        )
        assert.equal(decision.kind, "declared-fallback")
    })

    it("THE DISCRIMINATOR: a CORROBORATED-MODEL identity reaches exact by a different step", async () => {
        // Same registry, same trip, same `validated` answer reached through step 2 instead of step
        // 1. At L9-U this leaf discriminated qualified-from-nothing; after B-L6 the routes above
        // are themselves qualified, so what it now discriminates is the PATH: a Claude identity
        // must still resolve on its corroborated API model rather than being swept up by the
        // route-first branch that four new entries just widened.
        const { decision, registry } = await readThrough(DIRECT_OPUS)
        assert.equal(decision.kind, "validated")
        assert.equal(registry.selectPreferred(DIRECT_OPUS).basis, "corroborated-model")
        assert.equal(
            decision.kind === "validated" ? decision.classProxyId : "MISSING",
            null,
            "an exact registration is keyed at its own identity and names no policy",
        )
    })

    it("Gemini 3.8 Flash is MEASURED: exact on BOTH arms of the corrected trace", async () => {
        // Design Rev 2 section 6 corrected Rev 1's trace, which claimed a route `null` forces
        // `claimedApiModelId` null. It does not: `route?.apiModelId ?? identity.apiModelId` falls
        // through to a live non-null identity. BOTH ARMS ARE STILL THE POINT, and B-L6 sharpens
        // rather than retires them: the route now self-qualifies at step 1, so the non-null arm
        // must reach the SAME measured profile by never consulting step 2 at all. If the route
        // qualification were dropped, the null arm would fall back and the non-null arm could
        // inherit some future Gemini row's evidence through a namespace match — two different
        // failures, which is why one arm cannot stand for the other.
        for (const apiModelId of [null, "gemini-3.8-flash-preview"]) {
            const identity = {
                providerId: "google",
                modelId: "antigravity-gemini-3.8-flash-high",
                apiModelId,
            }
            const { registry, decision } = await readThrough(identity)
            const selection = registry.selectPreferred(identity)
            assert.equal(selection.admission, "exact", String(apiModelId))
            assert.equal(selection.basis, "route-qualification", String(apiModelId))
            assert.equal(selection.counter.profileId, "gemma4E4bItCompact", String(apiModelId))
            assert.equal(selection.classProxyId, null, String(apiModelId))
            assert.equal(selection.fallbackCause, null, String(apiModelId))
            assert.ok(
                selection.evidenceRef?.endsWith("phase-b-hosted-parity-gemma4-20260919.json"),
                String(apiModelId),
            )
            assert.equal(decision.kind, "validated", String(apiModelId))
        }
    })

    it("NO FAMILY INHERITANCE: the deliberately-absent siblings of promoted routes earn nothing", async () => {
        // EP-4 where it is most tempting. Each identity below is one route-id token away from a
        // MEASURED route, and none of them earned a registration.
        //
        //  - `opencode-go/glm-5.3-air` is THE case this leaf now exists for, and it is FICTITIOUS
        //    by design. It preserves the maximum-temptation shape its predecessors had — one
        //    route-id token from a measured route, sharing the `opencode-go/glm-` prefix — without
        //    the defect that cost this leaf two subjects in two landings: a real route can be
        //    measured, and once measured and registered it stops being a negative. A fictitious
        //    one cannot be promoted out from under the probe.
        //  - the three Gemini tiers differ from the measured `-high` only in the suffix, and the
        //    tier is baked into the route id.
        //  - `opencode-go/some-other-model` is the open-ended case: no catch-all exists at all.
        //
        // ⚠ `glm-5.3-flash` IS NO LONGER A MEMBER, for exactly the reason `deepseek-v4.1-flash`
        // stopped being one at B-L6b, and neither removal is a weakening. Its envelope-differencing
        // lane really was refuted — the envelope was not constant (149 vs 148 on byte-identical
        // controls) — but B-L6c then measured it on a FRAME-CONSISTENCY rule built for a drifting
        // envelope, committed before the run, and it passed with a margin of 29 over the nearest
        // rival. It is registered on its own evidence and asserted in the B-L6c block above. A
        // route that earns a registration necessarily leaves this list; that is what earning one
        // means. What did NOT change is the rule this leaf guards: its table was digest-identical
        // to `glm-5.3`'s throughout, and that never qualified it — the measurement did.
        for (const [providerId, modelId] of [
            ["opencode-go", "glm-5.3-air"],
            ["google", "antigravity-gemini-3.8-flash-low"],
            ["google", "antigravity-gemini-3.8-flash-medium"],
            ["google", "antigravity-gemini-3.8-flash-tiered"],
            ["opencode-go", "some-other-model"],
        ] as const) {
            const identity = { providerId, modelId, apiModelId: null }
            const label = `${providerId}/${modelId}`
            const { registry, decision } = await readThrough(identity)
            const selection = registry.selectPreferred(identity)
            assert.equal(selection.counter, registry.legacy, label)
            assert.equal(selection.admission, "unavailable", label)
            assert.equal(selection.fallbackCause, "no-qualified-profile", label)
            assert.equal(selection.evidenceRef, null, label)
            assert.equal(selection.classProxyId, null, label)
            assert.equal(decision.kind, "declared-fallback", label)
        }
    })

    it("WRONG PROVIDER: a Phase-B model NAME on another gateway earns nothing", async () => {
        // Route keys are provider-scoped, so `openrouter/glm-5.3` is a different route from
        // `opencode-go/glm-5.3`. A name is not evidence of the backing model; admitting on one
        // would be the uncorroborated-proxy admission EP-B's ordering exists to refuse.
        //
        // THE RE-ADDITION IT GUARDED AGAINST HAS NOW HAPPENED, which is what gives this leaf its
        // sharpest form yet. `opencode-go/glm-5.3` IS measured and registered, and `opencode` IS a
        // registered provider (for `kimi-k3`) — so the `opencode` arm below is now a genuine
        // near-miss rather than a distant one: the provider is known, the model name is known, and
        // the PAIR was never measured. B-L6 keyed by provider exactly as L8a did, and this is what
        // proves it.
        for (const providerId of ["openrouter", "some-proxy", "opencode"]) {
            const identity = { providerId, modelId: "glm-5.3", apiModelId: null }
            const { registry } = await readThrough(identity)
            const selection = registry.selectPreferred(identity)
            assert.equal(selection.counter, registry.legacy, providerId)
            assert.equal(selection.fallbackCause, "no-qualified-profile", providerId)
            assert.equal(selection.classProxyId, null, providerId)
        }
    })
})

/**
 * CP-ctx-058 L1a FIXES — the three defects the post-L1a audit reproduced through real producers.
 *
 * Each was invisible to the L1a suite, and each was invisible for the same reason: a guard that
 * could not fail. A non-null check on a corroboration record, a type that constrains literals but
 * not runtime strings, and an admission question answered by a global table instead of the registry
 * that made the selection. So each case below is a PAIR whose two halves differ only in the thing
 * the guard is supposed to discriminate.
 */
describe("CP-ctx-058 L1a fixes — admission is decided by the registry that selected", () => {
    /** A route that qualifies itself and defers to nothing — the normal Phase-B hosted-route case. */
    const selfQualifyingRoute: RouteRegistration = {
        providerId: "anthropic",
        modelId: "house-alias-5",
        apiModelId: null,
        corroboration: null,
        bodyProfileId: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
        admission: "qualified-proxy",
        evidenceRef: "testing/model-tokenizers/cp-ctx-058/test-only-route-evidence.md",
    }
    const routes = new Map([[routeKey("anthropic", "house-alias-5"), selfQualifyingRoute]])

    it("FIX 1: a self-qualified route is not overruled by the admission state of an echoed API name", async () => {
        // THE DEFECT, EXACTLY. `isUnadmittedRegisteredModel` consulted the GLOBAL registration
        // table, so the same route, same executable and same admission answered differently
        // according to which `apiModelId` the provider happened to echo. The route qualified
        // itself; it relies on no API identity at all, so no API name may revoke it.
        // SUPERSEDED SUBJECT, TWICE: the echoed unadmitted name was `claude-sonnet-5` until L2b
        // admitted it, then `claude-fable-5-1` until L7 admitted that too. The echoed name only
        // ever needed to be an id the GLOBAL table declines, so it is now injected rather than
        // borrowed from the product - the defect this case pins is about consulting that table at
        // all, and it must stay checkable when every shipped model is admitted.
        const unadmittedEcho = await readThrough(
            { providerId: "anthropic", modelId: "house-alias-5", apiModelId: UNADMITTED_PROBE_ID },
            { routes, registrations: REGISTRATIONS_WITH_UNADMITTED },
        )
        // Same registry as the unadmitted arm, deliberately. The assertion below is an INVARIANCE
        // between these two paths, so they must differ in exactly one thing - the echoed name. The
        // injected table is production plus one entry `claude-opus-5` never consults, so passing it
        // to both removes a confound rather than adding one.
        const admittedEcho = await readThrough(
            { providerId: "anthropic", modelId: "house-alias-5", apiModelId: "claude-opus-5" },
            { routes, registrations: REGISTRATIONS_WITH_UNADMITTED },
        )

        // Both really did resolve through the ROUTE, with the modern counter.
        for (const r of [unadmittedEcho, admittedEcho]) {
            assert.equal(
                r.registry.selectPreferred(r.observed.identity).basis,
                "route-qualification",
            )
            assert.equal(
                parseOrdinaryCounterEpoch(r.observed.epoch)?.bodyProfileId,
                r.selected.profileId,
            )
        }
        // THE INVARIANCE IS THE ASSERTION. Before the fix these two disagreed.
        assert.equal(unadmittedEcho.decision.kind, "validated")
        assert.equal(admittedEcho.decision.kind, "validated")
        assert.equal(unadmittedEcho.decision.kind, admittedEcho.decision.kind)

        // CONFUSABLE NEGATIVE, SAME PATH: no self-qualifying route, so the genuinely unadmitted
        // registration is NOT validated. The fix must not be a blanket removal of the refusal.
        //
        // WHY `declared-fallback` AND NOT `unavailable` — this is the honest outcome, and asserting
        // otherwise would have been a fixture fighting the design. Through the REAL registry an
        // unadmitted model counts with the LEGACY counter, so the accepted epoch IS legacy and
        // step 4 answers `declared-fallback` before step 5 is ever reached. `unavailable` with
        // `provisionalRegistration` is the RETAINED-descriptor case: a session still holding a
        // MODERN epoch while the registry declines the model. The real registry cannot be talked
        // into that disagreement on demand — it needs an injected pair — so it is staged in
        // `cp047-census-valuation.test.ts`'s PAIR test, which this landing updated to reach the
        // limb through `fallbackCause` and which now also pins the limb ORDER.
        const genuinelyUnadmitted = await readThrough(
            {
                providerId: "anthropic",
                modelId: UNADMITTED_PROBE_ID,
                apiModelId: UNADMITTED_PROBE_ID,
            },
            { registrations: REGISTRATIONS_WITH_UNADMITTED },
        )
        assert.equal(genuinelyUnadmitted.decision.kind, "declared-fallback")
        assert.notEqual(
            genuinelyUnadmitted.decision.kind,
            unadmittedEcho.decision.kind,
            "route-qualified and genuinely-unadmitted must not collapse onto one outcome",
        )
        // And the registry itself names WHY, discriminably — not as prose.
        assert.equal(
            genuinelyUnadmitted.registry.selectPreferred(genuinelyUnadmitted.observed.identity)
                .fallbackCause,
            "registered-not-admitted",
        )
    })

    it("FIX 2: corroboration must COVER reported model identity; a record that exists is not enough", async () => {
        const gatewayWith = (corroboration: IdentityCorroboration) =>
            new Map([
                [
                    routeKey("trusted-gw", "passthrough"),
                    {
                        providerId: "trusted-gw",
                        modelId: "passthrough",
                        apiModelId: null,
                        corroboration,
                    } satisfies RouteRegistration,
                ],
            ])
        const echoes = {
            providerId: "trusted-gw",
            modelId: "passthrough",
            apiModelId: "claude-opus-5",
        }

        // COVERING scope -> the echoed identity reaches the model registration.
        const covering = await registryWith({
            routes: gatewayWith({
                source: "registered-gateway-attestation",
                scope: "reported-api-model-id",
                namespace: "claude",
            }),
        })
        const admitted = covering.registry.selectPreferred(echoes)
        assert.equal(admitted.counter, covering.selected)
        assert.equal(admitted.admission, "exact")

        // NON-COVERING scope, everything else identical. Before the fix this was admitted too,
        // because the gate only asked whether a corroboration object existed.
        const narrow = await registryWith({
            routes: gatewayWith({
                source: "registered-gateway-attestation",
                scope: "route-identity-only",
                namespace: "claude",
            }),
        })
        const refused = narrow.registry.selectPreferred(echoes)
        assert.equal(refused.counter, narrow.registry.legacy)
        assert.equal(refused.admission, "unavailable")
        assert.match(refused.reason ?? "", /route-identity-only/)
        assert.match(refused.reason ?? "", /does not cover/)

        // An unrecognised source is refused even when the scope string looks right — the union is
        // checked at runtime, not merely declared.
        assert.equal(
            corroboratesReportedApiModelId(
                {
                    source: "not-a-registered-source",
                    scope: "reported-api-model-id",
                    namespace: "claude",
                } as unknown as IdentityCorroboration,
                "claude-opus-5",
            ),
            false,
        )
        assert.equal(
            corroboratesReportedApiModelId(
                {
                    source: "configured-provider-id",
                    scope: "reported-api-model-id",
                    namespace: "claude",
                },
                "claude-opus-5",
            ),
            true,
        )
        // AND THE NAMESPACE LIMB, through the same call: everything else identical, an identity the
        // provider does not serve. Without this the two assertions above pass under a gate that
        // ignores the reported identity entirely.
        assert.equal(
            corroboratesReportedApiModelId(
                {
                    source: "configured-provider-id",
                    scope: "reported-api-model-id",
                    namespace: "gpt",
                },
                "claude-opus-5",
            ),
            false,
        )
    })

    it("FIX 3: an admitted record must actually NAME its profile and evidence", async () => {
        // The union makes this unwritable as a literal; it does not make `""` uninhabitable. CP A1
        // requires a non-empty `evidenceRef` that resolves to committed fixtures, so emptiness is
        // an admission condition — the guard the retired `registry.ts` gate carried as `.length > 0`.
        const unevidenced = {
            apiModelId: "claude-opus-5",
            admission: "exact",
            bodyProfileId: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
            evidenceRef: "",
        } as unknown as ModelProfileRegistration
        assert.equal(isQualifiedRegistration(unevidenced), false, "empty evidence is not evidence")
        assert.equal(
            isQualifiedRegistration({
                ...unevidenced,
                bodyProfileId: "",
            } as ModelProfileRegistration),
            false,
        )
        // POSITIVE COUNTERPART through the same predicate.
        assert.equal(
            isQualifiedRegistration(
                MODEL_REGISTRATIONS.get("claude-opus-5") as ModelProfileRegistration,
            ),
            true,
        )

        // And it must hold through the REAL registry, not only the predicate.
        //
        // ⚠ STRENGTHENED AT L8a (design Rev 2 §7): the registry now validates EVERY registered row
        // at CONSTRUCTION, so a malformed row no longer survives to be declined at lookup — it
        // fails the registry outright. The duty is unchanged and the enforcement is earlier: an
        // unevidenced record must not be admitted. Previously this shape constructed happily and
        // degraded to `registered-not-admitted` only when an identity happened to reach it, which
        // is to say a malformed DORMANT row reached production intact.
        await assert.rejects(
            () =>
                createOrdinaryCounterRegistry({
                    legacyCounter: LEGACY_BODY_COUNTER,
                    logger: noopLogger,
                    selectedCounterLoader: async () => modernCounter(),
                    registrations: new Map([["claude-opus-5", unevidenced]]),
                }),
            (error: unknown) => {
                assert.ok(error instanceof TypeError)
                assert.match(error.message, /supplies an empty evidenceRef/)
                return true
            },
            "a malformed registration must fail construction, not a live count",
        )

        // THE CONFUSABLE CONTRAST, and the reason the rejection above is about MALFORMEDNESS rather
        // than about being unadmitted. A WELL-FORMED unadmitted row still constructs, and still
        // yields the discriminable `registered-not-admitted` at lookup — the finding an observation
        // holding a retained modern descriptor has to refuse specifically. Without this, the
        // rejection would be equally consistent with "the registry now refuses anything it will not
        // admit", which is false.
        const wellFormedUnadmitted = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: noopLogger,
            selectedCounterLoader: async () => modernCounter(),
            registrations: new Map([
                [
                    "claude-opus-5",
                    { apiModelId: "claude-opus-5", admission: "unavailable" as const },
                ],
            ]),
        })
        const declined = wellFormedUnadmitted.selectPreferred(DIRECT_OPUS)
        assert.equal(declined.counter, wellFormedUnadmitted.legacy)
        assert.equal(declined.fallbackCause, "registered-not-admitted")

        // ABSENT vs SUPPLIED-BUT-EMPTY are different findings. A member never supplied means the
        // route defers; a member supplied as "" is malformed and must never be read as deference.
        assert.equal(
            routeSelfQualification({
                providerId: "p",
                modelId: "m",
                apiModelId: null,
                corroboration: null,
            }),
            null,
            "wholly absent trio defers to the corroborated model",
        )
        // THE REGRESSION GUARD. The old predicate tested `length > 0` when deciding PRESENCE, so
        // this exact shape — one member supplied as "" and the rest absent — counted as a wholly
        // absent trio and returned `null` SILENTLY: an unevidenced route acquiring deference by
        // omission. It must now refuse. (It refuses as half-qualified, which is the primary defect
        // here; the empty-member message belongs to the all-three-supplied case below.)
        assert.throws(
            () =>
                routeSelfQualification({
                    providerId: "p",
                    modelId: "m",
                    apiModelId: null,
                    corroboration: null,
                    bodyProfileId: "",
                } as RouteRegistration),
            /half-qualified/,
            "a supplied-but-empty member is malformed, not absent - it must never return null",
        )
        // ALL THREE SUPPLIED, one of them empty: this is the case the emptiness check owns, and it
        // is distinct from the half-qualified shape above.
        assert.throws(
            () => routeSelfQualification({ ...selfQualifyingRoute, bodyProfileId: "" }),
            /empty bodyProfileId/,
        )
        assert.throws(
            () =>
                routeSelfQualification({
                    ...selfQualifyingRoute,
                    evidenceRef: "",
                }),
            /empty evidenceRef/,
        )
    })
})

describe("CP-ctx-058 L3 — T2: the GPT roster, the class policy, and their confusables", () => {
    const O200K = "o200kBaseLiteral"

    it("selects o200k for every roster route at step 1, but NOT on the same admission", async () => {
        // RE-AIMED AT L7, and deliberately made stronger rather than merely made to pass.
        //
        // This case used to loop all three routes asserting ONE admission, which it could only do
        // while no registered GPT route was exact: with a uniform roster it could not distinguish
        // "route-qualified at step 1" from "class-proxy", because every route answered both the
        // same way. L7 measured `gpt-6-astra` and `gpt-5.6-sol` on their own OAuth routes and left
        // `gpt-5.6-terra` unmeasured, so the roster now carries a real contrast and this case
        // asserts the CONTRAST. A future change that collapsed the roster back onto one admission —
        // in either direction — now fails here, which the previous form could not detect.
        //
        // Everything the routes still SHARE is asserted for all three, unchanged: step-1
        // route-qualification, the o200k profile, no fallback cause, a non-empty evidenceRef, and
        // an epoch proving o200k really did the counting rather than merely being reported.
        const shared = async (modelId: string) => {
            const identity = { providerId: "openai", modelId, apiModelId: null }
            const { registry, observed, decision } = await readThrough(identity)
            const selection = registry.selectPreferred(identity)

            assert.equal(selection.basis, "route-qualification", modelId)
            assert.equal(selection.counter.profileId, O200K, modelId)
            assert.equal(selection.fallbackCause, null, modelId)
            assert.ok((selection.evidenceRef ?? "").length > 0, modelId)
            // It really counted with o200k, not merely reported it.
            assert.equal(parseOrdinaryCounterEpoch(observed.epoch)?.bodyProfileId, O200K, modelId)
            return { selection, decision }
        }

        // The two routes L7 measured: exact, `validated`, and citing their OWN route evidence
        // rather than the shared o200k adapter record.
        for (const modelId of ["gpt-6-astra", "gpt-5.6-sol"]) {
            const { selection, decision } = await shared(modelId)
            assert.equal(selection.admission, "exact", modelId)
            assert.equal(decision.kind, "validated", modelId)
            assert.equal(selection.classProxyId, null, modelId)
            assert.match(selection.evidenceRef ?? "", /gpt-exact-route-post-relogin/, modelId)
        }

        // THE DISCRIMINATING NEGATIVE: same provider, same profile, same step-1 basis, never
        // measured. It must still be a class proxy that names its policy, or "exact" above would
        // be indistinguishable from "whatever the registry happens to return".
        const terra = await shared("gpt-5.6-terra")
        assert.equal(terra.selection.admission, "class-proxy")
        assert.equal(terra.decision.kind, "declared-fallback")
        assert.equal(terra.selection.classProxyId, "gpt-generation-class-o200k")
        assert.match(terra.selection.evidenceRef ?? "", /o200k-reference-conformance/)
    })

    it("catches an UNREGISTERED generation-class successor, by a different basis", async () => {
        // The catch-all arm. Same profile and admission as a named route, reached at step 3 — which is
        // what stops the next GPT successor silently dropping to Claude-2, the CP-055 `26308a6`
        // regression in its ordinary-counting form.
        const identity = { providerId: "openai", modelId: "gpt-7-preview", apiModelId: null }
        const { registry, decision } = await readThrough(identity)
        const selection = registry.selectPreferred(identity)
        assert.equal(selection.basis, "class-proxy")
        assert.equal(selection.admission, "class-proxy")
        assert.equal(selection.counter.profileId, O200K)
        assert.equal(decision.kind, "declared-fallback")
    })

    it("CONFUSABLE: the same model name on a NON-OpenAI provider stays on the declared fallback", async () => {
        // THE DISCRIMINATING CONTROL for provider scoping, and the reason the ordinary policy is
        // stricter than the overflow resolver's name-only match. Every arm of the overflow resolver
        // over-projects by construction, so a name match there is safe; ordinary counting has no such
        // cushion, and admitting on a NAME would let any gateway inherit o200k's qualification —
        // exactly the uncorroborated-proxy admission EP-B's ordering exists to refuse.
        for (const providerId of ["opencode", "opencode-go", "mystery"]) {
            const identity = { providerId, modelId: "gpt-6-astra", apiModelId: null }
            const { registry, observed, decision } = await readThrough(identity)
            const selection = registry.selectPreferred(identity)
            assert.equal(selection.basis, "declared-fallback", providerId)
            assert.equal(selection.counter, registry.legacy, providerId)
            assert.equal(
                parseOrdinaryCounterEpoch(observed.epoch)?.bodyProfileId,
                registry.legacy.profileId,
                providerId,
            )
            assert.equal(decision.kind, "declared-fallback", providerId)
        }
    })

    it("CONFUSABLE: a cl100k-era OpenAI model is deliberately NOT in the generation class", async () => {
        // `gpt-3.5` / `gpt-4` are excluded on purpose: they are cl100k-era, so selecting o200k for them
        // would be a wrong rule rather than a missing one.
        for (const modelId of ["gpt-4", "gpt-3.5-turbo"]) {
            const identity = { providerId: "openai", modelId, apiModelId: null }
            const { registry } = await readThrough(identity)
            const selection = registry.selectPreferred(identity)
            assert.equal(selection.counter, registry.legacy, modelId)
            assert.equal(selection.basis, "declared-fallback", modelId)
        }
    })

    it("CONFUSABLE: a gateway ECHOING a roster model name earns nothing from that name", async () => {
        // The route key is provider-scoped, so `opencode-go/gpt-6-astra` is a different route from
        // `openai/gpt-6-astra` — and an echoed `apiModelId` cannot reach a model registration that
        // does not exist. Both doors closed, one assertion.
        // ⚠ MODEL NAME CHANGED AT L8a: `glm-5.3` now names a registered Phase-B route, which would
        // satisfy every assertion below for the wrong reason.
        const identity = {
            providerId: "opencode-go",
            modelId: "unregistered-gateway-model",
            apiModelId: "gpt-6-astra",
        }
        const { registry, decision } = await readThrough(identity)
        const selection = registry.selectPreferred(identity)
        assert.equal(selection.counter, registry.legacy)
        assert.notEqual(selection.admission, "class-proxy")
        assert.equal(selection.fallbackCause, "no-qualified-profile")
        assert.equal(decision.kind, "declared-fallback")
    })

    it("NAMESPACE: an `openai` route reporting a Claude identity does NOT reach exact Claude", async () => {
        // ⚠ THE AUDIT'S PROBE. Under provider-level corroboration alone, an `openai/…` route reporting
        // `claude-opus-5` reached the Claude registration at step 2 and was admitted as EXACT — a
        // first-party provider vouching for a model it does not serve. Corroboration now carries the
        // identity namespace it can speak for, so the report is uncorroborated and step 2 is skipped.
        const identity = { providerId: "openai", modelId: "mystery-1", apiModelId: "claude-opus-5" }
        const { registry, decision } = await readThrough(identity)
        const selection = registry.selectPreferred(identity)
        assert.notEqual(selection.admission, "exact")
        assert.equal(selection.counter, registry.legacy)
        assert.match(selection.reason ?? "", /outside that namespace/)
        assert.equal(decision.kind, "declared-fallback")

        // CONFUSABLE POSITIVE through the same gate: the same reported identity on the provider that
        // DOES serve it is still exact. The assertion discriminates the namespace, not the identity.
        const claude = await readThrough(DIRECT_OPUS)
        assert.equal(claude.registry.selectPreferred(DIRECT_OPUS).admission, "exact")
    })

    it("NAMESPACE: an `anthropic` route reporting a GPT identity does NOT reach o200k", async () => {
        const identity = {
            providerId: "anthropic",
            modelId: "mystery-2",
            apiModelId: "gpt-6-astra",
        }
        const { registry } = await readThrough(identity)
        const selection = registry.selectPreferred(identity)
        assert.notEqual(selection.counter.profileId, "o200kBaseLiteral")
        assert.equal(selection.counter, registry.legacy)
        assert.match(selection.reason ?? "", /outside that namespace/)
    })

    it("SCOPE, NOT DEFECT: the class policy keys on ROUTE SPELLING, not the reported model", async () => {
        // Recorded because it looks like a hole and is not one. The generation-class policy is a
        // proxy keyed on the CONFIGURED ROUTE: `openai/gpt-9-future` selects o200k even while
        // reporting a cl100k-era `gpt-4`, because what it claims is "this configured route is in the
        // GPT generation class", never "the reported model is". Widening it to the reported identity
        // would let an echoed name drive counter selection — the uncorroborated-proxy admission
        // EP-B's ordering exists to refuse. The namespace gate above is what keeps the two apart.
        const identity = { providerId: "openai", modelId: "gpt-9-future", apiModelId: "gpt-4" }
        const { registry } = await readThrough(identity)
        const selection = registry.selectPreferred(identity)
        assert.equal(selection.basis, "class-proxy")
        assert.equal(selection.counter.profileId, "o200kBaseLiteral")
        assert.equal(selection.admission, "class-proxy", "still a proxy, never promoted to exact")
    })

    it("REGRESSION: adding the GPT policy leaves Claude selection exactly where L2b put it", async () => {
        // The production class-proxy default is no longer empty, and it is consulted at step 3 — after
        // route and corroborated-model resolution. This asserts it cannot reorder those.
        const { registry, decision } = await readThrough(DIRECT_OPUS)
        const selection = registry.selectPreferred(DIRECT_OPUS)
        assert.equal(selection.basis, "corroborated-model")
        assert.equal(selection.admission, "exact")
        assert.equal(selection.counter.profileId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId)
        assert.equal(decision.kind, "validated")
    })
})
