import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createOrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter.js"
import { createOrdinaryCounterRegistry, type ClassProxyPolicy } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import {
    CLAUDE_MODEL_REGISTRATIONS,
    PROVIDER_CORROBORATION,
    ROUTE_REGISTRATIONS,
    routeKey,
    routeSelfQualification,
    type RouteRegistration,
} from "../lib/accounting/model-registrations.js"
import { SELECTED_CTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/selected-ctok-v5-opus.js"
import { createSessionState } from "../lib/state/state.js"
import { createReadingProvenanceHandler, observeReadingCurrency } from "../lib/state/reading-provenance.js"
import { selectProviderReading } from "../lib/messages/sync.js"
import { decideObservationCounter } from "../lib/messages/context-observation.js"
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

/** A modern counter with the qualified descriptor, distinguishable from legacy by its arithmetic. */
function modernCounter() {
    return createOrdinaryBodyCounter(
        SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
        (text) => LEGACY_BODY_COUNTER.count(text) + 1,
    )
}

async function registryWith(
    options: {
        routes?: ReadonlyMap<string, RouteRegistration>
        classProxies?: readonly ClassProxyPolicy[]
        loader?: () => Promise<ReturnType<typeof modernCounter>>
    } = {},
) {
    const selected = modernCounter()
    const registry = await createOrdinaryCounterRegistry({
        legacyCounter: LEGACY_BODY_COUNTER,
        logger: noopLogger,
        selectedCounterLoader: options.loader ?? (async () => selected),
        registrations: CLAUDE_MODEL_REGISTRATIONS,
        routes: options.routes,
        classProxies: options.classProxies,
    })
    return { registry, selected }
}

const DIRECT_OPUS = { providerId: "anthropic", modelId: "claude-opus-5", apiModelId: "claude-opus-5" }

describe("CP-ctx-058 L1 — route-first resolution and scoped corroboration", () => {
    it("admits a direct first-party route, and REFUSES a gateway echoing the same API model id", async () => {
        const { registry, selected } = await registryWith()

        const direct = registry.selectPreferred(DIRECT_OPUS)
        assert.equal(direct.counter, selected)
        assert.equal(direct.admission, "exact")
        assert.equal(direct.basis, "corroborated-model")

        // THE DISCRIMINATOR. Same reported `apiModelId`, same registrations, same registry — only
        // the route differs. A naive `apiModelId`-first order admits this; route-first must not.
        for (const gateway of ["opencode-go", "openrouter", "some-proxy"]) {
            const echoed = registry.selectPreferred({
                providerId: gateway,
                modelId: "glm-5.3",
                apiModelId: "claude-opus-5",
            })
            assert.equal(echoed.counter, registry.legacy, gateway)
            assert.equal(echoed.admission, "unavailable", gateway)
            assert.equal(echoed.basis, "declared-fallback", gateway)
            assert.equal(echoed.evidenceRef, null, gateway)
        }
    })

    it("lets a corroborating gateway route reach the model level, proving the refusal is scope and not provider spelling", async () => {
        // The refusal above must be about RECORDED CORROBORATION. If it were really about the
        // literal provider name, registering the gateway as corroborating would change nothing.
        const corroboratingGateway: RouteRegistration = {
            providerId: "trusted-gw",
            modelId: "passthrough-opus",
            apiModelId: null,
            corroboration: { source: "test-only-attested-passthrough", scope: "reported-api-model-id" },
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
            bodyProfileId: SELECTED_CTOK_V5_OPUS_DESCRIPTOR.profileId,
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
            bodyProfileId: SELECTED_CTOK_V5_OPUS_DESCRIPTOR.profileId,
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
        const { registry } = await registryWith()
        const registered = registry.selectPreferred({
            providerId: "anthropic",
            modelId: "claude-sonnet-5",
            apiModelId: "claude-sonnet-5",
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
            bodyProfileId: SELECTED_CTOK_V5_OPUS_DESCRIPTOR.profileId,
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
            { ...SELECTED_CTOK_V5_OPUS_DESCRIPTOR, algorithmRevision: "utok-wasm-v5-only-v1-tweaked" },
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

    it("ships no fictitious production registration, and every admitted one carries its evidence", () => {
        assert.equal(ROUTE_REGISTRATIONS.size, 0, "L1 earns no route entry; A3 and Phase B add them")
        assert.deepEqual([...PROVIDER_CORROBORATION.keys()], ["anthropic"])
        const admitted: string[] = []
        for (const [key, registration] of CLAUDE_MODEL_REGISTRATIONS) {
            assert.equal(key, registration.apiModelId, "registration key is its API model id")
            if (registration.admission === "unavailable") continue
            admitted.push(key)
            assert.ok(registration.bodyProfileId.length > 0)
            assert.ok(registration.evidenceRef.length > 0)
        }
        assert.deepEqual(admitted, ["claude-opus-5"], "Sonnet and Fable are promoted by L2 and L7")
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
) {
    const { registry, selected } = await registryWith(registryOptions)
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
        const { observed, registry, decision } = await readThrough({
            providerId: "opencode-go",
            modelId: "glm-5.3",
            apiModelId: "claude-opus-5",
        })
        assert.equal(
            parseOrdinaryCounterEpoch(observed.epoch)?.bodyProfileId,
            registry.legacy.profileId,
        )
        assert.equal(decision.kind, "declared-fallback")
        assert.equal(decision.kind === "declared-fallback" && decision.counter, registry.legacy)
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
            bodyProfileId: SELECTED_CTOK_V5_OPUS_DESCRIPTOR.profileId,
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
