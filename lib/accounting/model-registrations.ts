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
export type IdentityNamespace = "claude" | "gpt" | "gemini"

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
    /**
     * CP-ctx-058 L8a — added so `google` can corroborate the API identity it reports.
     *
     * Anchored and hyphen/dot-delimited like the others, so it answers "does Google serve this
     * identity" and nothing wider. It deliberately does NOT match bare `gemma`: the Gemma weights
     * are what ICM counts WITH, never a hosted identity Google reports, and matching them here
     * would let a route reporting `gemma-4-e4b-it` be corroborated as though it were a served
     * model. The mapping from a hosted Gemini identity to the Gemma vocabulary is a class-proxy
     * POLICY (below), which is the surface that is allowed to make that leap and says so.
     */
    gemini: /^gemini[-.]/i,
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
    // CP-ctx-058 L8a. Added for the same reason and with the same narrow meaning as the two above:
    // the configured first-party provider ID. It is what lets the Gemini 3.1 registration be keyed
    // at the MODEL rather than at a route — CP §7 B3's requirement, so a future corroborated alias
    // for `gemini-3.1-pro-preview` reuses that evidence instead of needing its own route entry.
    //
    // WHAT IT DOES NOT DO: it does not make `google` vouch for the Gemma vocabulary ICM counts
    // with. The namespace pattern matches only hosted `gemini-…` identities, and the step-2
    // registration it reaches admits as `class-proxy`, never `exact`.
    [
        "google",
        Object.freeze({
            source: "configured-provider-id",
            scope: "reported-api-model-id",
            namespace: "gemini",
        } as const),
    ],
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
 * CP-ctx-058 L8a — the four Phase-B body profiles, as STRING LITERALS.
 *
 * Declared here rather than imported from the adapters on purpose: this module is a LEAF with no
 * imports, which is what lets the registry read registration data without importing state-bearing
 * `token-utils.ts` and closing a cycle. `O200K_BODY_PROFILE_ID` above is the same pattern for the
 * same reason. The coherence test is what binds these strings to the profiles the registry actually
 * registers, so a typo here fails a test rather than becoming a silent legacy fallback for a route
 * we believe is qualified.
 */
export const KIMI_K3_BODY_PROFILE_ID = "kimiK3Literal"
export const GLM_5_3_BODY_PROFILE_ID = "glm53Literal"
export const DEEPSEEK_V4_PRO_BODY_PROFILE_ID = "deepseekV4ProLiteral"
export const GEMMA_4_E4B_IT_BODY_PROFILE_ID = "gemma4E4bItLiteral"

/**
 * The Phase-B conformance record for a profile: the corpus committed INSIDE this package.
 *
 * Unlike `O200K_REFERENCE_EVIDENCE_REF`, which names a path in the evidence home that does not
 * ship, these resolve to files `npm test` actually re-derives the conformance from. That is the
 * stronger form of the same claim, and it is why L8a repointed the inventory's four profile
 * `evidenceRef` values here too.
 *
 * ⚠ THIS IS OFFLINE EVIDENCE, and what it can support is bounded: it qualifies the COUNTING RULE
 * against pinned official artifacts, never the hosted route's parity with that rule. L8b's runbook
 * evidence is what supersedes it at promotion.
 */
export function phaseBEvidenceRef(bodyProfileId: string): string {
    return `tests/fixtures/cp058-phase-b/${bodyProfileId}.json`
}

/**
 * The class-proxy POLICY shared by the three hosted open-weight routes — CP-ctx-058 L8a.
 *
 * Single-homed here for the reason `GPT_GENERATION_CLASS_POLICY_ID` is: more than one place names
 * it, and two copies of a policy identity are how the two come to disagree about which policy
 * admitted a count.
 *
 * WHAT THE POLICY CLAIMS: "this route is served by a model whose open-weight tokenizer ICM has
 * vendored and conformed offline." WHAT IT DOES NOT CLAIM: that the gateway actually serves that
 * tokenizer. That cell is open until L8b.
 */
export const HOSTED_OPEN_WEIGHT_CLASS_POLICY_ID = "hosted-open-weight-offline-conformance"

/**
 * The class-proxy POLICY for Gemini 3.1 Pro — CP-ctx-058 L8a, keyed at the MODEL not the route.
 *
 * Its own policy rather than a member of the open-weight policy above, because the inference is a
 * different KIND. The open-weight routes are believed to serve the very weights whose vocabulary
 * was vendored. Here the mapping is external and documentary: `google-genai`'s own local tokenizer
 * loader maps the exact API model `gemini-3.1-pro-preview` to `gemma4` and thence to
 * `google/gemma-4-E4B-it` (`googleapis/python-genai@9052efdd`,
 * `_local_tokenizer_loader.py`). That earns Gemma-4 as the local CANDIDATE for this model; it does
 * NOT establish that Google's hosted counter agrees with it (B1 §8.2). Folding the two policies
 * into one would make a reader think a single kind of evidence backs both.
 */
export const GEMINI_3_1_GEMMA_CLASS_POLICY_ID = "gemini-3-1-pro-genai-gemma-4-mapping"

/**
 * Configured routes/aliases.
 *
 * CP-ctx-058 A3 — the GPT roster's three route-keyed entries. Each SELF-QUALIFIES as a
 * `class-proxy`: the o200k rule is qualified by reference evidence, but **which** encoding these
 * specific routes serve is an open cell until L7's walkthrough confirms it, so they must select the
 * counter without claiming exact-model validation (CP A3: "a class match is not promoted to
 * exact-model validation"). They are keyed at the ROUTE rather than the model level because no
 * trustworthy API model identity is reported for them — exactly the case CP A1 reserves route
 * qualification for.
 *
 * WHY REGISTER THEM WHEN THE CLASS PATTERN ALREADY MATCHES. The pattern is a catch-all for
 * unregistered successors; these are NAMED roster routes carrying their own evidence reference, which
 * is what makes the per-model completion record checkable. Both paths select the same profile with
 * the same admission — they differ only in `basis` (`route-qualification` vs `class-proxy`), which is
 * the diagnostic distinction between "we registered this route" and "a generation rule caught it".
 *
 * ⚠ FOR L7, WHICH PROMOTES THESE: resolution is route-FIRST, so a self-qualifying route SHORT-CIRCUITS
 * step 2 and wins over any model-level registration for the same identity. Adding an `openai` entry to
 * `CLAUDE_MODEL_REGISTRATIONS` beside these would therefore change nothing. Promote by editing these
 * entries — or by deleting each trio, which is safe precisely because `corroboration` below is the
 * provider-level value rather than `null`: step 2 then reaches the new model registration instead of
 * falling through to the class proxy.
 *
 * ⚠ CORRECTED AT L8a (design Rev 2 §6). This block previously said Phase B adds
 * `google/antigravity-gemini-3.8-flash-high` among "the hosted routes that QUALIFY THEMSELVES".
 * That was wrong, and wrong in the direction that matters: Gemini 3.8 is a BARE route carrying no
 * self-qualification at all, because `RouteRegistration.admission` is typed `QualifiedAdmission`
 * and cannot express `unavailable`. A bare route IS the design's own way of saying "this route is
 * known and has no counter" (R-G2), and the type is deliberately not widened to say it twice.
 * Phase B adds three self-qualifying routes — `opencode/kimi-k3`, `opencode-go/glm-5.3`,
 * `opencode-go/deepseek-v4-pro` — plus that one bare route. Gemini 3.1 Pro is keyed at the MODEL
 * level instead and appears in the registration table below, not here.
 */
export const ROUTE_REGISTRATIONS: ReadonlyMap<string, RouteRegistration> = immutableMap<
    string,
    RouteRegistration
>([
    ...(["gpt-6-astra", "gpt-5.6-sol", "gpt-5.6-terra"] as const).map(
        (modelId) =>
            [
                routeKey("openai", modelId),
                Object.freeze({
                    providerId: "openai",
                    modelId,
                    // No trustworthy API identity is reported for these routes; that is the open cell.
                    apiModelId: null,
                    corroboration: Object.freeze({
                        source: "configured-provider-id",
                        scope: "reported-api-model-id",
                        namespace: "gpt",
                    } as const),
                    bodyProfileId: O200K_BODY_PROFILE_ID,
                    admission: "class-proxy" as const,
                    evidenceRef: O200K_REFERENCE_EVIDENCE_REF,
                    // CP-ctx-058 L4 — these routes are REGISTERED, but they are admitted on the
                    // generation-class policy's evidence, not on exact-model evidence. Naming the policy
                    // is what lets a reader tell this apart from an exact registration that would select
                    // the very same o200k executable.
                    classProxyId: GPT_GENERATION_CLASS_POLICY_ID,
                }),
            ] as const,
    ),
    // ---------------------------------------------------------------------------------------------
    // CP-ctx-058 L8a — the three hosted OPEN-WEIGHT routes.
    //
    // ALL THREE ADMIT AS `class-proxy` ON ONE SHARED POLICY WITH THREE DISTINCT EVIDENCE
    // REFERENCES, and every part of that sentence is load-bearing.
    //
    // `class-proxy` is the only truthful admission available. B1 established each COUNTER
    // IMPLEMENTATION offline against pinned official artifacts and a local official Python oracle —
    // which is what the committed fixtures re-derive on every test run. It did NOT establish that
    // the `opencode`/`opencode-go` proxies serve the open-weight tokenizer these vocabularies come
    // from. `exact` and `qualified-proxy` both require route evidence tying the claim to the exact
    // hosted route, which is L8b's runbook work. So the rule is qualified and the ROUTE is an open
    // cell, and that is precisely the gap `class-proxy` exists to express.
    //
    // ONE SHARED POLICY because all three are admitted on the same KIND of evidence — a vendored
    // open-weight vocabulary conformed offline — so a reader who learns what the policy means
    // learns it once. THREE DISTINCT `evidenceRef`s because they are different rules over
    // different vocabularies, conformed against different populations (210 / 229 / 1476 rows); a
    // shared reference would let one rule's conformance stand in for another's, which is the same
    // error the two Claude facades are kept apart to avoid.
    //
    // AND DELIBERATELY NO CATCH-ALL. There is no `DEFAULT_CLASS_PROXIES` pattern member for
    // `opencode-go/*`: a prefix policy would let ANY model that gateway names — present or future,
    // counted or not — inherit this qualification from its provider string alone, which is the
    // uncorroborated-proxy admission EP-B's ordering exists to refuse. A sibling
    // `opencode-go/<anything-else>` therefore keeps the declared fallback.
    ...(
        [
            ["opencode", "kimi-k3", KIMI_K3_BODY_PROFILE_ID],
            ["opencode-go", "glm-5.3", GLM_5_3_BODY_PROFILE_ID],
            ["opencode-go", "deepseek-v4-pro", DEEPSEEK_V4_PRO_BODY_PROFILE_ID],
        ] as const
    ).map(
        ([providerId, modelId, bodyProfileId]) =>
            [
                routeKey(providerId, modelId),
                Object.freeze({
                    providerId,
                    modelId,
                    // No trustworthy API identity is reported for these hosted proxies — exactly the
                    // case CP A1 reserves ROUTE qualification for.
                    apiModelId: null,
                    // No corroboration is granted: these gateways carry no registered attestation of
                    // the backing model, so an echoed `apiModelId` must never reach a model
                    // registration. Route self-qualification below resolves them at step 1 instead.
                    corroboration: null,
                    bodyProfileId,
                    admission: "class-proxy" as const,
                    evidenceRef: phaseBEvidenceRef(bodyProfileId),
                    classProxyId: HOSTED_OPEN_WEIGHT_CLASS_POLICY_ID,
                }),
            ] as const,
    ),
    // CP-ctx-058 L8a (R-G2) — Gemini 3.8 Flash: a BARE route, and that is the whole registration.
    //
    // It is registered so the route is KNOWN and so its resolution is pinned by a test, and it
    // carries no `bodyProfileId`/`admission`/`evidenceRef` trio, so `routeSelfQualification`
    // returns null and resolution falls through to the declared legacy fallback with
    // `admission: "unavailable"`. B1 §8 evaluated NO public tokenizer mapping for this model — it
    // is route-level runbook work — so there is nothing to qualify it with, and inventing a
    // `qualified-proxy` from the 3.1 mapping would be exactly the name-based inheritance the
    // ordering refuses.
    //
    // `corroboration: null` WITHDRAWS the provider-level `google` trust for this route
    // specifically. Without it, a live host reporting a non-null `gemini-…` API identity for this
    // route would reach step 2 and could pick up the Gemini 3.1 registration — a different model's
    // evidence, inherited through a namespace match. An explicit route always wins over the
    // provider default, and this is what that override is for.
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
    // CP-ctx-058 L8a — Gemini 3.1 Pro, keyed at the MODEL and not at a route.
    //
    // WHY THE MODEL LEVEL (CP §7 B3). The route level is for identities that report nothing
    // trustworthy; here the host DOES report a corroborated API identity, and keying the
    // qualification to `gemini-3.1-pro-preview` means a future alias route for the same backing
    // model reuses this evidence instead of needing its own entry — which is exactly the
    // distinction CP A1 draws between the two levels.
    //
    // WHY `class-proxy` WITH AN EXPLICIT POLICY. The local Gemma-4 rule is conformed (217/217), and
    // `google-genai`'s own loader maps this exact API model to those weights — but that earns a
    // CANDIDATE, not parity with Google's hosted counter (B1 §8.2). Naming the policy is what keeps
    // the basis text from rendering the Gemma-4 EXECUTABLE as the reason this was selected; without
    // it a model-level proxy reproduces the L4a defect through the model door.
    [
        "gemini-3.1-pro-preview",
        Object.freeze({
            apiModelId: "gemini-3.1-pro-preview",
            admission: "class-proxy" as const,
            bodyProfileId: GEMMA_4_E4B_IT_BODY_PROFILE_ID,
            evidenceRef: phaseBEvidenceRef(GEMMA_4_E4B_IT_BODY_PROFILE_ID),
            classProxyId: GEMINI_3_1_GEMMA_CLASS_POLICY_ID,
        }),
    ],
])

/**
 * ⚠ NAMING DEVIATION, RECORDED RATHER THAN ABSORBED — owned by L9.
 *
 * The table above is now `CLAUDE_MODEL_REGISTRATIONS` holding a `gemini-…` row, which is precisely
 * the names-are-schema drift this file single-homes other identifiers to avoid. Its real subject is
 * "corroborated API-model registrations", and the honest name is `MODEL_REGISTRATIONS`.
 *
 * It is NOT renamed here deliberately. The symbol has 29 references across 10 files, none of which
 * this landing's admission semantics depend on, and plan §4 assigns prose and reference surfaces to
 * L9 on the reasoning that they describe behaviour and can only be made true once the behaviour
 * settles. Mixing a ten-file mechanical rename into a landing whose gates are about admission
 * would obscure both. L9 renames it.
 */
