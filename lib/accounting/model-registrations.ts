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

/** How a reported API identity was established, and over which claim it is trusted. */
export interface IdentityCorroboration {
    readonly source: string
    readonly scope: string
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

export function isQualifiedRegistration(
    registration: ModelProfileRegistration | undefined,
): registration is Extract<ModelProfileRegistration, { bodyProfileId: string }> {
    return registration !== undefined && registration.admission !== "unavailable"
}

/**
 * Validate a route's optional self-qualifying trio as a complete group.
 * Returns the qualification when present and complete, `null` when wholly absent, and throws when
 * partial — a half-qualified route is a registration defect, not a runtime fallback.
 */
export function routeSelfQualification(
    route: RouteRegistration,
): { readonly bodyProfileId: string; readonly admission: QualifiedAdmission; readonly evidenceRef: string } | null {
    const present = [
        typeof route.bodyProfileId === "string" && route.bodyProfileId.length > 0,
        route.admission !== undefined,
        typeof route.evidenceRef === "string" && route.evidenceRef.length > 0,
    ]
    const count = present.filter(Boolean).length
    if (count === 0) return null
    if (count !== present.length) {
        throw new TypeError(
            `Route ${route.providerId}/${route.modelId} is half-qualified: bodyProfileId, admission and evidenceRef must be present together or absent together`,
        )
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
 * Providers that corroborate the API model identity they report, and the scope of that trust.
 *
 * This is the mechanism behind EP-B step 2: a FIRST-PARTY DIRECT route corroborates its reported
 * `apiModelId`, so `anthropic/claude-opus-5` reaches its model registration without an explicit
 * route entry. A gateway or aggregator does NOT — an echoed familiar model name is not evidence of
 * the backing model, and admitting it would let any proxy inherit another model's qualification.
 * A gateway earns corroboration only by its own route registration.
 */
export const PROVIDER_CORROBORATION: ReadonlyMap<string, IdentityCorroboration> = immutableMap<
    string,
    IdentityCorroboration
>([
    [
        "anthropic",
        Object.freeze({ source: "first-party-direct-route", scope: "reported-api-model-id" }),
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
 * Sonnet and Fable are registered and NOT admitted — their qualification is pending (A2 and A5
 * respectively). Their presence records that the ids are known, not that they are supported.
 */
export const CLAUDE_MODEL_REGISTRATIONS: ReadonlyMap<string, ModelProfileRegistration> = immutableMap<
    string,
    ModelProfileRegistration
>([
    ["claude-opus-5", Object.freeze({
        apiModelId: "claude-opus-5",
        admission: "exact" as const,
        bodyProfileId: "selectedCtokV5Opus",
        evidenceRef: "Artifacts_Agents/research/2026-09-03_icm-claude-tokenizer-phase-b.md",
    })],
    ["claude-sonnet-5", Object.freeze({ apiModelId: "claude-sonnet-5", admission: "unavailable" as const })],
    ["claude-fable-5-1", Object.freeze({ apiModelId: "claude-fable-5-1", admission: "unavailable" as const })],
])
