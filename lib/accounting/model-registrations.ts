/**
 * CP-ctx-058 A1 — the two-level qualification table.
 *
 * `route/alias -> corroborated API model identity -> immutable counting profile`. The two levels
 * are separate because a new alias for an already established API model may reuse that model's
 * profile evidence, while a merely similar spelling may not (EP-4: identities merge only on
 * corroboration).
 *
 * ADMISSION carries four claims a single `validated` flag could not: exact-model qualification, an
 * empirically qualified proxy, an unconfirmed class proxy, and unqualified/unavailable fallback. A
 * declared class proxy selects its counter WITHOUT claiming exact-model validation and without
 * closing that model's qualification cell.
 *
 * PROFILE IDENTITY IS IMMUTABLE. Any changed text rule, preprocessing, frame convention or
 * vocabulary asset mints a NEW `profileId`; a profile never changes in place. The rule is enforced
 * rather than asserted: a `bodyProfileId` is admitted only when the process actually loaded a
 * counter whose whole pinned descriptor triple (`profileId`/`algorithmRevision`/`assetId`) matches
 * its qualified pin, so a mutated rule or asset under a reused id cannot be admitted.
 */

export type ModelAdmission = "exact" | "qualified-proxy" | "class-proxy" | "unavailable"

/** The admissions that actually select a registered profile. `unavailable` selects no profile. */
export type QualifiedAdmission = Exclude<ModelAdmission, "unavailable">

/**
 * How a reported API identity was established, and over which claim it is trusted.
 *
 * BOTH MEMBERS ARE CLOSED UNIONS, and that is the point. While `scope` was an open `string` the
 * step-2 gate could only test that *some* corroboration object existed, so a record scoped to
 * something that says nothing about model identity admitted an echoed `apiModelId` exactly as a
 * genuine one did. A check that cannot fail establishes nothing.
 */
export type CorroborationSource =
    /** The provider ID the host was configured with. See `PROVIDER_CORROBORATION` for its limits. */
    | "configured-provider-id"
    /** A gateway that carries its own registered attestation of the backing model. */
    | "registered-gateway-attestation"

export type CorroborationScope =
    /** Covers the reported `apiModelId` naming the backing model. The ONLY admitting scope. */
    | "reported-api-model-id"
    /** The route itself is known; it asserts nothing about which model answers on it. */
    | "route-identity-only"

export interface IdentityCorroboration {
    readonly source: CorroborationSource
    readonly scope: CorroborationScope
}

const CORROBORATION_SOURCES: ReadonlySet<string> = new Set<CorroborationSource>([
    "configured-provider-id",
    "registered-gateway-attestation",
])

/**
 * Does this corroboration actually cover the claim step 2 needs — that the reported `apiModelId`
 * names the backing model? Presence of a corroboration record is not that claim.
 */
export function corroboratesReportedApiModelId(
    corroboration: IdentityCorroboration | null | undefined,
): boolean {
    if (!corroboration) return false
    if (!CORROBORATION_SOURCES.has(corroboration.source)) return false
    return corroboration.scope === "reported-api-model-id"
}

/**
 * A configured route/alias. It either DEFERS to a corroborated API model identity, or QUALIFIES
 * ITSELF when no trustworthy API identity is reported (CP A1) — the normal Phase-B hosted-route
 * case. Self-qualification is the optional trio below, validated as a complete group: a route
 * carrying a profile without an admission or an evidence reference is a half-qualified route.
 */
export interface RouteRegistration {
    readonly providerId: string
    readonly modelId: string
    /** A route-declared API identity, when the route establishes one itself. */
    readonly apiModelId: string | null
    /** Non-null only when this route may corroborate a reported API identity. */
    readonly corroboration: IdentityCorroboration | null
    readonly bodyProfileId?: string
    readonly admission?: QualifiedAdmission
    readonly evidenceRef?: string
}

/**
 * A corroborated API-model identity and its counter/evidence association.
 *
 * The union is the guard: an admission that selects a profile CANNOT be written without naming
 * both the profile and its committed evidence, so "qualified but unevidenced" is unrepresentable
 * rather than merely discouraged.
 */
export type ModelProfileRegistration =
    | {
          readonly apiModelId: string
          readonly admission: "unavailable"
      }
    | {
          readonly apiModelId: string
          readonly admission: QualifiedAdmission
          readonly bodyProfileId: string
          readonly evidenceRef: string
      }

/**
 * A registration is qualified only when it is admitted AND actually names both a profile and its
 * committed evidence.
 *
 * The union makes "qualified but unevidenced" unwritable as a *literal*; it does not make it
 * unrepresentable at runtime, because `""` inhabits `string`. CP A1 requires a non-empty
 * `evidenceRef` that "resolves to committed fixtures", so the emptiness check is a real admission
 * condition and not a defensive nicety — it is the same guard the retired
 * `registry.ts` gate carried as `registration.evidenceRef.length > 0`, restored at the level that
 * now owns admission.
 */
export function isQualifiedRegistration(
    registration: ModelProfileRegistration | undefined,
): registration is Extract<ModelProfileRegistration, { bodyProfileId: string }> {
    if (registration === undefined || registration.admission === "unavailable") return false
    return (
        typeof registration.bodyProfileId === "string" &&
        registration.bodyProfileId.length > 0 &&
        typeof registration.evidenceRef === "string" &&
        registration.evidenceRef.length > 0
    )
}

/**
 * Validate a route's optional self-qualifying trio as a complete group.
 * Returns the qualification when present and complete, `null` when wholly absent, and throws when
 * partial — a half-qualified route is a registration defect, not a runtime fallback.
 */
export function routeSelfQualification(
    route: RouteRegistration,
): { readonly bodyProfileId: string; readonly admission: QualifiedAdmission; readonly evidenceRef: string } | null {
    // ABSENT and INVALID are different findings. A member that was never supplied means the route
    // defers to a corroborated model; a member supplied as `""` is a malformed registration and
    // must never be read as deference — that silent reading is how an unevidenced route would
    // acquire a profile by omission.
    const supplied = [
        route.bodyProfileId !== undefined,
        route.admission !== undefined,
        route.evidenceRef !== undefined,
    ]
    const suppliedCount = supplied.filter(Boolean).length
    if (suppliedCount === 0) return null
    if (suppliedCount !== supplied.length) {
        throw new TypeError(
            `Route ${route.providerId}/${route.modelId} is half-qualified: bodyProfileId, admission and evidenceRef must be present together or absent together`,
        )
    }
    for (const [name, value] of [
        ["bodyProfileId", route.bodyProfileId],
        ["evidenceRef", route.evidenceRef],
    ] as const) {
        if (typeof value !== "string" || value.length === 0) {
            throw new TypeError(
                `Route ${route.providerId}/${route.modelId} supplies an empty ${name}; a self-qualifying route must name a profile and its committed evidence`,
            )
        }
    }
    return {
        bodyProfileId: route.bodyProfileId!,
        admission: route.admission!,
        evidenceRef: route.evidenceRef!,
    }
}

function immutableMap<K, V>(entries: readonly (readonly [K, V])[]): ReadonlyMap<K, V> {
    const source = new Map(entries)
    let result: ReadonlyMap<K, V>
    const view = {
        get size() { return source.size },
        get: (key: K) => source.get(key),
        has: (key: K) => source.has(key),
        entries: () => source.entries(),
        keys: () => source.keys(),
        values: () => source.values(),
        forEach: (callback: (value: V, key: K, map: ReadonlyMap<K, V>) => void, thisArg?: unknown) =>
            source.forEach((value, key) => callback.call(thisArg, value, key, result)),
        [Symbol.iterator]: () => source[Symbol.iterator](),
    }
    result = Object.freeze(view)
    return result
}

/** Route-table key. Routes are provider-scoped: the same model name on two providers is two routes. */
export function routeKey(providerId: string, modelId: string): string {
    return `${providerId}/${modelId}`
}

/**
 * Providers whose reported API model identity is corroborated by default, and the scope of that
 * trust. This is the mechanism behind EP-B step 2: `anthropic/claude-opus-5` reaches its model
 * registration without needing an explicit route entry, while a gateway echoing a familiar model
 * name does not — an echoed name is not evidence of the backing model, and admitting it would let
 * any proxy inherit another model's qualification.
 *
 * WHAT THIS DOES AND DOES NOT ESTABLISH — do not overstate it. The key is the **configured provider
 * ID**, and that is all this table sees. OpenCode permits configured endpoint/SDK/`baseURL`
 * overrides under an unchanged provider ID (`provider.ts:1394–1429,1664–1685` at `ad0cbb2`), and
 * ICM's lookup identity carries none of those facts. So an entry here corroborates *the provider ID
 * the host was configured with*, NOT transport provenance, and it is not proof that the request
 * reached that vendor. It is the weakest claim that still discriminates: a default-configured
 * first-party route from an arbitrary aggregator route.
 *
 * The override works in BOTH directions and an explicit `RouteRegistration` always wins: a route
 * may carry `corroboration: null` to withdraw trust from a redirected first-party ID, or a
 * `registered-gateway-attestation` to grant it to a gateway that has earned one.
 */
export const PROVIDER_CORROBORATION: ReadonlyMap<string, IdentityCorroboration> = immutableMap<
    string,
    IdentityCorroboration
>([
    [
        "anthropic",
        Object.freeze({ source: "configured-provider-id", scope: "reported-api-model-id" } as const),
    ],
])

/**
 * Configured routes/aliases.
 *
 * Deliberately EMPTY at CP-ctx-058 L1: every model qualified today is reached through its
 * first-party provider's corroboration above, so no route entry is earned yet. A3 adds the GPT
 * roster's route-keyed entries and Phase B adds the hosted routes that qualify themselves
 * (`opencode/kimi-k3`, `opencode-go/glm-5.3`, `opencode-go/deepseek-v4-pro`,
 * `google/antigravity-gemini-3.8-flash-high`). The shape ships now because those routes cannot be
 * expressed by a model-level table at all.
 */
export const ROUTE_REGISTRATIONS: ReadonlyMap<string, RouteRegistration> = immutableMap<
    string,
    RouteRegistration
>([])

/**
 * Corroborated API-model registrations. Qualification is independent of runtime availability, and
 * there is no family/alias inheritance: each id is admitted on its own evidence.
 *
 * TWO ADMITTED, ONE NOT. Opus and Sonnet select the two all-family facades — one artifact, two
 * counting rules — and EACH NAMES ITS OWN CONFORMANCE RESULT rather than sharing one. That is not
 * bookkeeping: they are different rules over the same asset, qualified against different reference
 * populations (3,095 body rows at family 2; 63 full-message rows at family 3), and a shared
 * evidence reference would let one rule's qualification stand in for the other's.
 *
 * Fable remains registered and NOT admitted: its qualification is A5/L7's, pending its own
 * campaign. Its presence records that the id is known, not that it is supported.
 */
export const CLAUDE_MODEL_REGISTRATIONS: ReadonlyMap<string, ModelProfileRegistration> = immutableMap<
    string,
    ModelProfileRegistration
>([
    ["claude-opus-5", Object.freeze({
        apiModelId: "claude-opus-5",
        admission: "exact" as const,
        bodyProfileId: "claudeUtokV5Opus",
        evidenceRef: "testing/model-tokenizers/cp-ctx-058/results/opus-profile2-conformance.json",
    })],
    ["claude-sonnet-5", Object.freeze({
        apiModelId: "claude-sonnet-5",
        admission: "exact" as const,
        bodyProfileId: "claudeUtokV5Sonnet",
        evidenceRef: "testing/model-tokenizers/cp-ctx-058/results/sonnet-profile3-conformance.json",
    })],
    ["claude-fable-5-1", Object.freeze({ apiModelId: "claude-fable-5-1", admission: "unavailable" as const })],
])
