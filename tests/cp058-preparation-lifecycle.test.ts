/**
 * CP-ctx-058 L1b — the preparation lifecycle.
 *
 * What these tests establish: a profile is REGISTERED (metadata, readable) without being PREPARED
 * (engine, executable); preparation happens per dependency, is coalesced, and caches failure as
 * well as success; and a synchronous consumer that reaches an unprepared dependency takes the
 * measured bounded fallback instead of silently degrading to legacy arithmetic.
 *
 * Every positive here has a confusable negative through the SAME path, because the failure this
 * suite exists to catch is a registry that LOOKS prepared — the interesting cases are the ones
 * where a wrong implementation still returns a usable counter.
 */
import assert from "node:assert/strict"
import { rmSync, writeFileSync } from "node:fs"
import { describe, it } from "node:test"
import { packedAssetDirectory } from "./cp058-packed-assets.js"
import { createOrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter.js"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry.js"
import { routeKey } from "../lib/accounting/model-registrations.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import {
    CLAUDE_UTOK_ALL_FAMILY_ARTIFACT,
    CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
    CLAUDE_UTOK_V5_SONNET_DESCRIPTOR,
    loadClaudeUtokV5OpusCounter,
    loadClaudeUtokV5OpusCounterSync,
    loadClaudeUtokV5SonnetCounter,
    loadClaudeUtokV5SonnetCounterSync,
} from "../lib/accounting/claude-utok-all-family.js"
import {
    loadSelectedCtokV5OpusCounter,
    loadSelectedCtokV5OpusCounterSync,
    SELECTED_CTOK_V5_OPUS_ARTIFACT,
    SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
} from "../lib/accounting/selected-ctok-v5-opus.js"
import { wasmAssetEngineTelemetry } from "../lib/accounting/wasm-asset-engine.js"
import { resolveEpochBodyCounter } from "../lib/state/ordinary-accounting.js"
import { buildOrdinaryCounterEpoch } from "../lib/state/ordinary-counter-epoch.js"
import type { SessionState } from "../lib/state/types.js"
import type {
    OrdinaryBodyCounter,
    OrdinaryBodyCounterDescriptor,
} from "../lib/accounting/ordinary-body-counter.js"

const noopLogger = { warn() {} }

const OPUS = {
    providerId: "anthropic",
    modelId: "claude-opus-5",
    apiModelId: "claude-opus-5",
} as const

/** A counter carrying the production Opus descriptor, with arithmetic we can recognise. */
function modernCounter(): OrdinaryBodyCounter {
    return createOrdinaryBodyCounter(
        CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
        (text) => LEGACY_BODY_COUNTER.count(text) + 1,
    )
}

/**
 * The second profile on the SAME artifact. This was a synthetic `testOnlySiblingFacade` while A2's
 * Sonnet facade was still a shape to be anticipated; L2b makes it the real one, so every sibling
 * case below now exercises the pair production actually ships rather than a stand-in for it.
 */
const SIBLING_DESCRIPTOR = CLAUDE_UTOK_V5_SONNET_DESCRIPTOR

/** A profile on a DIFFERENT artifact — the isolation control. */
const OTHER_DEPENDENCY_DESCRIPTOR = Object.freeze({
    profileId: "testOnlyOtherEngine",
    algorithmRevision: "other-rule-v1",
    assetId: "wasm-sha256:0000000000000000000000000000000000000000000000000000000000000000",
})

function counterFor(descriptor: OrdinaryBodyCounterDescriptor): OrdinaryBodyCounter {
    return createOrdinaryBodyCounter(descriptor, (text) => text.length)
}

describe("CP-ctx-058 L1b: registration is not preparation", () => {
    it("registers a profile WITHOUT invoking its loader, and reports it as not prepared", async () => {
        let loads = 0
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: noopLogger,
            synchronousFallback: false,
            profiles: [
                {
                    descriptor: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
                    load: async () => {
                        loads += 1
                        return modernCounter()
                    },
                },
            ],
        })

        // THE POINT: construction completed and the loader never ran.
        assert.equal(loads, 0, "construction must not load an engine")
        assert.equal(registry.isPrepared(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR), false)

        // Metadata is readable anyway — a historical identity stays describable without an engine.
        assert.deepEqual(
            registry.describeDescriptor(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR)?.profileId,
            CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
        )

        // And the selection is TRUTHFUL about why it fell back: a lifecycle state, not a defect.
        const before = registry.selectPreferred(OPUS)
        assert.equal(before.fallbackCause, "engine-not-prepared")
        assert.equal(before.counter.profileId, LEGACY_BODY_COUNTER.profileId)

        // CONFUSABLE NEGATIVE, same path: after preparation the identical call is qualified.
        const prepared = await registry.prepareFor(OPUS)
        assert.equal(prepared?.ready, true)
        assert.equal(prepared?.synchronous, false, "the async path must not report a sync load")
        assert.equal(loads, 1)
        const after = registry.selectPreferred(OPUS)
        assert.equal(after.fallbackCause, null)
        assert.equal(after.admission, "exact")
        assert.equal(after.counter.profileId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId)
    })

    it("distinguishes NOT PREPARED from FAILED, and caches the failure instead of retrying", async () => {
        let loads = 0
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: noopLogger,
            synchronousFallback: false,
            profiles: [
                {
                    descriptor: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
                    load: async () => {
                        loads += 1
                        throw new Error("asset is corrupt")
                    },
                },
            ],
        })

        const first = await registry.prepareFor(OPUS)
        assert.equal(first?.ready, false)
        assert.match(String(first?.failure?.reason), /asset is corrupt/)
        assert.equal(loads, 1)

        // Cached: a failed engine is NOT retried. Retrying inside a synchronous counting region is
        // exactly the unbounded work the count/bind/install invariant forbids.
        const second = await registry.prepareFor(OPUS)
        assert.equal(second?.ready, false)
        assert.equal(loads, 1, "a recorded failure must not be retried")

        // And the cause is `engine-unavailable`, NOT `engine-not-prepared`: collapsing the two
        // would make a corrupt artifact indistinguishable from a missed ingress.
        const selection = registry.selectPreferred(OPUS)
        assert.equal(selection.fallbackCause, "engine-unavailable")
        assert.match(String(selection.reason), /failed to initialize/)
    })

    it("prepares per DEPENDENCY: siblings on one artifact ready together, other engines unaffected", async () => {
        let opusLoads = 0
        let siblingLoads = 0
        let otherLoads = 0
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: noopLogger,
            synchronousFallback: false,
            profiles: [
                {
                    descriptor: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
                    load: async () => {
                        opusLoads += 1
                        return modernCounter()
                    },
                },
                {
                    descriptor: SIBLING_DESCRIPTOR,
                    load: async () => {
                        siblingLoads += 1
                        return counterFor(SIBLING_DESCRIPTOR)
                    },
                },
                {
                    descriptor: OTHER_DEPENDENCY_DESCRIPTOR,
                    load: async () => {
                        otherLoads += 1
                        return counterFor(OTHER_DEPENDENCY_DESCRIPTOR)
                    },
                },
            ],
        })

        // Preparing the Opus identity readies BOTH profiles that share its artifact. This is the
        // shape A2 depends on: a second Claude facade costs no second dependency.
        const result = await registry.prepareFor(OPUS)
        assert.equal(result?.dependencyId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.assetId)
        assert.deepEqual([...(result?.profileIds ?? [])].sort(), [
            CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
            SIBLING_DESCRIPTOR.profileId,
        ].sort())
        assert.equal(registry.isPrepared(SIBLING_DESCRIPTOR), true)

        // CONFUSABLE NEGATIVE: the unrelated engine was NOT dragged along. A dependency-keyed
        // design and an "initialize everything" design agree on the two above and differ here.
        assert.equal(otherLoads, 0, "an unrelated dependency must not be prepared")
        assert.equal(registry.isPrepared(OTHER_DEPENDENCY_DESCRIPTOR), false)
        assert.equal(opusLoads, 1)
        assert.equal(siblingLoads, 1)
    })

    it("coalesces concurrent preparation of one dependency into a single load", async () => {
        let loads = 0
        // Property assignment rather than a bare `let`: TypeScript narrows a closure-assigned
        // local to `never` here, and the resulting error is about the test, not the product.
        const deferred: { resolve: () => void } = { resolve: () => {} }
        const gate = new Promise<void>((resolve) => {
            deferred.resolve = resolve
        })
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: noopLogger,
            synchronousFallback: false,
            profiles: [
                {
                    descriptor: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
                    load: async () => {
                        loads += 1
                        await gate
                        return modernCounter()
                    },
                },
            ],
        })

        // Two ingresses racing on the same dependency — the real concurrency shape.
        const a = registry.prepareFor(OPUS)
        const b = registry.prepareDescriptor(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR)
        deferred.resolve()
        const [first, second] = await Promise.all([a, b])

        assert.equal(loads, 1, "concurrent preparation must coalesce to one load")
        assert.equal(first?.ready, true)
        assert.equal(second?.ready, true)
    })

    it("keeps failure per dependency: a broken engine disables only its dependants", async () => {
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: noopLogger,
            synchronousFallback: false,
            profiles: [
                {
                    descriptor: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
                    load: async () => {
                        throw new Error("claude artifact unreadable")
                    },
                },
                {
                    descriptor: OTHER_DEPENDENCY_DESCRIPTOR,
                    load: async () => counterFor(OTHER_DEPENDENCY_DESCRIPTOR),
                },
            ],
        })

        const broken = await registry.prepareDescriptor(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR)
        assert.equal(broken?.ready, false)

        // The unrelated engine still prepares and still serves. This is CP EP-5's isolation claim,
        // and with one real engine at L1 it can only be shown with a second registered dependency.
        const healthy = await registry.prepareDescriptor(OTHER_DEPENDENCY_DESCRIPTOR)
        assert.equal(healthy?.ready, true)
        assert.equal(
            registry.resolveDescriptor(OTHER_DEPENDENCY_DESCRIPTOR)?.profileId,
            OTHER_DEPENDENCY_DESCRIPTOR.profileId,
        )
        assert.equal(registry.resolveDescriptor(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR), null)
    })
})

describe("CP-ctx-058 L1b: the synchronous bounded fallback", () => {
    it("is taken by a synchronous consumer on an unprepared dependency, and is reported as synchronous", async () => {
        let asyncLoads = 0
        let syncLoads = 0
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: noopLogger,
            profiles: [
                {
                    descriptor: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
                    load: async () => {
                        asyncLoads += 1
                        return modernCounter()
                    },
                    loadSync: () => {
                        syncLoads += 1
                        return modernCounter()
                    },
                },
            ],
        })

        // No ingress prepared anything. A synchronous selection still gets the CORRECT counter
        // rather than a silent legacy number under a modern descriptor.
        const selection = registry.selectPreferred(OPUS)
        assert.equal(selection.counter.profileId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId)
        assert.equal(selection.fallbackCause, null)
        assert.equal(syncLoads, 1)
        assert.equal(asyncLoads, 0, "the sync path must not also run the async loader")

        // It is reported as synchronous, so a later measurement can tell the paths apart.
        const result = await registry.prepareDescriptor(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR)
        assert.equal(result?.ready, true)
        assert.equal(result?.synchronous, true)
    })

    it("is NOT taken when disabled — the same call then reports the unprepared state", async () => {
        let syncLoads = 0
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: noopLogger,
            synchronousFallback: false,
            profiles: [
                {
                    descriptor: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
                    load: async () => modernCounter(),
                    loadSync: () => {
                        syncLoads += 1
                        return modernCounter()
                    },
                },
            ],
        })

        // Same registry shape, same call, opposite outcome — §4.1 requires BOTH be assertable.
        const selection = registry.selectPreferred(OPUS)
        assert.equal(selection.fallbackCause, "engine-not-prepared")
        assert.equal(selection.counter.profileId, LEGACY_BODY_COUNTER.profileId)
        assert.equal(syncLoads, 0)
    })

    it("protects the restore gate: resolveDescriptor serves a retained epoch rather than losing it", async () => {
        let syncLoads = 0
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: noopLogger,
            profiles: [
                {
                    descriptor: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
                    load: async () => modernCounter(),
                    loadSync: () => {
                        syncLoads += 1
                        return modernCounter()
                    },
                },
            ],
        })

        // `resolveEpochBodyCounter` returning null CLEARS the epoch at state.ts:493-508, which
        // looks exactly like ordinary fresh state. An unprepared dependency must not cause that.
        const resolved = registry.resolveDescriptor(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR)
        assert.equal(resolved?.profileId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId)
        assert.equal(syncLoads, 1)

        // CONFUSABLE NEGATIVE: an unregistered descriptor still resolves to null. The protection
        // is for a REGISTERED profile whose engine is merely unprepared, not a blanket "never null".
        assert.equal(registry.resolveDescriptor(OTHER_DEPENDENCY_DESCRIPTOR), null)
    })

    it("F-A: a failed dependency admits NO facade, not the ones that loaded before the failure", async () => {
        // Astra's reproduction: first facade on an assetId succeeds, a sibling on the SAME assetId
        // throws. Publishing per facade left the first one installed and selectable as `exact`
        // underneath a dependency whose recorded outcome was failure.
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: noopLogger,
            synchronousFallback: false,
            profiles: [
                { descriptor: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR, load: async () => modernCounter() },
                {
                    descriptor: SIBLING_DESCRIPTOR,
                    load: async () => {
                        throw new Error("sibling facade unreadable")
                    },
                },
                {
                    descriptor: OTHER_DEPENDENCY_DESCRIPTOR,
                    load: async () => counterFor(OTHER_DEPENDENCY_DESCRIPTOR),
                },
            ],
        })

        const result = await registry.prepareFor(OPUS)
        assert.equal(result?.ready, false)
        assert.match(String(result?.failure?.reason), /sibling facade unreadable/)
        // THE FIX: the successfully-loaded first facade is not listed and not installed.
        assert.deepEqual([...(result?.profileIds ?? [])], [])
        assert.equal(registry.isPrepared(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR), false)
        assert.equal(registry.isPrepared(SIBLING_DESCRIPTOR), false)

        // And it does not select as an exact profile with an executable behind it.
        const selection = registry.selectPreferred(OPUS)
        assert.equal(selection.fallbackCause, "engine-unavailable")
        assert.equal(selection.counter.profileId, LEGACY_BODY_COUNTER.profileId)
        assert.equal(registry.resolveDescriptor(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR), null)

        // CONTROL: an unrelated dependency is untouched by a sibling's failure.
        const healthy = await registry.prepareDescriptor(OTHER_DEPENDENCY_DESCRIPTOR)
        assert.equal(healthy?.ready, true)
        assert.equal(
            registry.resolveDescriptor(OTHER_DEPENDENCY_DESCRIPTOR)?.profileId,
            OTHER_DEPENDENCY_DESCRIPTOR.profileId,
        )
    })

    it("F-A: the synchronous path publishes all-or-nothing too", async () => {
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: noopLogger,
            profiles: [
                {
                    descriptor: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
                    load: async () => modernCounter(),
                    loadSync: () => modernCounter(),
                },
                {
                    descriptor: SIBLING_DESCRIPTOR,
                    load: async () => counterFor(SIBLING_DESCRIPTOR),
                    loadSync: () => {
                        throw new Error("sibling sync facade unreadable")
                    },
                },
            ],
        })

        // Selection reaches the sync fallback; the sibling throws part-way through.
        const selection = registry.selectPreferred(OPUS)
        assert.equal(selection.fallbackCause, "engine-unavailable")
        assert.equal(selection.counter.profileId, LEGACY_BODY_COUNTER.profileId)
        assert.equal(registry.isPrepared(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR), false)
        assert.deepEqual(registry.synchronousFallbacks(), [], "a failed attempt is not a fallback USE")
    })

    it("F-B: the sync path declines while an async attempt is in flight, and never duplicates it", async () => {
        // Astra's reproduction: a sync consumer raced a pending async preparation, both loaders
        // ran, and the dependency could report `ready` AND a recorded failure at once.
        let asyncLoads = 0
        let syncLoads = 0
        const deferred: { fail: (error: Error) => void } = { fail: () => {} }
        const gate = new Promise<never>((_resolve, reject) => {
            deferred.fail = reject
        })
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: noopLogger,
            profiles: [
                {
                    descriptor: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
                    load: async () => {
                        asyncLoads += 1
                        await gate
                        return modernCounter()
                    },
                    loadSync: () => {
                        syncLoads += 1
                        return modernCounter()
                    },
                },
            ],
        })

        const pending = registry.prepareFor(OPUS)
        // A synchronous consumer arrives mid-flight. It cannot wait — but it must not race.
        const midflight = registry.selectPreferred(OPUS)
        assert.equal(syncLoads, 0, "no duplicate initialization while an attempt is in flight")
        assert.equal(midflight.fallbackCause, "engine-not-prepared")
        assert.equal(midflight.counter.profileId, LEGACY_BODY_COUNTER.profileId)

        deferred.fail(new Error("artifact unreadable"))
        const settled = await pending

        // ONE terminal outcome: never ready and failed at once, and exactly one loader ran.
        assert.equal(settled?.ready, false)
        assert.match(String(settled?.failure?.reason), /artifact unreadable/)
        assert.equal(asyncLoads, 1)
        assert.equal(syncLoads, 0)
        assert.equal(registry.isPrepared(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR), false)
        assert.deepEqual(registry.synchronousFallbacks(), [])
    })

    it("declines synchronously when no sync path exists, rather than blocking or inventing one", async () => {
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: noopLogger,
            profiles: [
                // No `loadSync`: the async-only profile.
                { descriptor: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR, load: async () => modernCounter() },
            ],
        })

        const selection = registry.selectPreferred(OPUS)
        assert.equal(selection.fallbackCause, "engine-not-prepared")
        assert.equal(selection.counter.profileId, LEGACY_BODY_COUNTER.profileId)

        // Still preparable by the async path — declining sync is not a recorded failure.
        const result = await registry.prepareFor(OPUS)
        assert.equal(result?.ready, true)
        assert.equal(result?.synchronous, false)
    })
})

/**
 * CP-ctx-058 L2b / T8 — per-dependency isolation, proved across TWO REAL ARTIFACTS.
 *
 * Everything above uses fake loaders, which is right for lifecycle mechanics but cannot establish
 * isolation: a fake loader fails because the test told it to. §7.3 recorded the gap plainly —
 * "failure isolation across two REAL engines is still proven with a second registered test
 * dependency, not a second artifact" — and L2b is the first landing that can close it, because it
 * is the first with two genuine artifacts registered at once.
 *
 * Each case runs the REAL packaging copier into its own temp root, then damages exactly one
 * artifact there. The engine cache is keyed on `(assetId, assetDirectory.href)`, so a damaged root
 * can never be rescued by a warm engine from a clean one, and `synchronousFallback: false` means
 * nothing can quietly reach the default directory either.
 *
 * The two damage modes are deliberately different — integrity mismatch and a missing file — so the
 * isolation claim does not rest on one failure path.
 */
describe("CP-ctx-058 L2b T8 — per-dependency isolation across two real artifacts", () => {
    /** The production registration set, rebound to one packed asset directory. */
    function productionProfiles(assetDirectory: URL) {
        return [
            {
                descriptor: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
                load: () => loadClaudeUtokV5OpusCounter({ assetDirectory }),
                loadSync: () => loadClaudeUtokV5OpusCounterSync({ assetDirectory }),
            },
            {
                descriptor: CLAUDE_UTOK_V5_SONNET_DESCRIPTOR,
                load: () => loadClaudeUtokV5SonnetCounter({ assetDirectory }),
                loadSync: () => loadClaudeUtokV5SonnetCounterSync({ assetDirectory }),
            },
            {
                descriptor: SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
                load: () => loadSelectedCtokV5OpusCounter({ assetDirectory }),
                loadSync: () => loadSelectedCtokV5OpusCounterSync({ assetDirectory }),
            },
        ]
    }

    /**
     * A route that self-qualifies onto the RETAINED profile.
     *
     * Needed because nothing in the production table selects that profile — deliberately, it is
     * registered for restore only. Without a route there is no way to ask the registry for it by
     * identity, and the dependency-keyed failure lookup below has no reachable case at all.
     */
    const OPUS_RETAINED_ROUTE = {
        providerId: "anthropic",
        modelId: "retained-profile-route",
        apiModelId: null,
    }
    const RETAINED_ROUTES = new Map([
        [
            routeKey(OPUS_RETAINED_ROUTE.providerId, OPUS_RETAINED_ROUTE.modelId),
            {
                ...OPUS_RETAINED_ROUTE,
                corroboration: null,
                bodyProfileId: SELECTED_CTOK_V5_OPUS_DESCRIPTOR.profileId,
                admission: "exact" as const,
                evidenceRef: "testing/model-tokenizers/cp-ctx-058/test-only-retained-route.md",
            },
        ],
    ])

    async function registryOn(assetDirectory: URL) {
        const warnings: any[] = []
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: { warn: (_message: string, details: unknown) => warnings.push(details) },
            synchronousFallback: false,
            routes: RETAINED_ROUTES,
            profiles: productionProfiles(assetDirectory),
        })
        return { registry, warnings }
    }

    const SONNET = {
        providerId: "anthropic",
        modelId: "claude-sonnet-5",
        apiModelId: "claude-sonnet-5",
    }
    /** 17 trailing newlines: the ladder step where family 2 and family 3 genuinely disagree. */
    const LADDER = `hello${"\n".repeat(17)}`

    it("PREMISE: a clean packed root readies all three profiles across exactly two dependencies", async () => {
        const directory = packedAssetDirectory("t8-clean")
        const { registry, warnings } = await registryOn(directory)

        // ONE preparation readies BOTH facades, because they are ONE dependency.
        const facades = await registry.prepareFor(OPUS)
        assert.equal(facades?.ready, true)
        assert.equal(facades?.dependencyId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.assetId)
        assert.equal(registry.isPrepared(CLAUDE_UTOK_V5_SONNET_DESCRIPTOR), true)

        // The retained profile is a SECOND dependency, and preparing the first did not touch it.
        assert.equal(registry.isPrepared(SELECTED_CTOK_V5_OPUS_DESCRIPTOR), false)
        const retained = await registry.prepareDescriptor(SELECTED_CTOK_V5_OPUS_DESCRIPTOR)
        assert.equal(retained?.ready, true)
        assert.notEqual(retained?.dependencyId, facades?.dependencyId)

        // REAL ENGINES, not metadata echoes: the counters answer, and the two facades DISAGREE at
        // the ladder step. A binding that collapsed both onto one family would pass every
        // readiness assertion above and fail here.
        const opus = registry.selectPreferred(OPUS).counter
        const sonnet = registry.selectPreferred(SONNET).counter
        assert.equal(opus.count("hello world\n"), 3)
        assert.equal(opus.count(LADDER), 2)
        assert.equal(sonnet.count(LADDER), 3)
        assert.deepEqual(warnings, [])
        assert.deepEqual(registry.synchronousFallbacks(), [])
    })

    it("a corrupt ALL-FAMILY artifact disables exactly its two facades, and the retained one still counts", async () => {
        const directory = packedAssetDirectory("t8-corrupt-all-family")
        writeFileSync(new URL(CLAUDE_UTOK_ALL_FAMILY_ARTIFACT.file, directory), "not the artifact")
        const { registry, warnings } = await registryOn(directory)

        const facades = await registry.prepareFor(OPUS)
        assert.equal(facades?.ready, false)
        assert.equal(facades?.failure?.code, "asset-integrity")

        // BOTH facades are disabled, because failure is a DEPENDENCY-level act. A facade-local
        // publish would have left Sonnet admitted under a dependency whose outcome was failure.
        for (const identity of [OPUS, SONNET]) {
            const selection = registry.selectPreferred(identity)
            assert.equal(selection.fallbackCause, "engine-unavailable", identity.modelId)
            assert.equal(selection.counter.profileId, LEGACY_BODY_COUNTER.profileId)
        }
        assert.equal(registry.resolveDescriptor(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR), null)
        assert.equal(registry.resolveDescriptor(CLAUDE_UTOK_V5_SONNET_DESCRIPTOR), null)

        // THE FAILURE LOOKUP IS DEPENDENCY-KEYED, and this is the ONLY case that can show it.
        //
        // Mutation-derived: making the lookup registry-wide (any recorded failure disables every
        // profile) survived the whole suite, because `selectProfile` returns a PREPARED counter
        // before it ever consults `engineFailures`. So every assertion that prepares the healthy
        // dependency first is blind to it by construction.
        //
        // The discriminating shape is a profile that is registered, NOT prepared, and whose own
        // dependency has no recorded failure — while a DIFFERENT dependency does. Correct: a
        // lifecycle state. Registry-wide: the other dependency's failure, borrowed.
        assert.equal(registry.isPrepared(SELECTED_CTOK_V5_OPUS_DESCRIPTOR), false)
        const unprepared = registry.selectPreferred(OPUS_RETAINED_ROUTE)
        assert.equal(unprepared.fallbackCause, "engine-not-prepared")
        assert.doesNotMatch(String(unprepared.reason), /asset-integrity|failed to initialize/)

        // THE ISOLATION CLAIM: the untouched artifact still prepares, resolves, AND counts. A
        // registry that keyed failure anywhere broader than the dependency would fail here, and
        // only a live count distinguishes a resolvable descriptor from a working engine.
        const retained = await registry.prepareDescriptor(SELECTED_CTOK_V5_OPUS_DESCRIPTOR)
        assert.equal(retained?.ready, true)
        const counter = registry.resolveDescriptor(SELECTED_CTOK_V5_OPUS_DESCRIPTOR)
        assert.equal(counter?.profileId, SELECTED_CTOK_V5_OPUS_DESCRIPTOR.profileId)
        assert.equal(counter?.count("hello world\n"), 3)

        // Exactly one failure, and it names the dependency that actually failed rather than a
        // hardcoded artifact — both facades, and neither the retained profile nor legacy.
        assert.equal(warnings.length, 1)
        assert.deepEqual([...warnings[0].profileIds].sort(), [
            CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
            CLAUDE_UTOK_V5_SONNET_DESCRIPTOR.profileId,
        ].sort())
        assert.equal(warnings[0].dependencyId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.assetId)
    })

    it("a missing RETAINED artifact disables exactly that profile, and both facades still count", async () => {
        const directory = packedAssetDirectory("t8-missing-retained")
        rmSync(new URL(SELECTED_CTOK_V5_OPUS_ARTIFACT.file, directory))
        const { registry, warnings } = await registryOn(directory)

        const retained = await registry.prepareDescriptor(SELECTED_CTOK_V5_OPUS_DESCRIPTOR)
        assert.equal(retained?.ready, false)
        assert.equal(retained?.failure?.code, "asset-read")
        assert.equal(registry.resolveDescriptor(SELECTED_CTOK_V5_OPUS_DESCRIPTOR), null)

        // THE CONVERSE ISOLATION CLAIM, and the one that matters most in production: a broken
        // retained artifact must not cost fresh counting for either live model. This is what makes
        // retention safe to ship rather than a new single point of failure.
        const facades = await registry.prepareFor(OPUS)
        assert.equal(facades?.ready, true)
        const opus = registry.selectPreferred(OPUS).counter
        const sonnet = registry.selectPreferred(SONNET).counter
        assert.equal(registry.selectPreferred(OPUS).admission, "exact")
        assert.equal(registry.selectPreferred(SONNET).admission, "exact")
        assert.equal(opus.count(LADDER), 2)
        assert.equal(sonnet.count(LADDER), 3)
        assert.equal(warnings.length, 1)
        assert.equal(warnings[0].dependencyId, SELECTED_CTOK_V5_OPUS_DESCRIPTOR.assetId)
    })

    /** Like `registryOn`, but with the synchronous bounded fallback ENABLED. */
    async function syncCapableRegistryOn(assetDirectory: URL) {
        const warnings: any[] = []
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: { warn: (_message: string, details: unknown) => warnings.push(details) },
            synchronousFallback: true,
            routes: RETAINED_ROUTES,
            profiles: productionProfiles(assetDirectory),
        })
        return { registry, warnings }
    }

    it("F-F: a sync load declines while ANOTHER registry builds the same engine, and that is not a failure", async () => {
        const directory = packedAssetDirectory("l2fix-cross-registry")
        const before = wasmAssetEngineTelemetry()

        const { registry: a } = await registryOn(directory)
        const { registry: b, warnings: bWarnings } = await syncCapableRegistryOn(directory)

        // A starts building and is deliberately NOT awaited, so the shared engine cache holds an
        // in-flight construction for this exact (asset, directory) at the moment B asks.
        const inflight = a.prepareFor(OPUS)

        // B is a DIFFERENT registry, so its own `inflight` map is empty and F-B's registry-local
        // guard cannot see A's attempt. Only the shared-engine boundary can — and the host does
        // not guarantee one registry per process.
        const declined = b.selectPreferred(SONNET)
        assert.equal(declined.counter, b.legacy)
        assert.equal(b.isPrepared(CLAUDE_UTOK_V5_SONNET_DESCRIPTOR), false)

        await inflight

        // ONE engine for one artifact, across two registries and both code paths.
        const after = wasmAssetEngineTelemetry()
        assert.equal(after.modules - before.modules, 1)
        assert.equal(after.instances - before.instances, 1)

        // THE DISCRIMINATING HALF: the decline was not recorded. A `recordFailure` here would
        // cache a terminal outcome and permanently disable this dependency for B over nothing
        // but a schedule — so B must still be able to prepare and count afterwards.
        assert.deepEqual(bWarnings, [])
        const late = await b.prepareFor(SONNET)
        assert.equal(late?.ready, true)
        assert.equal(b.selectPreferred(SONNET).counter.count(LADDER), 3)
    })

    it("CONTROL: the same-registry schedule was already coherent, so the engine delta discriminates", async () => {
        const directory = packedAssetDirectory("l2fix-same-registry-control")
        const before = wasmAssetEngineTelemetry()
        const { registry } = await syncCapableRegistryOn(directory)

        // The identical schedule inside ONE registry. It is here so the cross-registry "1" above
        // means something: an instrument that reported 1 unconditionally would report it here too.
        //
        // MEASURED, AND IT CORRECTS WHAT I FIRST WROTE HERE. I described this as "the case that
        // was never broken". Mutation mH — removing the engine-level `pending` check — kills THIS
        // test as well as the cross-registry one. So F-B's registry-local `inflight` decline is
        // not by itself what holds one engine per artifact even within a single registry; the
        // shared-boundary check participates in both schedules. The control still discriminates
        // (it fails when the fix is absent and passes when present) — it just is not the
        // untouched baseline I assumed.
        const inflight = registry.prepareFor(OPUS)
        registry.selectPreferred(SONNET)
        await inflight

        const after = wasmAssetEngineTelemetry()
        assert.equal(after.modules - before.modules, 1)
        assert.equal(after.instances - before.instances, 1)
    })

    it("DISCRIMINATOR: a failure on ONE dependency leaves another's cold resolveDescriptor path open", async () => {
        const directory = packedAssetDirectory("l2fix-disc-resolve-descriptor")
        writeFileSync(new URL(CLAUDE_UTOK_ALL_FAMILY_ARTIFACT.file, directory), "not the artifact")
        const { registry } = await syncCapableRegistryOn(directory)

        const broken = await registry.prepareFor(OPUS)
        assert.equal(broken?.ready, false)
        assert.equal(broken?.failure?.code, "asset-integrity")

        // THE SHAPE THAT DISCRIMINATES: a profile that is registered, HEALTHY and NOT PREPARED,
        // while a DIFFERENT dependency carries the recorded failure. Every assertion that
        // prepares the healthy dependency first is blind here, because `selectProfile` returns a
        // prepared counter before it ever consults `engineFailures`.
        assert.equal(registry.isPrepared(SELECTED_CTOK_V5_OPUS_DESCRIPTOR), false)
        const counter = registry.resolveDescriptor(SELECTED_CTOK_V5_OPUS_DESCRIPTOR)
        assert.notEqual(counter, null)
        assert.equal(counter!.count("hello world\n"), 3)
    })

    it("DISCRIMINATOR: and through the epoch resolver, the path whose null silently clears an epoch", async () => {
        // Mint a real epoch string for the retained profile from a clean root. The string embeds
        // the descriptor triple, not the directory, so it is the same string the corrupt-root
        // registry would have to reproduce.
        const clean = packedAssetDirectory("l2fix-disc-epoch-mint")
        const { registry: minting } = await registryOn(clean)
        await minting.prepareDescriptor(SELECTED_CTOK_V5_OPUS_DESCRIPTOR)
        const retainedCounter = minting.resolveDescriptor(SELECTED_CTOK_V5_OPUS_DESCRIPTOR)
        assert.notEqual(retainedCounter, null)
        const epoch = buildOrdinaryCounterEpoch(OPUS_RETAINED_ROUTE, retainedCounter!)
        assert.notEqual(epoch, null)

        const directory = packedAssetDirectory("l2fix-disc-epoch")
        writeFileSync(new URL(CLAUDE_UTOK_ALL_FAMILY_ARTIFACT.file, directory), "not the artifact")
        const { registry } = await syncCapableRegistryOn(directory)
        assert.equal((await registry.prepareFor(OPUS))?.ready, false)

        // `resolveEpochBodyCounter` returning null is exactly what CLEARS a restored epoch at
        // `state.ts`, and a cleared epoch is indistinguishable from ordinary fresh state — the
        // failure mode §4.1 calls the likeliest to pass unnoticed. An unrelated dependency's
        // failure must not reach it.
        const state = { ordinaryCounters: registry } as unknown as SessionState
        const resolved = resolveEpochBodyCounter(state, epoch)
        assert.notEqual(resolved, null)
        assert.equal(resolved!.count("hello world\n"), 3)
    })
})
