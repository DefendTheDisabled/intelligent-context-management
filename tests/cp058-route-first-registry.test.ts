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
    CLAUDE_MODEL_REGISTRATIONS,
    corroboratesReportedApiModelId,
    DEEPSEEK_V4_PRO_BODY_PROFILE_ID,
    GEMINI_3_1_GEMMA_CLASS_POLICY_ID,
    GEMMA_4_E4B_IT_BODY_PROFILE_ID,
    GLM_5_3_BODY_PROFILE_ID,
    KIMI_K3_BODY_PROFILE_ID,
    phaseBEvidenceRef,
    GPT_GENERATION_CLASS_POLICY_ID,
    HOSTED_OPEN_WEIGHT_CLASS_POLICY_ID,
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
import { createReadingProvenanceHandler, observeReadingCurrency } from "../lib/state/reading-provenance.js"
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
        registrations: CLAUDE_MODEL_REGISTRATIONS,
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
        registrations: CLAUDE_MODEL_REGISTRATIONS,
        routes: options.routes,
        synchronousFallback: false,
        profiles: [
            { descriptor: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR, load: async () => opus },
            { descriptor: CLAUDE_UTOK_V5_SONNET_DESCRIPTOR, load: async () => sonnet },
        ],
    })
    return { registry, opus, sonnet }
}

const DIRECT_OPUS = { providerId: "anthropic", modelId: "claude-opus-5", apiModelId: "claude-opus-5" }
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
        // registers `opencode-go/glm-5.3`, so the identity now resolves at STEP 1 to its own
        // qualified profile and reaches the legacy counter only because that engine is unprepared
        // in this registry. Every assertion below was still satisfied — `counter`, `admission`,
        // `basis` and `evidenceRef` are identical for both causes — so the case went on passing
        // while testing nothing it claims to. Only `fallbackCause` separates them, which is why it
        // is now asserted, and the model is one nothing registers.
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
        // THE CONFUSABLE THAT PROVES THE ABOVE DISCRIMINATES: a route Phase B DOES register reaches
        // the legacy counter through a different door, and the cause names it.
        const registeredButUnprepared = registry.selectPreferred({
            providerId: "opencode-go",
            modelId: "glm-5.3",
            apiModelId: "claude-opus-5",
        })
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
            [routeKey(corroboratingGateway.providerId, corroboratingGateway.modelId), corroboratingGateway],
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
                [routeKey(hosted.providerId, hosted.modelId), {
                    providerId: hosted.providerId,
                    modelId: hosted.modelId,
                    apiModelId: null,
                    corroboration: null,
                } satisfies RouteRegistration],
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
        // SUPERSEDED SUBJECT, SAME DUTY: this case used `claude-sonnet-5`, which L2b ADMITS. The
        // duty — that "registered and declined" is discriminable from "never heard of it" — is
        // unchanged, and Fable is now the registry's only registered-but-unadmitted id.
        const { registry } = await registryWith()
        const registered = registry.selectPreferred({
            providerId: "anthropic",
            modelId: "claude-fable-5-1",
            apiModelId: "claude-fable-5-1",
        })
        const unknown = registry.selectPreferred({
            providerId: "anthropic",
            modelId: "claude-nonesuch-7",
            apiModelId: "claude-nonesuch-7",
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
            () => registryWith({ routes: new Map([[routeKey("opencode", "half-qualified"), partial]]) }),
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
        await registryWith({ routes: new Map([[routeKey("opencode", "half-qualified"), complete]]) })
    })

    it("enforces the minting rule: a changed algorithm revision under a reused profileId is not admitted", async () => {
        // EP-D-ii — any changed rule/preprocessing/frame/asset mints a NEW profileId. Reusing the
        // id with different arithmetic identity must fail to load, not silently count.
        const mutated = createOrdinaryBodyCounter(
            { ...CLAUDE_UTOK_V5_OPUS_DESCRIPTOR, algorithmRevision: "utok-wasm-all-family-v1-tweaked" },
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
        assert.deepEqual(
            [...ROUTE_REGISTRATIONS.keys()].sort(),
            [
                "google/antigravity-gemini-3.8-flash-high",
                "opencode-go/deepseek-v4-pro",
                "opencode-go/glm-5.3",
                "opencode/kimi-k3",
                "openai/gpt-5.6-sol",
                "openai/gpt-5.6-terra",
                "openai/gpt-6-astra",
            ].sort(),
        )
        /** The one route that must NOT self-qualify — R-G2's bare route. */
        const BARE_ROUTE = "google/antigravity-gemini-3.8-flash-high"
        for (const [key, route] of ROUTE_REGISTRATIONS) {
            assert.equal(key, routeKey(route.providerId, route.modelId), "route key is its identity")
            const own = routeSelfQualification(route)
            if (key === BARE_ROUTE) {
                // A BARE route is the design's own way of saying "known, and no counter":
                // `RouteRegistration.admission` is typed `QualifiedAdmission` and cannot express
                // `unavailable`, so the absent trio is the expression. Asserted here so a later
                // author cannot quietly qualify it from the 3.1 mapping.
                assert.equal(own, null, `${key} must carry no self-qualification`)
                assert.equal(route.corroboration, null, `${key} must withdraw provider corroboration`)
                continue
            }
            assert.ok(own, `${key} must qualify itself; it reports no trustworthy API identity`)
            assert.equal(own.admission, "class-proxy", `${key} must not claim exact validation`)
            assert.ok(own.evidenceRef.length > 0)
            // A class-proxy route MUST name its policy — the L4a guard, now covering seven routes.
            assert.ok(own.classProxyId && own.classProxyId.length > 0, `${key} must name its policy`)
            // The open cell, asserted rather than assumed: an exact API identity would let step 2
            // qualify the model, and claiming one here is what L7/L8b must EARN, not inherit.
            assert.equal(route.apiModelId, null)
        }
        // THE TWO POLICY FAMILIES, kept apart deliberately. The GPT roster is admitted on the o200k
        // generation-class evidence; the three open-weight routes on offline conformance against
        // vendored official vocabularies. Different KINDS of evidence, so different policies.
        const byPolicy = new Map<string, string[]>()
        for (const [key, route] of ROUTE_REGISTRATIONS) {
            const own = routeSelfQualification(route)
            if (!own?.classProxyId) continue
            byPolicy.set(own.classProxyId, [...(byPolicy.get(own.classProxyId) ?? []), key].sort())
        }
        assert.deepEqual(
            [...byPolicy.keys()].sort(),
            [GPT_GENERATION_CLASS_POLICY_ID, HOSTED_OPEN_WEIGHT_CLASS_POLICY_ID].sort(),
        )
        assert.deepEqual(byPolicy.get(HOSTED_OPEN_WEIGHT_CLASS_POLICY_ID), [
            "opencode-go/deepseek-v4-pro",
            "opencode-go/glm-5.3",
            "opencode/kimi-k3",
        ])
        // ONE SHARED POLICY, THREE DISTINCT EVIDENCE REFERENCES. They are different rules over
        // different vocabularies conformed against different populations (210/229/1476 rows), so a
        // shared reference would let one rule's conformance stand in for another's — the same error
        // the two Claude facades are kept apart to avoid.
        const openWeightEvidence = ["opencode/kimi-k3", "opencode-go/glm-5.3", "opencode-go/deepseek-v4-pro"].map(
            (key) => routeSelfQualification(ROUTE_REGISTRATIONS.get(key)!)!.evidenceRef,
        )
        assert.equal(new Set(openWeightEvidence).size, 3, "three rules must cite three records")
        for (const ref of openWeightEvidence) {
            assert.match(ref, /^tests\/fixtures\/cp058-phase-b\/\w+\.json$/)
        }
        // AND NO CATCH-ALL. A prefix policy would let any model an `opencode-go` gateway names
        // inherit this qualification from a provider string alone.
        for (const policy of DEFAULT_CLASS_PROXIES) {
            assert.equal(
                policy.matches({ providerId: "opencode-go", modelId: "glm-5.3", apiModelId: null }),
                false,
                `${policy.id} must not pattern-match a hosted open-weight route`,
            )
        }
        // SUPERSEDED by L3: the corroborated-provider set was `["anthropic"]`. Same duty — only
        // first-party configured provider IDs corroborate a reported API identity — now including
        // `openai`, which changes nothing for GPT today (no `openai` model registration exists, so
        // step 2 finds none) and is what lets L7 promote by adding one.
        // SUPERSEDED by L8a: the corroborated-provider set was `["anthropic", "openai"]`. Same duty
        // — only first-party configured provider IDs corroborate a reported API identity — now
        // including `google`, which is what lets Gemini 3.1 be keyed at the MODEL rather than a
        // route. It grants nothing to the Gemma vocabulary: the `gemini` namespace matches only
        // hosted `gemini-…` identities.
        assert.deepEqual([...PROVIDER_CORROBORATION.keys()].sort(), ["anthropic", "google", "openai"])
        const admitted: string[] = []
        const evidence = new Map<string, string>()
        for (const [key, registration] of CLAUDE_MODEL_REGISTRATIONS) {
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
            evidence.set(own.bodyProfileId, own.evidenceRef)
        }
        // SUPERSEDED TWICE: first "the one admitted profile"; then L2b's Opus+Sonnet. L8a adds
        // `gemini-3.1-pro-preview` as the first MODEL-LEVEL class proxy — admitted on a documented
        // genai mapping to the Gemma-4 weights, not on parity with Google's hosted counter.
        assert.deepEqual(admitted, ["claude-opus-5", "claude-sonnet-5", "gemini-3.1-pro-preview"])
        const gemini = modelQualificationOf(
            CLAUDE_MODEL_REGISTRATIONS.get("gemini-3.1-pro-preview") as ModelProfileRegistration,
        )
        assert.equal(gemini?.admission, "class-proxy", "hosted parity is NOT established (B1 §8.2)")
        assert.equal(gemini?.classProxyId, GEMINI_3_1_GEMMA_CLASS_POLICY_ID)
        assert.notEqual(
            gemini?.classProxyId,
            HOSTED_OPEN_WEIGHT_CLASS_POLICY_ID,
            "an external documentary mapping is a different KIND of evidence from vendored-weight conformance",
        )

        // TWO RULES OVER ONE ASSET, so each cites ITS OWN conformance result. Sharing one reference
        // would let either rule's qualification stand in for the other's — which is precisely what
        // A2 qualifies the facades separately to prevent (3,095 body rows at family 2; 63
        // full-message rows at family 3 are different populations, not one).
        assert.deepEqual(
            [...evidence.keys()].sort(),
            ["claudeUtokV5Opus", "claudeUtokV5Sonnet", "gemma4E4bItLiteral"],
        )
        assert.notEqual(
            evidence.get("claudeUtokV5Opus"),
            evidence.get("claudeUtokV5Sonnet"),
            "two rules over one asset must not share one evidence reference",
        )
        assert.match(evidence.get("claudeUtokV5Opus") ?? "", /opus-profile2-conformance\.json$/)
        assert.match(evidence.get("claudeUtokV5Sonnet") ?? "", /sonnet-profile3-conformance\.json$/)

        // COHERENCE ACROSS THE TWO TABLES, which nothing else checks. The qualification table may
        // admit only a profile the registry actually REGISTERS. Admitting a name no loader provides
        // is not a construction error — it yields `engine-unavailable` at selection — so the
        // mismatch would reach production as a silent legacy fallback for a model we believe is
        // qualified. This is the assertion that would have caught a half-done L2b flip.
        const registeredProfiles = DEFAULT_PROFILE_REGISTRATIONS.map((p) => p.descriptor.profileId)
        for (const profileId of evidence.keys()) {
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
        assert.equal(evidence.has(SELECTED_CTOK_V5_OPUS_DESCRIPTOR.profileId), false)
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
        // ⚠ MODEL NAME CHANGED AT L8a for the reason recorded on the Opus case above: `glm-5.3` is
        // now a REGISTERED route, so it would reach legacy via `engine-not-prepared` and this case
        // would pass without testing name-inheritance at all.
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
        // ⚠ MODEL NAME CHANGED AT L8a: `glm-5.3` is a REGISTERED route from Phase B onward, so it
        // would reach legacy through `engine-not-prepared` and this case would stop testing
        // name-inheritance. The duty needs a model nothing registers.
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
 * CP-ctx-058 L8a — T2: the five Phase-B registrations, through the REAL producer.
 *
 * The coherence test above proves the TABLES are well formed. This proves production reaches the
 * registry with the identity it thinks it does, and that the registry's answer survives the trip to
 * the observation decision. Each admitting case is paired with a confusable that must reach a
 * different answer through the same path.
 */

/** The four Phase-B profiles with stub engines, so no 32 MB vocabulary loads in this suite. */
function phaseBStubProfiles(): OrdinaryCounterProfileRegistration[] {
    const phaseB = new Set([
        KIMI_K3_BODY_PROFILE_ID,
        GLM_5_3_BODY_PROFILE_ID,
        DEEPSEEK_V4_PRO_BODY_PROFILE_ID,
        GEMMA_4_E4B_IT_BODY_PROFILE_ID,
    ])
    return DEFAULT_PROFILE_REGISTRATIONS.map((entry) => {
        if (!phaseB.has(entry.descriptor.profileId)) return entry
        // +7 so the arithmetic is distinguishable from legacy, from `modernCounter` (+1) and from
        // `sonnetCounter` (+2): a case cannot pass by accidentally selecting a different stub.
        const stub = createOrdinaryBodyCounter(
            entry.descriptor,
            (text) => LEGACY_BODY_COUNTER.count(text) + 7,
        )
        return { descriptor: entry.descriptor, load: async () => stub }
    })
}

describe("CP-ctx-058 L8a — T2: the Phase-B routes through observeReadingCurrency", () => {
    for (const [providerId, modelId, bodyProfileId] of [
        ["opencode", "kimi-k3", KIMI_K3_BODY_PROFILE_ID],
        ["opencode-go", "glm-5.3", GLM_5_3_BODY_PROFILE_ID],
        ["opencode-go", "deepseek-v4-pro", DEEPSEEK_V4_PRO_BODY_PROFILE_ID],
    ] as const) {
        it(`${providerId}/${modelId} resolves at STEP 1 to ${bodyProfileId} on the shared open-weight policy`, async () => {
            const identity = { providerId, modelId, apiModelId: null }
            const { registry, observed, decision } = await readThrough(
                identity,
                { profiles: phaseBStubProfiles() },
                true,
            )
            const selection = registry.selectPreferred(identity)
            // STEP 1, not step 2 or 3: these gateways report no trustworthy API identity, and no
            // class PATTERN matches them — only their own route registration does.
            assert.equal(selection.basis, "route-qualification")
            assert.equal(selection.admission, "class-proxy")
            assert.equal(selection.counter.profileId, bodyProfileId)
            assert.equal(selection.classProxyId, HOSTED_OPEN_WEIGHT_CLASS_POLICY_ID)
            assert.equal(selection.evidenceRef, phaseBEvidenceRef(bodyProfileId))
            // It really counted with the modern counter...
            assert.equal(parseOrdinaryCounterEpoch(observed.epoch)?.bodyProfileId, bodyProfileId)
            // ...and the label still refuses to claim exact-model validation. EP-G's whole point:
            // hosted parity is an open cell until L8b, so a modern-counted value is reported as a
            // DECLARED FALLBACK carrying the policy that chose it.
            assert.equal(decision.kind, "declared-fallback")
            assert.equal(
                decision.kind === "declared-fallback" ? decision.classProxyId : "MISSING",
                HOSTED_OPEN_WEIGHT_CLASS_POLICY_ID,
            )
        })
    }

    it("Gemini 3.1 Pro is admitted at the MODEL level and carries its OWN policy", async () => {
        // CP §7 B3 keys this at the corroborated API identity, so a future alias route reuses the
        // evidence. `basis` is what proves it came through step 2 rather than a route entry.
        const identity = {
            providerId: "google",
            modelId: "antigravity-gemini-3.1-pro",
            apiModelId: "gemini-3.1-pro-preview",
        }
        const { registry, observed, decision } = await readThrough(
            identity,
            { profiles: phaseBStubProfiles() },
            true,
        )
        const selection = registry.selectPreferred(identity)
        assert.equal(selection.basis, "corroborated-model")
        assert.equal(selection.admission, "class-proxy")
        assert.equal(selection.counter.profileId, GEMMA_4_E4B_IT_BODY_PROFILE_ID)
        assert.equal(
            parseOrdinaryCounterEpoch(observed.epoch)?.bodyProfileId,
            GEMMA_4_E4B_IT_BODY_PROFILE_ID,
        )
        // THE POLICY, NOT THE OPEN-WEIGHT ONE. An external documentary mapping (genai's own local
        // tokenizer loader) is a different KIND of evidence from vendored-weight conformance, and a
        // reader must be able to tell which backed this count.
        assert.equal(selection.classProxyId, GEMINI_3_1_GEMMA_CLASS_POLICY_ID)
        assert.notEqual(selection.classProxyId, HOSTED_OPEN_WEIGHT_CLASS_POLICY_ID)
        assert.equal(decision.kind, "declared-fallback")
        assert.equal(
            decision.kind === "declared-fallback" ? decision.classProxyId : "MISSING",
            GEMINI_3_1_GEMMA_CLASS_POLICY_ID,
            "step 2 previously hardcoded classProxyId null - this is the L4a defect's model-level door",
        )
    })

    it("THE DISCRIMINATOR: the policy is carried, and an EXACT identity carries none", async () => {
        // Same registry, same trip, opposite label. Without this the assertion above would be
        // equally consistent with "the decision surface always echoes some policy".
        const { decision } = await readThrough(DIRECT_OPUS, { profiles: phaseBStubProfiles() }, true)
        assert.equal(decision.kind, "validated")
        assert.equal(
            decision.kind === "validated" ? decision.classProxyId : "MISSING",
            null,
            "an exact registration is keyed at its own identity and names no policy",
        )
    })

    it("Gemini 3.8 Flash is a BARE route: declared fallback on BOTH arms of the corrected trace", async () => {
        // Design Rev 2 §6 corrected Rev 1's trace, which claimed a route `null` forces
        // `claimedApiModelId` null. It does not: `route?.apiModelId ?? identity.apiModelId` falls
        // through to a live non-null identity. Both arms must still reach the declared fallback -
        // the OUTCOME was right and the reasoning was not, so both are tested.
        for (const apiModelId of [null, "gemini-3.8-flash-preview"]) {
            const identity = {
                providerId: "google",
                modelId: "antigravity-gemini-3.8-flash-high",
                apiModelId,
            }
            const { registry, decision } = await readThrough(
                identity,
                { profiles: phaseBStubProfiles() },
                true,
            )
            const selection = registry.selectPreferred(identity)
            assert.equal(selection.admission, "unavailable", String(apiModelId))
            assert.equal(selection.basis, "declared-fallback", String(apiModelId))
            assert.equal(selection.counter, registry.legacy, String(apiModelId))
            assert.equal(selection.classProxyId, null, String(apiModelId))
            // NOT `engine-not-prepared`: nothing qualified it at all. With `corroboration: null` on
            // the route, the non-null arm cannot reach the Gemini 3.1 registration and inherit a
            // different model's evidence through a namespace match.
            assert.equal(selection.fallbackCause, "no-qualified-profile", String(apiModelId))
            assert.equal(decision.kind, "declared-fallback", String(apiModelId))
        }
    })

    it("NO CATCH-ALL: a sibling `opencode-go` model inherits nothing from the provider string", async () => {
        const identity = { providerId: "opencode-go", modelId: "some-other-model", apiModelId: null }
        const { registry, decision } = await readThrough(
            identity,
            { profiles: phaseBStubProfiles() },
            true,
        )
        const selection = registry.selectPreferred(identity)
        assert.equal(selection.counter, registry.legacy)
        assert.equal(selection.admission, "unavailable")
        assert.equal(selection.fallbackCause, "no-qualified-profile")
        assert.equal(selection.evidenceRef, null)
        assert.equal(decision.kind, "declared-fallback")
    })

    it("WRONG PROVIDER: a Phase-B model NAME on another gateway earns nothing", async () => {
        // Route keys are provider-scoped, so `openrouter/glm-5.3` is a different route from
        // `opencode-go/glm-5.3`. A name is not evidence of the backing model; admitting on one
        // would be the uncorroborated-proxy admission EP-B's ordering exists to refuse.
        for (const providerId of ["openrouter", "some-proxy", "opencode"]) {
            const identity = { providerId, modelId: "glm-5.3", apiModelId: null }
            const { registry } = await readThrough(
                identity,
                { profiles: phaseBStubProfiles() },
                true,
            )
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
        // SUPERSEDED SUBJECT: the echoed unadmitted name was `claude-sonnet-5`, which L2b admits.
        // Fable is now the registry's only registered-but-unadmitted id, so it carries this case.
        const unadmittedEcho = await readThrough(
            { providerId: "anthropic", modelId: "house-alias-5", apiModelId: "claude-fable-5-1" },
            { routes },
        )
        const admittedEcho = await readThrough(
            { providerId: "anthropic", modelId: "house-alias-5", apiModelId: "claude-opus-5" },
            { routes },
        )

        // Both really did resolve through the ROUTE, with the modern counter.
        for (const r of [unadmittedEcho, admittedEcho]) {
            assert.equal(r.registry.selectPreferred(r.observed.identity).basis, "route-qualification")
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
        const genuinelyUnadmitted = await readThrough({
            providerId: "anthropic",
            modelId: "claude-fable-5-1",
            apiModelId: "claude-fable-5-1",
        })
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
        const echoes = { providerId: "trusted-gw", modelId: "passthrough", apiModelId: "claude-opus-5" }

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
            isQualifiedRegistration({ ...unevidenced, bodyProfileId: "" } as ModelProfileRegistration),
            false,
        )
        // POSITIVE COUNTERPART through the same predicate.
        assert.equal(
            isQualifiedRegistration(
                CLAUDE_MODEL_REGISTRATIONS.get("claude-opus-5") as ModelProfileRegistration,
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
                ["claude-opus-5", { apiModelId: "claude-opus-5", admission: "unavailable" as const }],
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

    it("selects o200k for each registered roster route, at step 1 and as a CLASS PROXY", async () => {
        for (const modelId of ["gpt-6-astra", "gpt-5.6-sol", "gpt-5.6-terra"]) {
            const identity = { providerId: "openai", modelId, apiModelId: null }
            const { registry, observed, decision } = await readThrough(identity)
            const selection = registry.selectPreferred(identity)

            assert.equal(selection.basis, "route-qualification", modelId)
            assert.equal(selection.admission, "class-proxy", modelId)
            assert.equal(selection.counter.profileId, O200K, modelId)
            assert.equal(selection.fallbackCause, null, modelId)
            assert.ok((selection.evidenceRef ?? "").length > 0, modelId)
            // It really counted with o200k, not merely reported it.
            assert.equal(parseOrdinaryCounterEpoch(observed.epoch)?.bodyProfileId, O200K, modelId)
            // EP-G: modern-counted, and still NOT validated — the exact cell is L7's to close.
            assert.equal(decision.kind, "declared-fallback", modelId)
        }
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
