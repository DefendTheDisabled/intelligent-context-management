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
        if (
            typeof registration.classProxyId !== "string" ||
            registration.classProxyId.length === 0
        ) {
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
        get size() {
            return source.size
        },
        get: (key: K) => source.get(key),
        has: (key: K) => source.has(key),
        entries: () => source.entries(),
        keys: () => source.keys(),
        values: () => source.values(),
        forEach: (
            callback: (value: V, key: K, map: ReadonlyMap<K, V>) => void,
            thisArg?: unknown,
        ) => source.forEach((value, key) => callback.call(thisArg, value, key, result)),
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

// CP-ctx-065 §7.1: a class default, not exact-model qualification. In particular, the
// body pilot does not qualify long contexts or the price of private reasoning.
export const CLAUDE_GENERATION_CLASS_POLICY_ID = "claude-generation-class-modern"
export const CLAUDE_GENERATION_CLASS_EVIDENCE_REF =
    "Artifacts_Agents/relay-files/2026-09-25T15-49_report_opus55-tokenizer-pilot-results.md"

export function claudeGenerationClassProfileFor(
    identity: string | null | undefined,
): string | null {
    if (typeof identity !== "string") return null
    // Recognize the namespace, family and generation, not an arbitrary digit in an alias.
    // Older number-first names (claude-3-5-sonnet) deliberately keep their incumbent.
    const match = /^claude[-._]([a-z]+(?:[-._][a-z]+)*)[-._](\d+)(?=$|[-._])/i.exec(identity.trim())
    if (!match) return null
    const major = Number(match[2])
    if (!Number.isSafeInteger(major) || major < 5) return null
    return match[1]!.toLowerCase() === "sonnet" ? "claudeUtokV5Sonnet" : "claudeUtokV5Opus"
}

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
 * three route entries and the Gemini 3.1 model entry are gone. At L9-U
 * `google/antigravity-gemini-3.8-flash-high` was the ONLY bare route here, and the four withdrawn
 * routes reached the same declared fallback by carrying no registration at all — which the
 * disclosure suite pinned for all five together.
 *
 * ⚠ THE POPULATION MOVED AGAIN AT B-L6, AND THE BARE CLASS IS NOW EMPTY — corrected at B-L6b,
 * where the stale present tense was found. B-L6 promoted all four Phase-B routes on measured
 * hosted parity, which included giving Gemini 3.8 the trio it deliberately lacked, so no bare
 * route survives (`cp058-route-first-registry.test.ts` asserts exactly that). The L8a RULE above
 * is untouched and still the design's way of saying "known, and no counter"; it simply has no
 * member today, and a successor re-introducing one is making a real design choice.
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
    // CP-ctx-058 B-L6 — the four Phase-B hosted routes, PROMOTED on measured hosted-route parity.
    //
    // WHAT CHANGED, AND WHY IT IS A DIFFERENT KIND OF EVIDENCE. L8a registered `opencode/kimi-k3`,
    // `opencode-go/glm-5.3` and `opencode-go/deepseek-v4-pro` as `class-proxy` selections over
    // vendored vocabularies; the user's 2026-09-18 ruling withdrew that RUNTIME FORM on resident
    // memory (CP §7 B1, Rev 7) and L9-U removed the registrations entirely, because a withdrawn
    // vocabulary leaves no counter for a route to select. The compact WASM core (B-L1..B-L4)
    // restored the counters in a form that ships. B-L6 then supplied the thing NONE of that work
    // had: evidence that the GATEWAY ACTUALLY SERVES THAT TOKENIZER.
    //
    // Offline conformance — 210 / 229 / 1,476 / 217 rows against pinned official oracles — says the
    // RULE is right. It says nothing about what `opencode-go`, `opencode` or the Antigravity tier
    // serve. B-L6 measured that directly, per route, by provider input-usage differencing against a
    // fixed control (runbook §6.2): 14 requests each, every target delta equal to this profile's
    // committed prediction, envelope constant across all three controls, repeat stable, zero
    // provider rejections. The predictions were committed BEFORE the first request (fixture
    // `b6a41ce`), and a blind verifier re-derived every delta and verdict from the raw runs.
    //
    // DISCRIMINATION WAS BUILT IN, NOT HOPED FOR. Each row was scored against FIVE rivals — the
    // other three compact profiles, o200k, and the legacy Claude-2 estimator — and a row no rival
    // disagreed with was refused as blind, as was any row predicting a zero delta (indistinguishable
    // from the body never reaching the tokenizer). So a pass says the server runs THIS rule rather
    // than merely something BPE-shaped.
    //
    // EACH ROUTE CITES ITS OWN EVIDENCE. Four separate result files, one per route: a shared
    // campaign is not a shared qualification, and §4.5 exists to keep exactly that distinction.
    //
    // SCOPE — `known-limitation: <route>-position-fitness-final-user-only`. The lane measured the
    // FINAL-USER position only. Every row is deliberately position-INSENSITIVE (interior whitespace
    // only; no row ends in whitespace), so the ENCODING IDENTITY it establishes does not depend on
    // the position it was measured in. Whether a backend TRANSFORMS tool bodies is a different
    // question, unmeasured on these three transports, and owed as a bounded follow-up (~8 requests
    // per route). Promotion stands on the first question: it moves these routes off the Claude-2
    // general-purpose estimator onto the exact tokenizer, and no plausible body transformation is
    // larger than the error that retires.
    //
    // ⚠ B-L6e — THAT FOLLOW-UP HAS BEEN RUN (B-L6d's lanes, 2026-09-19), AND ITS LAST CLAUSE NEEDS
    // NARROWING RATHER THAN WITHDRAWAL. As a claim about MAGNITUDE it stands: the exact tokenizer
    // still retires far more error than anything measured here introduces. What it quietly assumed
    // is that a body transformation would be small AND UNDIRECTED. On one of these transports it is
    // neither — it is systematic and SIGNED, and a signed error is not made safe by being small,
    // because it accumulates in one direction and lands on removal credit.
    //
    // THE LANE. 40 requests, 40 measured, 0 provider rejections, 0 transport failures, route
    // identity correct on every run. The instrument is a FRAME rule committed before the first
    // request — `frame_H = inputTotal − count_H(body)` under the route's own compact profile —
    // scored on two hypotheses: H1, the raw body as ICM counts it, and H2, the JSON-string-escaped
    // form the body travels in inside a JSON value. Clause (ii) is scored on the H1/H2 pair ONLY:
    // two tokenizers agreeing on these rows say nothing about whether the body was transformed, so
    // rival profiles are carried as diagnostics that cannot fail a lane.
    //
    //   opencode/kimi-k3                            H1 spread  0   H2 spread  60   CONFIRMED H1
    //   opencode-go/deepseek-v4.1-flash             H1 spread  1   H2 spread  60   CONFIRMED H1
    //   opencode-go/glm-5.3-flash                   H1 spread  1   H2 spread  62   CONFIRMED H1
    //   google/antigravity-gemini-3.8-flash-high    H1 spread 15   H2 spread 124   NOT ESTABLISHED
    //
    // `opencode/kimi-k3`: the TOOL-RESULT HALF OF ITS LIMITATION IS RETIRED ON MEASUREMENT. Ten
    // runs, every frame 296, spread 0 — the gateway counts a body carried in a tool result exactly
    // as this profile does. Evidence
    // `testing/model-tokenizers/cp-ctx-058/results/phase-b-tool-result-kimi-20260919.json`. The two
    // Flash routes carry the same retirement at their own entries below, each citing its own file.
    // `google/antigravity-gemini-3.8-flash-high` is MEASURED AND NOT CLEAN — see its entry.
    //
    // THE TWO BASE `opencode-go` ROUTES WERE NOT RUN — no roster agent points at them — so
    // `opencode-go-glm-5-3-position-fitness-final-user-only` and
    // `opencode-go-deepseek-v4-pro-position-fitness-final-user-only` STAY WHOLE. A reader will
    // reach for the sibling result, so state the reasoning exactly rather than leave it to be
    // guessed: body fidelity is a property of the TRANSPORT, not of the table, and the
    // `opencode-go` gateway measured clean on BOTH of its Flash routes. That is a real expectation
    // and it is still a BOUND BY REASONING, not a measurement. The byte-identical tokenizer tables
    // each pair shares bear on COUNTING and say nothing about RENDERING, so they do not shorten the
    // argument; and EP-4 forbids a route inheriting a sibling's evidence. ~10 requests each closes
    // it.
    //
    // NON-FINAL-USER REMAINS UNMEASURED ON ALL SIX ROUTES. B-L6d moved one half of one bound; the
    // rest is recorded as a bound, not sold as coverage.
    //
    // AND STILL DELIBERATELY NO CATCH-ALL. There is no `DEFAULT_CLASS_PROXIES` pattern member for
    // `opencode-go/*` or `opencode/*`. Each route below is named because each was MEASURED; a prefix
    // policy would let ANY model those gateways name — present or future, counted or not — inherit a
    // qualification from its provider string alone, which is the uncorroborated-proxy admission
    // EP-B's ordering exists to refuse.
    //
    // ⚠ B-L6b SUPERSEDES ONE SENTENCE HERE, AND IT IS WORTH READING AS A SUPERSESSION RATHER THAN A
    // RETRACTION. B-L6 wrote that `opencode-go/deepseek-v4.1-flash` — which production moved to on
    // 2026-09-19 — "is a DIFFERENT MODEL and is deliberately absent: EP-4 forbids inheriting a
    // sibling's evidence". That route is now PRESENT, immediately below `deepseek-v4-pro`. Nothing
    // in the rule changed: it is present because it ran its OWN 16-request lane and produced its
    // OWN evidence file, not because V4 Pro passed. EP-4 is what made B-L6b cost 16 requests instead
    // of one line. `opencode-go/glm-5.3-flash` — moved in the SAME config commit — made the same
    // point twice, and B-L6c SUPERSEDES the second half rather than retracting it. At B-L6b it was
    // the sharper example of the rule: its tokenizer table is digest-IDENTICAL to the registered
    // `glm-5.3`'s and it was STILL not registered, because its hosted lane was UNDETERMINED. It is
    // now registered — immediately below `glm-5.3` — and the rule is untouched, because what
    // changed is that the route was MEASURED, on an instrument built for it. An identical table
    // still licenses a PROFILE; only a measured route licenses a ROUTE.
    //
    // `apiModelId: null` / `corroboration: null` throughout, and both stay null on promotion. These
    // are proxy routes that report no trustworthy API identity — that is the open cell, and an
    // `exact` admission here is exact about WHICH ROUTE WAS MEASURED, not about a model identity the
    // gateway never disclosed. Granting corroboration would let a future model entry be inherited by
    // name; stating `null` keeps each route's answer independent of what is added to the table later,
    // which is what an explicit route override is for.
    // ---------------------------------------------------------------------------------------------
    [
        routeKey("opencode-go", "glm-5.3"),
        Object.freeze({
            providerId: "opencode-go",
            modelId: "glm-5.3",
            apiModelId: null,
            corroboration: null,
            bodyProfileId: "glm53Compact",
            admission: "exact" as const,
            evidenceRef:
                "testing/model-tokenizers/cp-ctx-058/results/phase-b-hosted-parity-glm53-20260919.json",
        }),
    ] as const,
    // ---------------------------------------------------------------------------------------------
    // CP-ctx-058 B-L6c — `opencode-go/glm-5.3-flash`, qualified on a DIFFERENT INSTRUMENT because
    // the usual one was refuted for this route.
    //
    // (ii) WHY ENVELOPE-DIFFERENCING HAS NO VERDICT HERE, and this is the load-bearing fact. Every
    // other route in this block was qualified by usage-differencing against a fixed one-byte `x`
    // control, which presupposes a CONSTANT envelope. This gateway's is not: B-L6b saw 149 vs 148 on
    // byte-identical controls, and B-L6c measured the frame centre moving ~147.5 → ~147 → ~145.5 →
    // ~146.5 across four phases — roughly 2 tokens/hour, server-side, with the harness exonerated by
    // measurement (the suspect per-request title counts 5 under the shipped facade on both controls;
    // caching and reasoning 0). A fixed envelope had already failed twice. So the lane STOPPED rather
    // than absorb ±1 into a differencing instrument whose fixture carries rows at `minMargin` 0 and 1.
    //
    // (i) THE RULE THAT REPLACED IT — frame consistency, five clauses, committed at `d538f5f` BEFORE
    // the first request and deep-compared at `--execute`. For each run, `frame_p = inputTotal −
    // count_p(body)`: the residue left when a candidate profile's own count of the body is subtracted
    // from the provider's reported input total. A profile that IS the server's tokenizer leaves a
    // frame that is stable even while the envelope drifts, because the drift lives in the frame and
    // cancels; a wrong profile leaves a frame that scatters with the body. Drift therefore stops being
    // the confound and becomes the thing the instrument tolerates. 13 requests, 13 measured, 0
    // rejections, 0 retries, `persistedModelID` `glm-5.3-flash` on every run:
    //
    //   glm53Compact (target)          {146, 147} — 147×10, 146×3     spread  1
    //   glm53CompactIgnoreMergesOff    {117,118,121,122,146,147}      spread 30   margin 29
    //   gemma4E4bItCompact             {139,141,142,144,147,150}      spread 11   margin 10
    //   kimiK3Compact                  9 values, 99–147               spread 48   margin 47
    //   deepseekV4ProCompact           8 values, 100–151              spread 51   margin 50
    //   o200kBaseLiteral               8 values, 98–151               spread 53   margin 52
    //   legacy-claude2                 9 values, 98–154               spread 56   margin 55
    //
    // A blind verifier re-derives every frame, spread, margin and clause from the raw runs and the
    // committed preflight, refusing the driver's own summary and verdict, and agrees; 6/6 arms fired,
    // including the DIRECTION-REVERSING one — the arm that fails if the rule would accept a rival.
    //
    // (iv) WHY THE DECISIVE RIVAL WAS COUNTED BY THE OFFICIAL TOKENIZER AND NOT THIS FACADE. The
    // rival that matters is `ignore_merges`-off on the SAME table — the one GLM's composites were
    // built to exclude, and the only one whose exclusion is not obvious. It cannot be served from
    // here: the loader gates a table at `verifyDigest` AND at `parseAndValidateManifest`, both
    // compiled in, so a deliberately-degraded variant cannot be loaded through the shipped path at
    // all. Its counts therefore come from the OFFICIAL tokenizer (`37d0b5d`). That oracle also
    // repaired an epistemic departure rather than merely filling a gap: it reproduces this facade on
    // all 10 bodies, so the constructed composite rows are now oracle-verified BY CONSTRUCTION
    // instead of facade-predicted.
    //
    // (iii) IDENTITY, established independently of the lane. `zai-org/GLM-5.3-Flash`'s published
    // `tokenizer.json` is BYTE-IDENTICAL to the pinned GLM-5.3's (B-L6b item 1; re-fetched and
    // re-hashed independently by B-L6c — 20,217,442 B, `19e77364…`), and it packs to `57732c4a…`,
    // the shipped container. That is why this row binds `glm53Compact` rather than earning a table:
    // §7's "New exact model ID, same candidate profile". Identity establishes that the two tokenizers
    // induce the same counting function; the lane establishes that the gateway SERVES it. Neither
    // substitutes for the other, which is why this route cites its OWN evidence file — now the only
    // field distinguishing it from an inherited row, since the binding no longer does.
    //
    // SCOPE, per-route — and B-L6e RETIRES ITS TOOL-RESULT HALF ON MEASUREMENT.
    // `known-limitation: opencode-go-glm-5-3-flash-position-fitness-final-user-only` was recorded
    // because the qualifying lane measured the FINAL-USER position only. B-L6d ran the tool-result
    // lane for this route on 2026-09-19 — 10 requests, 10 measured, 0 rejections — and it confirms
    // H1: frames 161×9 and 160×1, spread 1 against H2's 62. The single deviating frame is
    // `quote-backslash`, whose intrinsic offline seam spread is itself 1, so it is the seam and not
    // a transformation. The gateway counts a body carried in a tool result as this profile does.
    // Evidence
    // `testing/model-tokenizers/cp-ctx-058/results/phase-b-tool-result-glm53-flash-20260919.json`.
    // The NON-FINAL-USER position stays unmeasured and stays a bound by reasoning.
    //
    // Backend identity is unchanged by that lane and still NOT ESTABLISHED — `backendWitness`
    // is empty on every run, because the persisted assistant row holds no field carrying a resolved
    // backend identity and `persistedModelID` is the route label as configured, i.e. what was
    // requested rather than what answered. This is a ROUTE-LEVEL qualification under EP-4 with the
    // same re-qualification trigger as its siblings: re-run the lane if the gateway's backend mapping
    // changes. `apiModelId: null` / `corroboration: null` encode the absence.
    // ---------------------------------------------------------------------------------------------
    [
        routeKey("opencode-go", "glm-5.3-flash"),
        Object.freeze({
            providerId: "opencode-go",
            modelId: "glm-5.3-flash",
            apiModelId: null,
            corroboration: null,
            bodyProfileId: "glm53Compact",
            admission: "exact" as const,
            evidenceRef:
                "testing/model-tokenizers/cp-ctx-058/results/phase-b-roster-frame-consistency-glm53-flash-20260919.json",
        }),
    ] as const,
    [
        routeKey("opencode-go", "deepseek-v4-pro"),
        Object.freeze({
            providerId: "opencode-go",
            modelId: "deepseek-v4-pro",
            apiModelId: null,
            corroboration: null,
            bodyProfileId: "deepseekV4ProCompact",
            admission: "exact" as const,
            evidenceRef:
                "testing/model-tokenizers/cp-ctx-058/results/phase-b-hosted-parity-deepseek-20260919.json",
        }),
    ] as const,
    // ---------------------------------------------------------------------------------------------
    // CP-ctx-058 B-L6b — `opencode-go/deepseek-v4.1-flash`, the route PRODUCTION ACTUALLY RUNS.
    //
    // WHY IT IS A SEPARATE ENTRY AND NOT A WIDENED ONE. Config `a78f6e1` (2026-09-19T00:09-05:00)
    // moved `associate-deep` from `deepseek-v4-pro` to `deepseek-v4.1-flash` — hours before B-L6
    // qualified the base route. So B-L6 promoted a route the roster had already left, and the route
    // the roster arrived at was unregistered. This entry closes that gap for THIS route only.
    //
    // THE TAXONOMY CASE IS §7's "New exact model ID, same candidate profile", and both halves were
    // paid. (1) The TABLE: `deepseek-ai/DeepSeek-V4.1-Flash`'s published `tokenizer.json` was run
    // through the SHIPPED packer and produced a container digest-IDENTICAL to the one already packed
    // for V4 Pro (`005fefac…`). The two sources differ by 111 bytes — 110 inside `added_tokens` (9 of
    // 1,283 entries renamed at the SAME ids) and one trailing newline — while `model.vocab` (128,000),
    // `model.merges` (127,741, order identical), `pre_tokenizer` and `normalizer` are byte-identical,
    // and the packer reads no `added_tokens` at all (census 0 references, asserted with a firing
    // probe). Calibrated four ways before it would report: repacking the two pinned sources
    // reproduces both shipped digests; transposing two adjacent merge RANKS moves the digest;
    // rewriting two `added_tokens` does not. Evidence
    // `testing/model-tokenizers/cp-ctx-058/results/phase-b-roster-identity-20260919.json`.
    // (2) The ROUTE: 16 requests, 0 rejections, envelope constant at 175 across all three `x`
    // controls, `cacheRead` 0 throughout, repeat stable, and all 12 committed rows equal to their
    // predictions — re-derived from the raw runs by a blind verifier. Identity establishes that the
    // two tokenizers induce the same counting function; the lane establishes that the gateway SERVES
    // it. Neither substitutes for the other, which is why this route cites its own file below.
    //
    // THE ROW THAT MAKES THE SHARED PROFILE SAFE, and it was added for exactly this question. The
    // ONE population where the two published tokenizers differ is the nine renamed `added_tokens`.
    // Two rows put V4.1-only specials — `<｜System｜>` (id 128799) and `<｜deepseek_image｜>` (129264)
    // — into the request BODY as ordinary text, predicted under both hypotheses before the run, and
    // both returned the LITERAL count (6 and 8; the "special is active" arm predicted 2). The
    // gateway treats a body-embedded special as text, exactly as this packed table does. So ICM's
    // `added_tokens: []` policy matches the server on the only surface that could have diverged, and
    // NO F-6-class body-fidelity limitation is owed for this route.
    //
    // SCOPE, per-route — and B-L6e RETIRES ITS TOOL-RESULT HALF ON MEASUREMENT.
    // `known-limitation: opencode-go-deepseek-v4-1-flash-position-fitness-final-user-only` was
    // recorded because the qualifying lane measured the FINAL-USER position only; every row there is
    // deliberately position-INSENSITIVE. B-L6d ran the tool-result lane on 2026-09-19 — 10 requests,
    // 10 measured, 0 rejections — and it confirms H1: frames 213×7 and 212×3, spread 1 against H2's
    // 60. The NON-FINAL-USER position stays unmeasured and stays a bound by reasoning. Evidence
    // `testing/model-tokenizers/cp-ctx-058/results/phase-b-tool-result-deepseek-v41-flash-20260919.json`.
    //
    // ⚠ AND THIS ROUTE IS THE CROSS-TRANSPORT CONTROL THAT LOCALIZED THE GEMINI FINDING, which is
    // worth recording here because it is what makes that finding attributable rather than anecdotal.
    // Both routes predicted H1 = 18 for the `crlf-run` row. DeepSeek's frame held at 213 — identical to
    // its own 16-LF frame — while Gemini's fell 15. The same prediction matching on one transport
    // and failing on the other eliminates a defect in this CP's own CRLF counting, which would have
    // failed BOTH. See the Gemini entry below.
    //
    // Backend identity is unchanged by that lane and still NOT witnessed (`backendWitness` empty on
    // all 16 qualifying runs — the persisted assistant row holds no field carrying a resolved
    // backend identity, and `persistedModelID` is the route label as configured). This is therefore
    // a ROUTE-LEVEL qualification under EP-4, with the same re-qualification trigger as its four
    // siblings: re-run the lane if the gateway's backend mapping changes. `apiModelId: null` /
    // `corroboration: null` encode the absence.
    // ---------------------------------------------------------------------------------------------
    [
        routeKey("opencode-go", "deepseek-v4.1-flash"),
        Object.freeze({
            providerId: "opencode-go",
            modelId: "deepseek-v4.1-flash",
            apiModelId: null,
            corroboration: null,
            bodyProfileId: "deepseekV4ProCompact",
            admission: "exact" as const,
            evidenceRef:
                "testing/model-tokenizers/cp-ctx-058/results/phase-b-roster-parity-deepseek-v41-flash-retry-20260919.json",
        }),
    ] as const,
    [
        routeKey("opencode", "kimi-k3"),
        Object.freeze({
            providerId: "opencode",
            modelId: "kimi-k3",
            apiModelId: null,
            corroboration: null,
            bodyProfileId: "kimiK3Compact",
            admission: "exact" as const,
            evidenceRef:
                "testing/model-tokenizers/cp-ctx-058/results/phase-b-hosted-parity-kimi-20260919.json",
        }),
    ] as const,
    // Gemini 3.8 Flash High — the route whose mapping was purest inference until B-L6. The only
    // prior evidence was that Google's own SDK maps `gemini-3.1-pro` to Gemma-4's vocabulary; B1 §8
    // evaluated NO public mapping for 3.8 itself, which is why L8a left it BARE. It is now measured
    // on the 3.8 tier directly, so the registration rests on this route's own counts rather than on
    // a sibling's documented mapping.
    //
    // The tier is baked into the ROUTE ID: `-low`, `-medium` and `-tiered` are separate routes with
    // no evidence here and are deliberately absent.
    //
    // ⚠ B-L6e — ITS TOOL-RESULT POSITION IS NOW MEASURED (B-L6d, 2026-09-19) AND IT IS NOT CLEAN.
    // READ THIS AS A LIMITATION ON AN `exact` ROUTE, NOT A NOTE FOR SOME FUTURE QUALIFICATION: the
    // entry below has carried the full qualification trio since B-L6 (`774e8bd`). Records written
    // while the lane ran describe this route as "bare/unregistered — nothing to edit"; that was true
    // of L8a and is FALSE here, and it is corrected in CP §1.2 and runbook §6.17 alongside this.
    //
    // `known-limitation: google-antigravity-gemini-3-8-flash-high-tool-result-cr-stripped`. The
    // `<route>-position-fitness-final-user-only` bound above is DISCHARGED for this route's
    // tool-result half — by measurement, with a NEGATIVE result — and what that measurement found
    // travels under the label just named. Non-final-user stays under the original bound.
    //
    // THE MEASUREMENT. 10 requests, 10 measured, 0 rejections. Nine of ten frames sit at exactly
    // 301: both controls, both `newline-17` repeats, `cjk-run`, `quote-backslash`. The entire H1
    // spread of 15 is ONE row — `crlf-run`, whose body is `"L" + "\r\n"×8 + "R"`: 18 characters,
    // 18 UTF-8 bytes, EIGHT carriage returns and SIXTEEN whitespace characters. That whitespace
    // count is what makes it comparable to the 16-LF `newline-16` body, which is also 18 characters
    // — and it returned the SAME `inputTotal` (304) as that body. The carriage returns contributed
    // exactly zero tokens. THE ANTIGRAVITY TRANSPORT STRIPS CR FROM A TOOL-RESULT BODY.
    //
    // ⚠ THE COUNT IN THIS PARAGRAPH WAS WRONG UNTIL THE PHASE-B MERGE, and it is corrected here
    // rather than propagated because the error is load-bearing for the re-run owed below. Four
    // sites in this docblock called it "the 16-CRLF row", conflating its sixteen WHITESPACE
    // CHARACTERS with a count of CRLF PAIRS. The fixture is right in its own words — its
    // `witnesses` field reads "8 CRLFs" — and re-reading the row's bytes confirms eight. A
    // successor building the owed lone-CR row "by analogy with this one" from the prose would have
    // constructed a body with twice the whitespace of the one actually measured.
    //
    // CONTROLLED, NOT A LONE OBSERVATION — which is what attributes it to the transport rather than
    // to our own counting. `opencode-go/deepseek-v4.1-flash` predicted H1 = 18 for that same row and
    // MATCHED, its frame holding at 213; Gemini's fell to 286 against 301. A defect in this CP's
    // CRLF counting would have failed both.
    //
    // SIGN, BOUND AND CONSEQUENCE — what an F-6-class finding owes. ICM OVER-counts a CR-bearing
    // tool body on this route: 18 where the provider charged 3. The error is bounded above by this
    // profile's count of the body minus its count of the same body with every CR removed — 15
    // tokens on the measured 8-CRLF run, and ZERO on a CR-free body. It is therefore CONSERVATIVE
    // FOR OVERFLOW ENTRY, which fires early on an over-count, and UNSAFE FOR REMOVAL CREDIT, where
    // ICM would credit itself 18 tokens for freeing 3. CRLF is ordinary in tool output on this
    // platform, so the class is not exotic.
    //
    // WHAT IS DELIBERATELY NOT CLAIMED. `H1-with-CR-stripped` fits all ten rows at spread 0 and is
    // NOT adopted: it was formed after seeing the data. This lane cannot separate CR DELETED from
    // CRLF NORMALIZED TO LF — both predict 3 for an 8-CRLF body — so the mechanism is characterised,
    // not settled. It is carried as H3, owed a committed re-run whose decisive row this lane did not
    // carry: a LONE-CR RUN WITH NO LF, which counts as the empty body under deletion and as the
    // equivalent LF run under normalization. The BOUND above is usable before that re-run because
    // both hypotheses predict the same thing for a CRLF body — that the backend charges the LF-only
    // form — and a lone-CR body is exactly where they diverge.
    //
    // The FINAL-USER position is unaffected: B-L6 measured it and this route passed. Evidence
    // `testing/model-tokenizers/cp-ctx-058/results/phase-b-tool-result-gemma4-20260919.json`.
    [
        routeKey("google", "antigravity-gemini-3.8-flash-high"),
        Object.freeze({
            providerId: "google",
            modelId: "antigravity-gemini-3.8-flash-high",
            apiModelId: null,
            corroboration: null,
            bodyProfileId: "gemma4E4bItCompact",
            admission: "exact" as const,
            evidenceRef:
                "testing/model-tokenizers/cp-ctx-058/results/phase-b-hosted-parity-gemma4-20260919.json",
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
    [
        "claude-opus-5",
        Object.freeze({
            apiModelId: "claude-opus-5",
            admission: "exact" as const,
            bodyProfileId: "claudeUtokV5Opus",
            evidenceRef:
                "testing/model-tokenizers/cp-ctx-058/results/opus-profile2-conformance.json",
        }),
    ],
    [
        "claude-sonnet-5",
        Object.freeze({
            apiModelId: "claude-sonnet-5",
            admission: "exact" as const,
            bodyProfileId: "claudeUtokV5Sonnet",
            evidenceRef:
                "testing/model-tokenizers/cp-ctx-058/results/sonnet-profile3-conformance.json",
        }),
    ],
    [
        "claude-fable-5-1",
        Object.freeze({
            apiModelId: "claude-fable-5-1",
            admission: "exact" as const,
            bodyProfileId: "claudeUtokV5Opus",
            evidenceRef: "testing/model-tokenizers/cp-ctx-058/results/fable-5-1-shared-core.json",
        }),
    ],
])
