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

/**
 * The family of reported model identities a corroborating provider can actually speak for.
 *
 * ⚠ WHY THIS EXISTS. Without it, corroboration was keyed on the PROVIDER ALONE, so an `openai/…`
 * route reporting `claude-opus-5` reached the Claude model registration at step 2 and was admitted
 * as EXACT — a first-party provider vouching for a model it does not serve. Corroboration answers
 * "does this provider's report identify the backing model?", and a provider can only answer that for
 * identities within its own namespace. Outside it, the report is uncorroborated: step 2 is skipped
 * and resolution continues to the class policy or the declared fallback.
 */
export type IdentityNamespace = "claude" | "gpt"

/**
 * Namespace membership, tested against the REPORTED api identity.
 *
 * Deliberately BROADER than `GPT_GENERATION_CLASS_PATTERN`: that pattern answers "is this in the
 * o200k generation class" and excludes `gpt-4`/`gpt-3.5` as cl100k-era. This answers the different
 * question "does OpenAI serve this identity", and it does serve those — so a namespace built from
 * the generation-class pattern would wrongly treat a corroborated `gpt-4` report as foreign.
 */
const IDENTITY_NAMESPACE_PATTERNS: Readonly<Record<IdentityNamespace, RegExp>> = Object.freeze({
    claude: /^claude[-.]/i,
    gpt: /^(?:gpt[-.]|o\d|codex|chatgpt[-.])/i,
})

export function identityInNamespace(namespace: IdentityNamespace, apiModelId: string): boolean {
    return IDENTITY_NAMESPACE_PATTERNS[namespace].test(apiModelId.trim())
}

export interface IdentityCorroboration {
    readonly source: CorroborationSource
    readonly scope: CorroborationScope
    /** The identity family this corroboration can speak for. */
    readonly namespace: IdentityNamespace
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
    apiModelId: string | null | undefined,
): boolean {
    if (!corroboration) return false
    if (!CORROBORATION_SOURCES.has(corroboration.source)) return false
    if (corroboration.scope !== "reported-api-model-id") return false
    // THE NAMESPACE GATE. A provider corroborates only identities it serves; a report outside its
    // namespace is uncorroborated, however first-party the route is.
    if (typeof apiModelId !== "string" || apiModelId.length === 0) return false
    return identityInNamespace(corroboration.namespace, apiModelId)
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
    /**
     * CP-ctx-058 L4 — the class-proxy POLICY this route's qualification belongs to.
     *
     * REQUIRED whenever `admission` is `class-proxy`, enforced by `routeSelfQualification` and by
     * that function's discriminated return type. A route-registered class proxy is still a class
     * proxy: it is admitted on a generation-class policy's evidence, not on exact-model evidence,
     * and a reader told only the executable cannot tell the two apart — the o200k engine backs an
     * exact `gpt-6-astra` registration and the generation-class policy alike.
     */
    readonly classProxyId?: string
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
          readonly admission: Exclude<QualifiedAdmission, "class-proxy">
          readonly bodyProfileId: string
          readonly evidenceRef: string
          /**
           * NOT PERMITTED on this arm. An exact or qualified-proxy registration is keyed at the
           * corroborated API identity itself, so there is no class policy to name.
           */
          readonly classProxyId?: never
      }
    | {
          readonly apiModelId: string
          readonly admission: "class-proxy"
          readonly bodyProfileId: string
          readonly evidenceRef: string
          /**
           * CP-ctx-058 L8a (design Rev 2 §7) — NON-NULL BY TYPE, exactly as `RouteQualification`
           * already requires at the route level.
           *
           * Rev 1 proposed an optional field "required when admission is class-proxy". The route
           * side had already demonstrated the stronger contract, and the reason is the L4a defect:
           * three route-registered GPT proxies resolved with `classProxyId: null` and therefore
           * rendered the o200k EXECUTABLE as their basis — the very engine an exact registration
           * would select, so the label could not distinguish exact-model evidence from a
           * generation-class guess. Making the invalid state unrepresentable rather than validated
           * is what stops that being rewritten at the model level too.
           */
          readonly classProxyId: string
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
 * A model registration's qualification, in the same shape the route level already returns.
 *
 * `null` means the row is registered and NOT admitted — a known id that records its own
 * unsupportedness, which is a different finding from "no association at all".
 */
export type ModelQualification =
    | {
          readonly bodyProfileId: string
          readonly admission: Exclude<QualifiedAdmission, "class-proxy">
          readonly evidenceRef: string
          /** No class policy participated: this registration is keyed at the API identity. */
          readonly classProxyId: null
      }
    | {
          readonly bodyProfileId: string
          readonly admission: "class-proxy"
          readonly evidenceRef: string
          readonly classProxyId: string
      }

/**
 * CP-ctx-058 L8a (design Rev 2 §7) — validate one model registration and return its qualification.
 *
 * WHY THIS EXISTS BESIDE `isQualifiedRegistration`. That function answers a narrower question —
 * "may this row select a profile at all" — and it is a type guard, so it cannot carry the class
 * POLICY that a class-proxy row must supply. Step 2 previously hardcoded `classProxyId: null` on
 * the reasoning that a corroborated model is keyed at its own identity; true of an exact
 * registration and false of a class-proxy one, which is the L4a defect arriving through the model
 * door instead of the route door.
 *
 * THROWS on a malformed row rather than degrading, and the registry calls it for EVERY registered
 * row at construction. `isQualifiedRegistration` only inspects a row when a lookup happens to
 * reach it, so without construction-time validation a malformed DORMANT row survives until the
 * first identity that touches it — which is to say, until production.
 */
export function modelQualificationOf(
    registration: ModelProfileRegistration,
): ModelQualification | null {
    if (registration.admission === "unavailable") {
        // A registered-but-unadmitted row must carry no qualification fields at all; naming a
        // profile it does not admit would leave two readings of the same row.
        for (const field of ["bodyProfileId", "evidenceRef", "classProxyId"] as const) {
            if ((registration as Record<string, unknown>)[field] !== undefined) {
                throw new TypeError(
                    `Model registration ${registration.apiModelId} is not admitted but supplies ${field}; an unavailable registration records that the id is KNOWN, not that it has a profile`,
                )
            }
        }
        return null
    }
    for (const [name, value] of [
        ["bodyProfileId", registration.bodyProfileId],
        ["evidenceRef", registration.evidenceRef],
    ] as const) {
        if (typeof value !== "string" || value.length === 0) {
            throw new TypeError(
                `Model registration ${registration.apiModelId} supplies an empty ${name}; an admitted registration must name a profile and its committed evidence`,
            )
        }
    }
    if (registration.admission === "class-proxy") {
        if (typeof registration.classProxyId !== "string" || registration.classProxyId.length === 0) {
            throw new TypeError(
                `Model registration ${registration.apiModelId} admits as class-proxy without naming its class policy; a class proxy is admitted on a policy's evidence and must say which`,
            )
        }
        return {
            bodyProfileId: registration.bodyProfileId,
            admission: "class-proxy",
            evidenceRef: registration.evidenceRef,
            classProxyId: registration.classProxyId,
        }
    }
    if ((registration as { classProxyId?: unknown }).classProxyId !== undefined) {
        throw new TypeError(
            `Model registration ${registration.apiModelId} names a class policy but does not admit as class-proxy; an exact or qualified-proxy registration is keyed at its own identity`,
        )
    }
    return {
        bodyProfileId: registration.bodyProfileId,
        admission: registration.admission,
        evidenceRef: registration.evidenceRef,
        classProxyId: null,
    }
}

/**
 * Validate a route's optional self-qualifying trio as a complete group.
 * Returns the qualification when present and complete, `null` when wholly absent, and throws when
 * partial — a half-qualified route is a registration defect, not a runtime fallback.
 */
export type RouteQualification =
    | {
          readonly bodyProfileId: string
          readonly admission: Exclude<QualifiedAdmission, "class-proxy">
          readonly evidenceRef: string
          /** No class policy participated: this route is keyed at itself. */
          readonly classProxyId: null
      }
    | {
          readonly bodyProfileId: string
          readonly admission: "class-proxy"
          readonly evidenceRef: string
          /**
           * NON-NULL BY TYPE. This is the guard: a class-proxy admission that cannot name its
           * policy is unrepresentable rather than merely discouraged, so the defect that shipped
           * at L4a — three route-registered GPT proxies resolving with `classProxyId: null` and
           * therefore rendering the o200k EXECUTABLE as their basis — cannot be rewritten.
           */
          readonly classProxyId: string
      }

export function routeSelfQualification(route: RouteRegistration): RouteQualification | null {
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
    // CP-ctx-058 L4 — a class-proxy route MUST name its policy, checked at the same boundary that
    // already enforces group completeness. Validated here rather than only typed, because the
    // registration tables are data: the type stops a hand-written call, this stops a table row.
    if (route.admission === "class-proxy") {
        if (typeof route.classProxyId !== "string" || route.classProxyId.length === 0) {
            throw new TypeError(
                `Route ${route.providerId}/${route.modelId} admits as class-proxy without naming its class policy; a class proxy is admitted on a generation-class policy's evidence and must say which`,
            )
        }
        return {
            bodyProfileId: route.bodyProfileId!,
            admission: "class-proxy",
            evidenceRef: route.evidenceRef!,
            classProxyId: route.classProxyId,
        }
    }
    if (route.classProxyId !== undefined) {
        throw new TypeError(
            `Route ${route.providerId}/${route.modelId} names a class policy but does not admit as class-proxy; an exact or qualified-proxy route is keyed at itself`,
        )
    }
    return {
        bodyProfileId: route.bodyProfileId!,
        admission: route.admission as Exclude<QualifiedAdmission, "class-proxy">,
        evidenceRef: route.evidenceRef!,
        classProxyId: null,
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
        Object.freeze({
            source: "configured-provider-id",
            scope: "reported-api-model-id",
            namespace: "claude",
        } as const),
    ],
    // CP-ctx-058 A3. Added for the same reason and with the same narrow meaning as `anthropic`: the
    // configured first-party provider ID. It changes nothing for GPT today — no `openai` API-model
    // registration exists, so step 2 finds none and resolution continues to the class proxy — and it
    // is what lets L7's exact-route confirmation become reachable by adding a MODEL registration
    // rather than a route entry, once that evidence exists.
    [
        "openai",
        Object.freeze({
            source: "configured-provider-id",
            scope: "reported-api-model-id",
            namespace: "gpt",
        } as const),
    ],
    // CP-ctx-058 L9-U — `google` IS NOT CORROBORATED HERE, and its absence is a decision.
    //
    // L8a added it so the Gemini 3.1 Pro registration could be keyed at the MODEL rather than at a
    // route (CP §7 B3). The user's 2026-09-18 ruling withdrew the Gemma-4 vocabulary that
    // registration selected, so the entry it existed to reach is gone, and a corroboration grant
    // whose only consumer has been removed is a standing trust grant with nothing behind it —
    // exactly the uncorroborated-proxy surface EP-B's ordering exists to refuse. It returns with
    // the Gemini row it serves, not before.
])

/**
 * GPT-5+ / codex / o-series routing pattern — the CLASS-PROXY POLICY's match rule.
 *
 * `o[0-9]` is anchored to a non-letter boundary so it matches "o1"/"o3-mini" but never an 'o' inside
 * "opus"/"sonnet" (verified: no current Claude id collides). `gpt-3.5` / `gpt-4` stay excluded
 * deliberately — cl100k-era, not o200k.
 *
 * CP-055 `26308a6`. The GPT arm matches a generation CLASS (`gpt-[5-9]`, plus `gpt-\d\d` for
 * two-digit successors), never a single-generation literal. The former `gpt-5` literal silently
 * demoted the next model in an already-routed family to the bytelen fallback: `gpt-6-astra` matched
 * nothing and so over-projected, measured at ~4x o200k over incremental-tail session text — which
 * tripped overflow protection below the true input ceiling: 38 withholding events and 8 autonomous
 * queue applications in one session. Failing SAFE is not failing WELL: the fallback is for genuinely
 * unknown families, not for the successor of a family we route.
 *
 * SINGLE-HOMED HERE AT L3, and the reason is the drift its own former docblock warned about. Two
 * consumers now need it — the OVERFLOW counter resolver (`token-utils.ts`, which re-exports this
 * binding so its existing importers and calibration probes are unchanged) and the ORDINARY class-proxy
 * policy the registry consults. This module is a leaf with no imports, so the registry can read the
 * rule as data without importing state-bearing `token-utils.ts` and closing a cycle. A second copy in
 * the registry would be exactly the "hand-copied snapshot that can silently drift" the export existed
 * to prevent — and the two paths disagreeing about which models are GPT is a mixed-basis defect.
 *
 * WHAT IT DOES NOT ESTABLISH: routing here retains the available o200k basis; it does not establish
 * any GPT model's exact server encoding. That is why a match admits as `class-proxy` and never as
 * `exact` (CP A3, EP-4).
 */
export const GPT_GENERATION_CLASS_PATTERN = /gpt-[5-9]|gpt-\d\d|codex|(?:^|[^a-z])o[0-9]/

/**
 * The GPT generation-class policy's identity — CP-ctx-058 L4, single-homed HERE rather than in the
 * registry's `DEFAULT_CLASS_PROXIES`.
 *
 * Two places name this policy: the pattern-matched policy object, and the three roster routes that
 * qualify themselves on the SAME evidence class. Before L4b they carried the string independently
 * — which is the drift shape this file already single-homes `GPT_GENERATION_CLASS_PATTERN` to
 * avoid, and the registry cannot own it because the registry imports from here.
 */
export const GPT_GENERATION_CLASS_POLICY_ID = "gpt-generation-class-o200k"

/** The one profile a generation-class match selects, and the evidence that qualifies the rule. */
export const O200K_BODY_PROFILE_ID = "o200kBaseLiteral"

/**
 * The committed o200k conformance record — CP-ctx-058 L4b.
 *
 * REPOINTED FROM THE IN-SUITE TEST, which L3 adopted as a deliberate deviation because no
 * committed record existed yet (§1.4 forbade writing to the evidence home from this worktree).
 * The evidence stream has since published one (57/57 reference plans + 8/8 literal-marker
 * controls; the comparator refuses a wrong profile kind and a mutated corpus BEFORE comparing),
 * so the deviation is closed by evidence rather than argued away. The in-suite test remains the
 * RECIPE — it re-derives the same result on every `npm test`, which an external snapshot cannot.
 *
 * ONE constant for both consumers, deliberately: the three roster routes and the pattern-matched
 * policy are the SAME evidence class, so splitting them would reintroduce exactly the two-place
 * literal `GPT_GENERATION_CLASS_POLICY_ID` above exists to prevent.
 *
 * This stays an INFORMATIONAL string. Product code must not dereference it — the CP records it as
 * informational, and a filesystem read here would make a registration table depend on a path that
 * does not ship with the package.
 */
export const O200K_REFERENCE_EVIDENCE_REF =
    "testing/model-tokenizers/cp-ctx-058/results/o200k-reference-conformance.json"

/**
 * The committed ROUTE evidence — CP-ctx-058 L7, 2026-09-19.
 *
 * DISTINCT FROM `O200K_REFERENCE_EVIDENCE_REF` ABOVE, and the distinction is the whole point of
 * the exact/class-proxy split. That record proves the o200k ADAPTER against the package's own
 * reference plans (57/57 + 8/8); it says nothing about which encoding a proprietary hosted route
 * actually serves, and the runbook says so outright: it "deliberately does not identify a
 * proprietary route's server encoding". This record is the other half — paired same-topology
 * generation requests on the live OAuth routes, differenced against a fixed `x` control.
 *
 * An exact route names ITS OWN evidence. Fable set the pattern at L7 by sharing Opus's *rule*
 * while citing its own measurements; these routes share the o200k *rule* and cite theirs.
 *
 * ⚠ SCOPE, AND IT IS NOW MEASURED RATHER THAN ARGUED. This registration originally carried
 * `known-limitation: gpt-position-fitness-final-user-only`, because the route evidence was
 * final-user position only. **That limitation is RETIRED for the tool-result position**, which is
 * the position ICM reads most on these routes: a bounded lane on 2026-09-19 put the same fixture
 * bytes in a completed tool output and measured 10 requests per route, and every row returned the
 * o200k prediction EXACTLY — trailing newline runs at 16/17/64, a trailing space run, a CRLF run,
 * a literal `<|endoftext|>`, and a CJK run, difference 0 on both routes with a constant envelope
 * and a stable repeat. So the Codex backend does not strip, collapse or normalize a body carried
 * in a `tool_result`, and the profile's count equals the provider's marginal charge there.
 * Evidence: `testing/model-tokenizers/cp-ctx-058/results/gpt-position-gate-20260919.json`.
 *
 * Why that mattered enough to spend requests on: CP-ctx-058's paired known-family controls had
 * shown Opus 5 and Sonnet 5 BOTH returning [2,3,2,3,2,3] in tool-result position where their
 * rules predict [1,1,1,1,1,1] and [1,2,1,2,2,2] — provider-side framing CAN move an observed body
 * delta with identical body bytes. It does not here, and that is a measurement rather than an
 * inference from the Claude result.
 *
 * STILL UNMEASURED, deliberately: the non-final-user position. User text is already covered by
 * the final-user lane, and under ONE encoding the transformation risk for a user body is not
 * distinct from a tool body — unlike the Claude case, where two candidate rules made position
 * selection-relevant. Recorded as a bound, not sold as coverage.
 *
 * WHY `evidenceRef` STILL NAMES THE EXACT-ROUTE RESULT. A registration's `evidenceRef` should
 * reach the evidence for the claim the registration MAKES — the admission, which the final-user
 * lane established. The position result is a sibling that retires a caveat on that claim rather
 * than replacing its basis, so it is named here rather than substituted there.
 *
 * Informational only, like its sibling: product code must not dereference it.
 */
export const GPT_EXACT_ROUTE_EVIDENCE_REF =
    "testing/model-tokenizers/cp-ctx-058/results/gpt-exact-route-post-relogin-20260919.json"

/**
 * The identity shell shared by every `openai` roster route, extracted at L7 when the roster
 * stopped being uniform. Holding it in one place keeps the promoted and unpromoted entries
 * differing ONLY in the three fields that carry the evidence claim — admission, evidenceRef and
 * the presence or absence of classProxyId — so the split below cannot hide an unintended
 * difference in identity or corroboration.
 *
 * `apiModelId` stays null for all three. L7 measured what these routes COUNT, not what they are
 * called: no trustworthy API model identity is reported for them, which is why they remain
 * route-keyed and why the class-proxy trio cannot be deleted even now.
 */
const gptRouteIdentity = (modelId: string) =>
    ({
        providerId: "openai" as const,
        modelId,
        apiModelId: null,
        corroboration: Object.freeze({
            source: "configured-provider-id",
            scope: "reported-api-model-id",
            namespace: "gpt",
        } as const),
    }) as const

/**
 * Configured routes/aliases.
 *
 * CP-ctx-058 A3, AS RESOLVED BY L7 — the GPT roster's three route-keyed entries no longer share
 * one admission. A3 registered all three as `class-proxy` because, while the o200k rule was
 * qualified by reference evidence, "**which** encoding these specific routes serve is an open cell
 * until L7's walkthrough confirms it". L7 ran that walkthrough on 2026-09-19 and the cell is now
 * closed for two of the three: `gpt-6-astra` and `gpt-5.6-sol` are `exact` on their own route
 * evidence, and `gpt-5.6-terra` — never measured — remains `class-proxy`.
 *
 * All three stay keyed at the ROUTE rather than the model level, because no trustworthy API model
 * identity is reported for any of them; that is the case CP A1 reserves route qualification for,
 * and L7 did not change it. Measuring what a route COUNTS is not learning what it is CALLED.
 *
 * WHY REGISTER THEM WHEN THE CLASS PATTERN ALREADY MATCHES. The pattern is a catch-all for
 * unregistered successors; these are NAMED roster routes carrying their own evidence reference, which
 * is what makes the per-model completion record checkable. Both paths select the same profile with
 * the same admission — they differ only in `basis` (`route-qualification` vs `class-proxy`), which is
 * the diagnostic distinction between "we registered this route" and "a generation rule caught it".
 *
 * ⚠ HOW L7 PROMOTED THESE, recorded because the same mechanic governs the next onboarding:
 * resolution is route-FIRST, so a self-qualifying route SHORT-CIRCUITS step 2 and wins over any
 * model-level registration for the same identity. Adding an `openai` entry to
 * `MODEL_REGISTRATIONS` beside these would therefore have changed nothing, which is why promotion
 * was done by editing these entries in place. The alternative route — deleting an entry so step 2
 * reaches a new model registration — stays available and is safe because `corroboration` below is
 * the provider-level value rather than `null`; it was NOT taken, because deletion additionally
 * requires a non-null corroborated API model identity and all three still report
 * `apiModelId: null`.
 *
 * ⚠ WHAT PROMOTION DID AND DID NOT CHANGE. Nothing about counting: all three routes selected
 * `o200kBaseLiteral` before L7 and all three select it now, so no token figure moves for any
 * route in any position. What moves is the CLAIM — `selectPreferred`'s admission decides whether
 * `context-observation.ts` labels the resulting counter decision `validated` or
 * `declared-fallback`, and `classProxyId` travels with the latter. The label is the deliverable
 * here, which is why its scope is stated on `GPT_EXACT_ROUTE_EVIDENCE_REF` rather than left to be
 * inferred.
 *
 * ⚠ CORRECTED AT L8a (design Rev 2 §6), THEN NARROWED AT L9-U. The L8a correction still holds and
 * is worth keeping: a bare route carrying no `bodyProfileId`/`admission`/`evidenceRef` trio IS the
 * design's own way of saying "this route is known and has no counter" (R-G2), because
 * `RouteRegistration.admission` is typed `QualifiedAdmission` and cannot express `unavailable`, and
 * the type is deliberately not widened to say it twice.
 *
 * What changed at L9-U is the POPULATION, not the rule. L8a added three self-qualifying open-weight
 * routes beside one bare route, and keyed Gemini 3.1 Pro at the model level. The user's 2026-09-18
 * ruling withdrew the vendored-vocabulary runtime form those four selections depended on, so the
 * three route entries and the Gemini 3.1 model entry are gone. `google/antigravity-gemini-3.8-flash-high`
 * is now the ONLY bare route here, and the four withdrawn routes reach the same declared fallback
 * by carrying no registration at all — which the disclosure suite pins for all five together.
 */
export const ROUTE_REGISTRATIONS: ReadonlyMap<string, RouteRegistration> = immutableMap<
    string,
    RouteRegistration
>([
    // CP-ctx-058 L7 — the roster SPLITS HERE, and the split is the evidence.
    //
    // `gpt-6-astra` and `gpt-5.6-sol` were measured on their own OAuth routes on
    // 2026-09-19: 12 requests each, envelope constant across all three `x` controls, and all 8
    // committed rows equal to the o200k prediction — including six that separate o200k from
    // cl100k by wide margins (emoji/ZWJ 30 vs 43, long-mixed 115 vs 136, CJK 19 vs 24, the
    // o200k special-string set 31 vs 34, TypeScript 35 vs 37, a 64-LF trailing run 4 vs 2).
    // The two literal-marker rows returned 6 and 5, so `<|endoftext|>` is counted as TEXT
    // rather than admitted as a structural special token, which is the encoding POLICY the
    // fixture isolates. That closes the open cell A3 opened: "**which** encoding these
    // specific routes serve". They are therefore `exact` and name their OWN route evidence.
    //
    // `gpt-5.6-terra` was NOT measured and stays `class-proxy` on the shared policy evidence.
    // Promotion is route-specific; a family verdict is exactly what `class-proxy` exists to
    // refuse, so a tested sibling must never carry an untested one with it.
    ...(["gpt-6-astra", "gpt-5.6-sol"] as const).map(
        (modelId) =>
            [
                routeKey("openai", modelId),
                Object.freeze({
                    ...gptRouteIdentity(modelId),
                    bodyProfileId: O200K_BODY_PROFILE_ID,
                    admission: "exact" as const,
                    evidenceRef: GPT_EXACT_ROUTE_EVIDENCE_REF,
                    // NO `classProxyId`, and its ABSENCE is load-bearing rather than incidental:
                    // `routeSelfQualification` throws on any non-undefined value here for a
                    // non-class-proxy admission, because an exact route is keyed at itself and has
                    // no policy to name. Writing `null` would throw too — the guard tests
                    // `!== undefined`, so the field must be omitted, not emptied.
                }),
            ] as const,
    ),
    [
        routeKey("openai", "gpt-5.6-terra"),
        Object.freeze({
            ...gptRouteIdentity("gpt-5.6-terra"),
            bodyProfileId: O200K_BODY_PROFILE_ID,
            admission: "class-proxy" as const,
            evidenceRef: O200K_REFERENCE_EVIDENCE_REF,
            // CP-ctx-058 L4 — this route is REGISTERED, but it is admitted on the
            // generation-class policy's evidence, not on exact-model evidence. Naming the policy
            // is what lets a reader tell this apart from an exact registration that would select
            // the very same o200k executable — now a live distinction rather than a hypothetical
            // one, since its two siblings above are exactly that exact registration.
            classProxyId: GPT_GENERATION_CLASS_POLICY_ID,
        }),
    ] as const,
    // ---------------------------------------------------------------------------------------------
    // CP-ctx-058 L9-U — the three hosted OPEN-WEIGHT routes are NOT registered here.
    //
    // L8a registered `opencode/kimi-k3`, `opencode-go/glm-5.3` and `opencode-go/deepseek-v4-pro` as
    // `class-proxy` selections over vendored open-weight vocabularies. The user's 2026-09-18 ruling
    // withdrew that RUNTIME FORM on resident memory (CP §7 B1, Rev 7): the vocabularies and their
    // two JavaScript loaders do not ship, so there is no counter for these routes to select and
    // registering them would name a profile the registry does not carry.
    //
    // They therefore take the declared fallback — legacy Claude-2 for ordinary counting, bytes for
    // overflow — and disclose it once per session through the unqualified first-use notice, which
    // is exactly the behaviour `google/antigravity-gemini-3.8-flash-high` below already has.
    //
    // THE OFFLINE CONFORMANCE IS NOT LOST, and that is why this is a withdrawal rather than a
    // failure: the counting rules were conformed exactly against pinned official artifacts
    // (210 / 229 / 1,476 / 217 rows), and those corpora are retained in the evidence home as the
    // compact WASM core's acceptance oracle. What does not ship is the JavaScript representation of
    // the vocabularies, not the evidence that the rules were right.
    //
    // AND DELIBERATELY STILL NO CATCH-ALL. There is no `DEFAULT_CLASS_PROXIES` pattern member for
    // `opencode-go/*`: a prefix policy would let ANY model that gateway names — present or future,
    // counted or not — inherit a qualification from its provider string alone, which is the
    // uncorroborated-proxy admission EP-B's ordering exists to refuse.
    // ---------------------------------------------------------------------------------------------
    // CP-ctx-058 L8a (R-G2) — Gemini 3.8 Flash: a BARE route, and that is the whole registration.
    //
    // It is registered so the route is KNOWN and so its resolution is pinned by a test, and it
    // carries no `bodyProfileId`/`admission`/`evidenceRef` trio, so `routeSelfQualification`
    // returns null and resolution falls through to the declared legacy fallback with
    // `admission: "unavailable"`. B1 §8 evaluated NO public tokenizer mapping for this model — it
    // is route-level runbook work — so there is nothing to qualify it with.
    //
    // `corroboration: null` IS RETAINED AT L9-U, and the reason has narrowed rather than lapsed.
    // L8a's reason was that the provider-level `google` trust would otherwise let a live host
    // reporting a non-null `gemini-…` identity reach step 2 and pick up the Gemini 3.1 Pro
    // registration — a different model's evidence inherited through a namespace match. That
    // specific hazard is gone with the registration and the `google` namespace themselves. What
    // remains is the general one: this route reports no trustworthy identity, so granting it any
    // corroboration would let a future model entry be inherited by name. Stating `null` keeps the
    // route's answer independent of what is added to the table later, which is what an explicit
    // route override is for.
    [
        routeKey("google", "antigravity-gemini-3.8-flash-high"),
        Object.freeze({
            providerId: "google",
            modelId: "antigravity-gemini-3.8-flash-high",
            apiModelId: null,
            corroboration: null,
        }),
    ] as const,
])

/**
 * Corroborated API-model registrations — the MODEL level of the two-level resolution, sibling to
 * `ROUTE_REGISTRATIONS` above. Its universe is any provider's corroborated API model id, not
 * Anthropic's alone, though it holds only Claude rows today. Qualification is independent of
 * runtime availability, and there is no family/alias inheritance: each id is admitted on its own
 * evidence.
 *
 * THREE ADMITTED. Opus and Sonnet select the two all-family facades — one artifact, two
 * counting rules — and EACH NAMES ITS OWN CONFORMANCE RESULT rather than sharing one. That is not
 * bookkeeping: they are different rules over the same asset, qualified against different reference
 * populations (3,095 body rows at family 2; 63 full-message rows at family 3), and a shared
 * evidence reference would let one rule's qualification stand in for the other's.
 *
 * CP-ctx-058 L7 — FABLE IS NOW ADMITTED, and it is the case that shows why the rule above is about
 * EVIDENCE rather than about profiles. Fable selects `claudeUtokV5Opus`, the same family-2 rule
 * Opus selects; what it does not do is borrow Opus's qualification. It names its own
 * `evidenceRef`, and that file is the reason it is admitted. Sharing a profile is a finding;
 * sharing an evidence reference would be inheritance, which is the thing this table refuses.
 *
 * What qualified it, in two parts. The BODY rule came from the narrowed shared-core campaign:
 * family 2 on every tested row, 46/46 callable rows passed, 54 ordinary rows in agreement with the
 * shared candidate, with `known-limitation: unicode-16-data` (U+0897, observed delta 4 against a
 * candidate 2) labelled and carried rather than waived. That campaign explicitly placed
 * non-final-user and tool-result PLACEMENTS outside its own scope, and those were what remained.
 *
 * The POSITION gates closed them, and the second closed in an unexpected way. Non-final-user is
 * clean family 2 — six deltas of 1 against a constant envelope. Tool-result returned
 * `[2,3,2,3,2,3]`, matching NEITHER candidate family vector, which looked like a Fable defect until
 * the paired known-family controls were run on the identical fixture: Opus 5 (the reference
 * implementation of family 2) and Sonnet 5 (of family 3) each returned the SAME `[2,3,2,3,2,3]`,
 * row for row, at their own constant envelopes (270/262/266 — the envelope cancels within a pair,
 * which is what differencing is for). Inside the provider's `tool_result` rendering the whitespace
 * run is INTERIOR — followed by frame or by the next text — so the trailing-whitespace rules that
 * distinguish the families never apply, and there is nothing in that position for them to differ
 * about. The gap was in the position PREDICTION MODEL, never in Fable's rule.
 *
 * ⚠ THE MODEL LEVEL IS NOT CLAUDE-ONLY BY DESIGN — L9-U. L8a added `gemini-3.1-pro-preview` here
 * as the first non-Anthropic and first model-level `class-proxy` row, precisely to demonstrate
 * that. The user's 2026-09-18 ruling withdrew the Gemma-4 vocabulary it selected, so the row is
 * gone with it. The two-level machinery that admitted it is untouched and is what a re-qualified
 * Gemini row would use again; nothing here was narrowed back to Anthropic.
 */
export const MODEL_REGISTRATIONS: ReadonlyMap<string, ModelProfileRegistration> = immutableMap<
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
    ["claude-fable-5-1", Object.freeze({
        apiModelId: "claude-fable-5-1",
        admission: "exact" as const,
        bodyProfileId: "claudeUtokV5Opus",
        evidenceRef: "testing/model-tokenizers/cp-ctx-058/results/fable-5-1-shared-core.json",
    })],
])
