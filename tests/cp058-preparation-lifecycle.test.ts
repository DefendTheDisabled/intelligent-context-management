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
import { describe, it } from "node:test"
import { createOrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter.js"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import { SELECTED_CTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/selected-ctok-v5-opus.js"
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
        SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
        (text) => LEGACY_BODY_COUNTER.count(text) + 1,
    )
}

/** A second profile on the SAME artifact — the shape A2's Sonnet facade will take. */
const SIBLING_DESCRIPTOR = Object.freeze({
    profileId: "testOnlySiblingFacade",
    algorithmRevision: "sibling-rule-v1",
    assetId: SELECTED_CTOK_V5_OPUS_DESCRIPTOR.assetId,
})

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
                    descriptor: SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
                    load: async () => {
                        loads += 1
                        return modernCounter()
                    },
                },
            ],
        })

        // THE POINT: construction completed and the loader never ran.
        assert.equal(loads, 0, "construction must not load an engine")
        assert.equal(registry.isPrepared(SELECTED_CTOK_V5_OPUS_DESCRIPTOR), false)

        // Metadata is readable anyway — a historical identity stays describable without an engine.
        assert.deepEqual(
            registry.describeDescriptor(SELECTED_CTOK_V5_OPUS_DESCRIPTOR)?.profileId,
            SELECTED_CTOK_V5_OPUS_DESCRIPTOR.profileId,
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
        assert.equal(after.counter.profileId, SELECTED_CTOK_V5_OPUS_DESCRIPTOR.profileId)
    })

    it("distinguishes NOT PREPARED from FAILED, and caches the failure instead of retrying", async () => {
        let loads = 0
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: noopLogger,
            synchronousFallback: false,
            profiles: [
                {
                    descriptor: SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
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
                    descriptor: SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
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
        assert.equal(result?.dependencyId, SELECTED_CTOK_V5_OPUS_DESCRIPTOR.assetId)
        assert.deepEqual([...(result?.profileIds ?? [])].sort(), [
            SELECTED_CTOK_V5_OPUS_DESCRIPTOR.profileId,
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
                    descriptor: SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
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
        const b = registry.prepareDescriptor(SELECTED_CTOK_V5_OPUS_DESCRIPTOR)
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
                    descriptor: SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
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

        const broken = await registry.prepareDescriptor(SELECTED_CTOK_V5_OPUS_DESCRIPTOR)
        assert.equal(broken?.ready, false)

        // The unrelated engine still prepares and still serves. This is CP EP-5's isolation claim,
        // and with one real engine at L1 it can only be shown with a second registered dependency.
        const healthy = await registry.prepareDescriptor(OTHER_DEPENDENCY_DESCRIPTOR)
        assert.equal(healthy?.ready, true)
        assert.equal(
            registry.resolveDescriptor(OTHER_DEPENDENCY_DESCRIPTOR)?.profileId,
            OTHER_DEPENDENCY_DESCRIPTOR.profileId,
        )
        assert.equal(registry.resolveDescriptor(SELECTED_CTOK_V5_OPUS_DESCRIPTOR), null)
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
                    descriptor: SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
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
        assert.equal(selection.counter.profileId, SELECTED_CTOK_V5_OPUS_DESCRIPTOR.profileId)
        assert.equal(selection.fallbackCause, null)
        assert.equal(syncLoads, 1)
        assert.equal(asyncLoads, 0, "the sync path must not also run the async loader")

        // It is reported as synchronous, so a later measurement can tell the paths apart.
        const result = await registry.prepareDescriptor(SELECTED_CTOK_V5_OPUS_DESCRIPTOR)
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
                    descriptor: SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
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
                    descriptor: SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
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
        const resolved = registry.resolveDescriptor(SELECTED_CTOK_V5_OPUS_DESCRIPTOR)
        assert.equal(resolved?.profileId, SELECTED_CTOK_V5_OPUS_DESCRIPTOR.profileId)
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
                { descriptor: SELECTED_CTOK_V5_OPUS_DESCRIPTOR, load: async () => modernCounter() },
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
        assert.equal(registry.isPrepared(SELECTED_CTOK_V5_OPUS_DESCRIPTOR), false)
        assert.equal(registry.isPrepared(SIBLING_DESCRIPTOR), false)

        // And it does not select as an exact profile with an executable behind it.
        const selection = registry.selectPreferred(OPUS)
        assert.equal(selection.fallbackCause, "engine-unavailable")
        assert.equal(selection.counter.profileId, LEGACY_BODY_COUNTER.profileId)
        assert.equal(registry.resolveDescriptor(SELECTED_CTOK_V5_OPUS_DESCRIPTOR), null)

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
                    descriptor: SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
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
        assert.equal(registry.isPrepared(SELECTED_CTOK_V5_OPUS_DESCRIPTOR), false)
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
                    descriptor: SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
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
        assert.equal(registry.isPrepared(SELECTED_CTOK_V5_OPUS_DESCRIPTOR), false)
        assert.deepEqual(registry.synchronousFallbacks(), [])
    })

    it("declines synchronously when no sync path exists, rather than blocking or inventing one", async () => {
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: noopLogger,
            profiles: [
                // No `loadSync`: the async-only profile.
                { descriptor: SELECTED_CTOK_V5_OPUS_DESCRIPTOR, load: async () => modernCounter() },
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
