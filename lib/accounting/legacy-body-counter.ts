import { countTokens as anthropicCountTokens } from "@anthropic-ai/tokenizer"
import { createOrdinaryBodyCounter, ordinaryBodyCounterDescriptorsEqual, type OrdinaryCounterRegistry, type OrdinaryBodyCounterDescriptor } from "./ordinary-body-counter.js"

export const LEGACY_BODY_PROFILE_ID = "legacy-claude2"
export const LEGACY_ALGORITHM_REVISION = "0.0.4"
export const LEGACY_ASSET_ID =
    "lock-closure-sha256:f1c647718889aebfa9d138e34ac055f746702565b1c366e98115cacfbae87cc0"

/** Incumbent primitive, including its incumbent fallback; rough and overflow users retain it. */
export function countLegacyBody(text: string): number {
    if (!text) return 0
    try {
        return anthropicCountTokens(text)
    } catch {
        return Math.round(text.length / 4)
    }
}

export const LEGACY_BODY_COUNTER = createOrdinaryBodyCounter({
    profileId: LEGACY_BODY_PROFILE_ID,
    algorithmRevision: LEGACY_ALGORITHM_REVISION,
    assetId: LEGACY_ASSET_ID,
}, countLegacyBody)

/** Explicit default for standalone legacy consumers; production supplies its initialized registry. */
export const LEGACY_ONLY_REGISTRY: OrdinaryCounterRegistry = Object.freeze({
    legacy: LEGACY_BODY_COUNTER,
    // No profiles, so no engine, so no fallback is reachable — permanently empty, not "unknown".
    synchronousFallbacks: () => Object.freeze([]),
    selectPreferred: () => Object.freeze({
        counter: LEGACY_BODY_COUNTER,
        admission: "unavailable" as const,
        basis: "declared-fallback" as const,
        reason: "no counter registry is installed for this session",
        // Not `registered-not-admitted`: with no registry there is no registration to decline.
        // An observation must read this as "no association", never as a model refused on evidence.
        fallbackCause: "no-qualified-profile" as const,
        evidenceRef: null,
        // No registry means no class policies either, so nothing could have qualified this.
        classProxyId: null,
    }),
    resolvePreferred: () => LEGACY_BODY_COUNTER,
    resolveDescriptor: (descriptor: OrdinaryBodyCounterDescriptor) => ordinaryBodyCounterDescriptorsEqual(descriptor, LEGACY_BODY_COUNTER)
        ? LEGACY_BODY_COUNTER : null,
    describeDescriptor: (descriptor: OrdinaryBodyCounterDescriptor) => ordinaryBodyCounterDescriptorsEqual(descriptor, LEGACY_BODY_COUNTER)
        ? LEGACY_BODY_COUNTER : null,
    // No registry means no routes and no policies, so NO identity qualifies a profile — every
    // identity would take the declared legacy fallback, which `null` is exactly how this method
    // reports. Consistent with `selectPreferred` above returning `no-qualified-profile`.
    describeIdentity: () => null,
    // The legacy counter is an in-process primitive with no artifact to load: it is always ready,
    // and there is never anything for an ingress to prepare.
    isPrepared: (descriptor: OrdinaryBodyCounterDescriptor) =>
        ordinaryBodyCounterDescriptorsEqual(descriptor, LEGACY_BODY_COUNTER),
    prepareFor: async () => null,
    prepareDescriptor: async (descriptor: OrdinaryBodyCounterDescriptor) =>
        ordinaryBodyCounterDescriptorsEqual(descriptor, LEGACY_BODY_COUNTER)
            ? Object.freeze({
                  dependencyId: LEGACY_ASSET_ID,
                  ready: true,
                  profileIds: Object.freeze([LEGACY_BODY_PROFILE_ID]),
                  failure: null,
                  synchronous: false,
              })
            : null,
})
