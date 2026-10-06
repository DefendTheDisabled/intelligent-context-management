/**
 * CP-ctx-047 §7 item 1 — THE ADAPTER: the thing that RUNS the census.
 *
 * Chunks 1-9 built the census (§2), the `body-protected` overlay (§5.2), the banded composition
 * (§3.1) and the renderer (§3.1). None of them had a production caller: "the census exists" and
 * "the census runs" are separate milestones, and §10.1's step 3 names only the first. This module
 * is the second, and it is deliberately the ONLY place where transform state becomes an
 * observation.
 *
 * WHY IT IS PURE. Every input arrives as a parameter; nothing here reads a global, the host, or
 * the transform. That is not stylistic — it is what lets the whole chain be driven in a test
 * without a live session, and it keeps the pipeline-point knowledge (which array, gathered when)
 * in `hooks.ts` where the ordering constraints actually live. §2.1 fixes that point as the
 * post-management, post-overflow, pre-ICM-injection presented transcript; a caller that supplies
 * a different array produces a different — and wrong — observation, so the parameter names say
 * which array each one is.
 *
 * TWO ARRAYS, NOT ONE, AND THEY ARE NOT INTERCHANGEABLE:
 *
 *  - `presented` is what the census walks. It is the surviving conversation at §2.1's point, and
 *    it is what the map reports: current mass, never historical mass.
 *  - `raw` is used ONLY for the `fixed` tier, because §2.6 defines that tier's endpoints against
 *    the STORED array ("the earliest stored assistant message carrying a provider reading" and
 *    "the earliest real user message of the same stored array"). Deriving them from the presented
 *    array would let management move a tier that by construction does not move with management.
 *
 * The `fixed` derivation is `/icm context`'s, SHARED not duplicated (D-8): the same
 * `findFirstProviderReading` / `inputSideTotal` seam and the same `deriveFixedTier`.
 * `context.ts:387` is the other caller.
 *
 * "SO THE TWO CONSUMERS CANNOT DRIFT" USED TO FOLLOW THAT SENTENCE, AND IT DID NOT HOLD. Sharing
 * the SUBTRACTION never constrained the ENDPOINTS fed into it, and the user-side endpoint had
 * drifted: this module re-derived "the first real user message" from a local predicate that
 * rejected any message carrying a synthetic part. Both endpoints now rest on named shared classes
 * - `findFirstProviderReading` for the reading, `isUserAuthoredMessage` for the user message - so
 * the claim is narrower and true. One divergence remains and is documented at that helper.
 */
import type {
    SessionState,
    WithParts,
    ActiveRepresentationTable,
    CompressSummary,
} from "../state/types"
import type {
    ActiveAsyncRegion,
    AsyncCallbackClassificationMap,
    AsyncRegionTarget,
} from "./async-task-return"
import { asyncRegionKey } from "./async-task-return"
import { findFirstProviderReading, inputSideTotal } from "../token-utils"
import {
    censusComposition,
    decideObservationCounter,
    deriveFixedTier,
    firstReadingSharesBasis,
    FIXED_TIER_CAUSES,
    type CallbackVerdict,
    type CensusInput,
} from "./context-observation"
import { countInformational } from "./informational-basis"
import { bodyProtectedColumnApplies, bodyProtectedUnits, type AdmissionInputs } from "./body-protected"
import { buildTopologyObservation } from "./topology-observation"
import { renderTopology, renderTopologyUnavailable } from "./topology-surface"
import { buildObservationSpine, type ObservationSpine } from "./observation-spine"
import { isUserAuthoredMessage, regionGrantKey } from "./utils"
import { selectReplayedRequestModel } from "./replayed-reasoning"
import { firstReadingNoticeTexts, noticesColumnRenders } from "./context-observation"

export interface TopologyAdapterInput {
    readonly state: SessionState
    /** §2.1's pipeline point: post-management, post-overflow, pre-ICM-injection. */
    readonly presented: readonly WithParts[]
    /** Pre-management stored array: fixed endpoints and B1's legacy request-identity fallback. */
    readonly raw: readonly WithParts[]
    readonly activeTable: ActiveRepresentationTable
    /**
     * Supplying these MARKS THE CLASS WALKED (§2.6). An empty map is a complete known zero;
     * omitting it makes the map unavailable. The adapter never substitutes an empty collection
     * for one it could not obtain — that is the whole known-zero-vs-unavailable distinction.
     */
    readonly activeBlocks?: ReadonlyMap<number, CompressSummary>
    readonly callbacks?: readonly CallbackVerdict[]
    readonly regionActive?: ReadonlyMap<string, ActiveAsyncRegion>
    /** From `resolveManagementCapabilities` — config AND per-agent host deny. */
    readonly enabled: { readonly prune: boolean; readonly distill: boolean }
    /** `tools.settings.protectedTools` — the BODY list, never the compress list (§5.1/§5.2). */
    readonly protectedTools: readonly string[]
    /**
     * CP-ctx-067 Part A — `protectedDistilledOutputs` and `protectedCompressedBlocks`, carried to
     * BOTH the column's admission and the spine, from one binding so the two surfaces cannot read
     * different configurations. Required: an omitted value would silently mean "unprotected".
     */
    readonly protectedDistilledOutputs: boolean
    readonly protectedCompressedBlocks: boolean
    /**
     * TEST-ONLY injection of the counter for §2.6's first-user-message subtraction.
     *
     * CP-ctx-058 A4 — OPTIONAL, and PRODUCTION MUST NOT PASS IT. The fixed tier is subtracted from
     * a provider reading and rendered in the SAME block as the census columns, so it must be
     * counted on the same basis; deriving it from `decideObservationCounter` below is what
     * guarantees that. The shipped form was REQUIRED and `hooks.ts` satisfied it with Claude-2
     * arithmetic, so on any non-Claude session the block reported its columns under the session's
     * profile and its `fixed` line under Claude-2 — one block, two bases, differenced against a
     * third number.
     *
     * KEPT UNDER ITS OWN NAME, and the reason is a measured one rather than inertia. Renaming it
     * to `countTextOverride` was tried and reverted: only 2 of its 5 call sites are fresh literals
     * assigned to a typed target, so TypeScript's excess-property check reported those two and was
     * structurally blind to the other three — one behind `} as any)`
     * (`cp047-fixed-tier-user-endpoint.test.ts`), two behind an un-annotated helper return
     * (`cp047-topology-adapter.test.ts`). A rename would have left those three passing a dead
     * property into the void while their EXACT tier figures were computed from it. The rename's
     * only guard applies to directly-typed literals, which is precisely the set the compiler
     * already polices — so it bought naming clarity and no new enforcement, at the cost of three
     * silent breakages.
     *
     * Four CP-047 suites assert exact tier figures against a deterministic `ceil(length / 4)`
     * counter, which is stronger coverage than "not zero"; this seam is what lets them.
     */
    readonly countText?: (text: string) => number
    /**
     * `toolStepsByPartKey(chronology)` — forwarded to the spine, used by nothing here.
     *
     * §5.3's `(step)` parenthetical needs the step a tool part was issued at, and the §5.1 ruling
     * requires it as a POSITIVE fact rather than inferred from an absent tool name. Only a caller
     * holding the array can supply it — and it must come from the same walk `syncToolCache` ages
     * the cache by (`hooks.ts:2031`), or the row would report a hold different from the one that
     * actually gated admission. Keyed by message and part ID rather than by part object, because
     * `applyManagement` replaces every tool part before the spine reads them (CP-ctx-066 P6(a)).
     * Absent simply leaves occurrences without a step, which suppresses the parenthetical rather
     * than asserting a false one.
     */
    readonly toolStepByPart?: ReadonlyMap<string, number>
    /**
     * U-5's checkpoint variant: composition WITHOUT authority. Omits `body-protected` entirely —
     * which is not the same as rendering it zero (§3.2, §5.2).
     */
    readonly omitBodyProtected?: boolean
    /**
     * CP-ctx-065 §4.7/§7.4 — the serving model's notice delivery for this request. ABSENT MEANS
     * REQUEST-ONLY (`"allow"`), today's behaviour; the stream that wires stored delivery passes
     * `"refuse"`. Together with the stored history it decides whether the `notices` column renders
     * (`noticesColumnRenders`).
     */
    readonly noticeDelivery?: "allow" | "refuse"
}

/**
 * §2.6's endpoint is "the earliest REAL USER message" — one a human WROTE in, not merely one the
 * model PAYS for. `messages/utils` already names both classes and states the rule this function
 * used to break: "Using either as a proxy for the other is the conflation §3.1 forecloses."
 * `isUserAuthoredMessage` is the authored one, so the endpoint is now asked as a shared question
 * rather than re-derived here.
 *
 * WHAT THE LOCAL PREDICATE GOT WRONG. It rejected a message when ANY part was synthetic, on the
 * premise that a Task callback "is delivered AS a user message; its parts carry the synthetic
 * marker". True of a callback, but the quantifier is inverted: a genuine instruction that shares
 * its message with a host-added expansion carries BOTH kinds, so the opening prompt was refused
 * and the subtraction shifted onto a later message. CP-040 had already retired exactly this proxy
 * one module over - `compress.ts:443` records the replacement of "an all-synthetic proxy" by
 * `isVisibleHostUserMessage`, and names the class that genuinely is host machinery as one holding
 * "no part that is neither ignored nor synthetic". ALL-synthetic, never ANY-synthetic.
 *
 * The shared class also repairs two divergences the local one never intended: `isIcmGeneratedMessage`
 * excludes ICM's OWN injected carriers by ownership, where `info.hidden === true` did not; and an
 * empty-parts user message is no longer admitted as an endpoint counting zero, which
 * `deriveFixedTier` cannot distinguish from a genuinely empty opening prompt.
 *
 * THE PRIOR CLAIM HERE WAS FALSE, and is corrected rather than quietly dropped: this docblock said
 * `/icm context` "draws the same distinction at `context.ts:331-336`". It does not. The CLI's
 * admission test is `!isHiddenUser && !isTaskOutputMessage` at `context.ts:363`, with
 * `isTaskOutputMessage` derived from the CLASSIFIER (`:295`, `callbackPartId !== null`) rather than
 * from the synthetic marker; `:331-336` is inside the text-part branch and is not the admission
 * decision at all.
 *
 * RESIDUAL DIVERGENCE, REPORTED NOT RESOLVED. On an all-synthetic host message that is NOT a
 * classified Task callback - a compaction continuation, command summary or shell wrapper - the CLI
 * still admits it as the first user message and this now does not. The authored reading is the one
 * §2.6's words support, but changing the CLI would move its accounting, so that is left as a
 * finding rather than taken here.
 */
const firstAuthoredUserText = (raw: readonly WithParts[]): string | null => {
    for (const msg of raw) {
        if (!isUserAuthoredMessage(msg)) continue
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        // THE SAME FILTER, ONE LEVEL DOWN. Admitting a mixed message and then counting all of its
        // text would move the defect rather than fix it: the host's expansion bytes would inflate
        // the endpoint and shift the whole tier. The message qualifies on its authored parts, so
        // it must be MEASURED on them too.
        return parts
            .filter(
                (p: any) =>
                    p?.type === "text" &&
                    typeof p.text === "string" &&
                    !p.ignored &&
                    !p.synthetic,
            )
            .map((p: any) => p.text)
            .join("\n")
    }
    return null
}

/**
 * §2.4 for regions: a region is managed iff its interior is the product of a recorded ICM
 * transformation. The record is the region-revision journal (`state.manage.regionRevisions`,
 * read the same way at `inject.ts:676`), so a key holding at least one revision is managed.
 *
 * Withholding is decided SEPARATELY and wins: §2.6 makes a withheld body transport rather than
 * refinement, so it is never managed. The census enforces that rather than trusting this caller,
 * but passing both sets keeps the two facts distinct at the seam instead of pre-merging them.
 */
const managedRegionKeysOf = (state: SessionState): ReadonlySet<string> => {
    const journal = (state as any)?.manage?.regionRevisions
    if (!journal || typeof journal !== "object") return new Set<string>()
    const keys = new Set<string>()
    for (const key of Object.keys(journal)) {
        const revisions = journal[key]
        if (Array.isArray(revisions) && revisions.length > 0) keys.add(key)
    }
    return keys
}

/** Withheld tool outputs still present in the walked array — §2.6's `withheld outputs: <count>`. */
const withheldOutputsIn = (
    presented: readonly WithParts[],
    withheldCallIds: ReadonlySet<string>,
): number => {
    if (withheldCallIds.size === 0) return 0
    let count = 0
    for (const msg of presented) {
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        for (const part of parts as any[]) {
            if (part?.type === "tool" && part.callID && withheldCallIds.has(part.callID)) count++
        }
    }
    return count
}

/**
 * Run the census and render §3.1's block.
 *
 * ALWAYS returns a block. §2.6 is explicit that an incomplete or unvalued observation renders the
 * compact `unavailable (<cause>)` template rather than a silent absence or a sum of the visited
 * prefix — silence would read as "a complete walk found none". Whether to render AT ALL is the
 * caller's decision (§3.2 gates it to a management step), not this function's.
 */
export interface TopologyView {
    /** What §3.3's carrier assembles — unchanged, always present, `unavailable (...)` when unvalued. */
    readonly block: string
    /** §4.4's observer cache, captured from the same census this block rendered. */
    readonly spine: ObservationSpine
    /**
     * CP-ctx-058 L10d — WHY the `fixed` tier was withheld, for the operator surface only.
     *
     * The block stopped rendering this (see `renderFixed`): the tier is the system prompt and
     * tool definitions, so no cause changes what an agent can do. It is lifted out here instead
     * of being discarded, because the operator diagnosing a withheld tier is exactly the reader
     * who CAN act on it. Absent when the tier carries a figure.
     *
     * CP-ctx-058 L10e — THIS PREVIOUSLY CLAIMED IT WAS ALSO "absent on the compact template,
     * which has no tier to withhold". IT IS NOT, and the claim was never enforced: `fixed` is
     * derived above independently of `observation.kind`, and the spread below tests only
     * `fixed.kind === "unavailable"`. When the observation is unavailable, the ownership gate
     * answers `unknown`, so the cause is set and this key IS present on a block that renders no
     * `fixed` row at all — and `hooks.ts` then logs `Topology fixed tier withheld` for it.
     *
     * CORRECTED IN THE DOCBLOCK RATHER THAN IN THE CODE, deliberately. Gating the spread would
     * SUPPRESS a real finding — the tier genuinely was not derivable — in exactly the case where
     * the operator has least to go on, and it would change runtime behaviour one fast-forward
     * from production for a claim that costs nothing to state truthfully. The log line is
     * accurate in both cases; what was wrong was a comment asserting an invariant the code does
     * not hold, which is the class that turns into a false premise for the next reader.
     *
     * Carried on the view rather than logged in the adapter deliberately: this module takes no
     * logger, and threading one through it to emit a single diagnostic would widen a pure
     * rendering seam for the sake of one line the caller can already write.
     */
    readonly fixedCause?: string
}

export function buildTopologyView(input: TopologyAdapterInput): TopologyView {
    const { state, presented, raw, activeTable, activeBlocks, callbacks, regionActive } = input

    // CP-ctx-058 A4 — ONE decision, resolved BEFORE the fixed tier rather than after it.
    //
    // The hoist is the fix, not a tidy-up: the tier and the census columns are rendered in one
    // block and differenced against one provider reading, so they must be counted on one basis.
    // Resolving the decision after the tier was derived is precisely what allowed the caller to
    // supply a different counter for the tier without anything noticing.
    const decision = decideObservationCounter(state)
    // The endpoint counter PRESERVES WITHHOLDING. `input.countText` stays the test seam it always
    // was (and keeps its `number` contract); the production default returns `number | undefined`.
    const countEndpoint = (text: string): number | undefined =>
        input.countText ? input.countText(text) : countInformational(decision, text)

    // --- the fixed tier, from the STORED array's two endpoints (§2.6, D-8) -------------------
    //
    // ⚠ THE `?? 0` THAT USED TO BE HERE WAS A FABRICATION, and the argument defending it was
    // wrong in a way worth recording rather than deleting. It claimed a count failure "would
    // likewise be discarded with the census, which fails the same way one line later". It does
    // not: the census counts each unit's text SEPARATELY, while this endpoint counts the opening
    // message's parts JOINED. A counter that throws on the joined string can succeed on every
    // part of it — which the audit demonstrated, injecting failure for exactly one joined
    // endpoint and watching the census succeed, the request complete, and topology publish a
    // fabricated fixed tier beside healthy columns. CENSUS SUCCESS DOES NOT ESTABLISH ENDPOINT
    // SUCCESS, so the endpoint's own failure is now preserved and reported.
    const firstReading = findFirstProviderReading(raw)
    const firstUserText = firstAuthoredUserText(raw)

    // OWNERSHIP IS CHECKED BEFORE THE COUNT, for two reasons: a mismatch disqualifies the
    // subtraction in principle (so counting would be work whose result must be discarded), and
    // when both faults are present the mismatch is the deeper diagnosis — a successful count
    // would not rescue it.
    // CP-ctx-058 L4 fixes 2 (R2) — the ownership VALUE is consumed, never coerced.
    //
    // This read `!firstReadingSharesBasis(...)` while that function returned a boolean. When it
    // became a three-valued union the expression silently became `!<non-empty string>` — always
    // `false` — so the gate hung permanently OPEN and withheld nothing. TypeScript cannot object,
    // because negating a string is legal; only reading the call sites found it.
    const ownership =
        firstReading === null
            ? "shares"
            : firstReadingSharesBasis(state, firstReading.info as any, decision)
    const endpointOwnershipCause =
        ownership === "mismatch"
            ? FIXED_TIER_CAUSES.endpointBasisMismatch
            : ownership === "unknown"
              ? FIXED_TIER_CAUSES.endpointIdentityUnknown
              : null
    const firstUserTokens =
        endpointOwnershipCause !== null || firstUserText === null ? null : countEndpoint(firstUserText)
    // CP-ctx-065 §7.4 — the notices the first-reading request carried, counted PER PART as the
    // census counts `notice-text` units, so the subtraction removes exactly what the `notices`
    // column adds. One uncountable part makes the whole subtraction unusable: a partial sum would
    // be a plausible wrong `fixed`, which is what the unusable-endpoint cause exists to prevent.
    const noticeTexts =
        endpointOwnershipCause !== null
            ? null
            : firstReadingNoticeTexts(raw, firstReading?.info.id ?? null)
    let firstReadingNoticeTokens: number | undefined = 0
    for (const text of noticeTexts ?? []) {
        const counted = countEndpoint(text)
        if (counted === undefined) {
            firstReadingNoticeTokens = undefined
            break
        }
        firstReadingNoticeTokens += counted
    }
    const endpointUnusable =
        endpointOwnershipCause ??
        ((firstUserText !== null && firstUserTokens === undefined) ||
        firstReadingNoticeTokens === undefined
            ? FIXED_TIER_CAUSES.endpointUncountable
            : null)

    const fixed = deriveFixedTier({
        firstReadingInputSide: firstReading ? inputSideTotal((firstReading.info as any).tokens) : null,
        // A count of `""` is 0 — a real count of an empty opening prompt. Only ABSENCE is a
        // missing endpoint, so ask whether the message was found, not whether it counted to zero.
        firstUserTokens: firstUserTokens ?? null,
        endpointUnusable,
        firstReadingNoticeTokens: firstReadingNoticeTokens ?? 0,
    })

    // --- the census over the PRESENTED array --------------------------------------------------
    const censusInput: CensusInput = {
        messages: presented,
        requestModel: selectReplayedRequestModel(raw, state.requestContext?.servingModel),
        activeTable,
        activeBlocks,
        callbacks,
        managedRegionKeys: managedRegionKeysOf(state),
        withheldRegionKeys: state.overflowWithheldRegionKeys ?? new Set<string>(),
    }
    const census = censusComposition(censusInput)

    // --- region grants, converted HERE because this is the only place holding both encodings ----
    // `promotedCallIds` keys a granted region by `regionGrantKey`; a `callback-region` unit's owner
    // carries the `asyncRegionKey`, and the two never compare equal. The verdicts derive both from
    // the same three fields, so the conversion is answered once here rather than left to the
    // overlay, which would have to reconstruct a scope its caller already holds. An empty set is a
    // known zero (no region is granted), never "unwalked" - region evidence availability travels on
    // `regionActive`.
    // Absent `callbacks` yields an empty scope, and that is not a lost distinction: the census
    // marks an unsupplied callback class incomplete, so no `callback-region` unit exists for the
    // overlay to judge in the first place. There is nothing to be undecided ABOUT here.
    const promotedKeys = state.promotedCallIds ?? new Set<string>()
    const regionGrants = new Set<string>()
    // CP-ctx-047 §5.3 — the SAME conversion, retained rather than discarded. The overlay needs
    // only the answer ("is this region granted NOW?"), which is why the set above is enough for it.
    // `enumerate` asks the question at PAGE time, steps later and out of band, against a grant
    // store that may have changed since — so it needs the KEY, not a frozen answer. Caching the
    // answer instead would be the one thing §4.4 forbids: authority frozen into the observer cache.
    const regionGrantKeys = new Map<string, string>()
    // CP-ctx-047 §4.1/§4.2 — the region's ADDRESS, derived in the same loop and for the same
    // reason as the grant key beside it. A region ref is its message ref plus this tag, and
    // `asyncRegionKey` — which already contains it — is explicitly write-only ("nothing reads the
    // key back"), so the tag has to travel rather than be recovered. This loop is the only point
    // holding it beside the census key. See `SpineOccurrence.regionTag`.
    const regionTags = new Map<string, string>()
    for (const verdict of callbacks ?? []) {
        const grantKey = regionGrantKey(verdict.messageId, verdict.partId, verdict.regionTag)
        regionGrantKeys.set(verdict.regionKey, grantKey)
        regionTags.set(verdict.regionKey, verdict.regionTag)
        if (promotedKeys.has(grantKey)) regionGrants.add(verdict.regionKey)
    }

    // --- the authority overlay, or its deliberate absence --------------------------------------
    const admission: AdmissionInputs = {
        enabled: input.enabled,
        active: activeTable,
        regionActive,
        protectedTools: input.protectedTools,
        protectedDistilledOutputs: input.protectedDistilledOutputs,
        protectedCompressedBlocks: input.protectedCompressedBlocks,
        allPromoted: state.allPromoted === true,
        grants: promotedKeys,
        regionGrants,
        toolNameFor: (callId: string) => state.toolParameters?.get(callId)?.tool,
    }
    // Three distinct outcomes, and collapsing any two of them is a reported falsehood: the U-5
    // variant omits the column, a compress-only configuration omits it because the question is
    // inapplicable, and an APPLICABLE column with nothing protected renders a zero.
    const bodyProtected =
        input.omitBodyProtected || !bodyProtectedColumnApplies(admission)
            ? undefined
            : bodyProtectedUnits(census.units, admission)

    const withheldOutputs = withheldOutputsIn(
        presented,
        state.overflowWithheldCallIds ?? new Set<string>(),
    )

    const observation = buildTopologyObservation({
        messageIds: presented.map((m) => m.info.id),
        census,
        decision,
        fixed,
        bodyProtected,
        withheldOutputs: withheldOutputs > 0 ? withheldOutputs : undefined,
        // CP-ctx-065 §7.4 — decided on the PRE-management stored array, so a notice the agent has
        // compressed still keeps the column (the session's history holds it).
        noticesColumn: noticesColumnRenders(raw, input.noticeDelivery),
    })

    // §4.4's observer cache falls out of THIS walk, never a second one. A separate census for
    // `enumerate` would be a second source of truth for one observation, and the two would
    // diverge exactly when something interesting had happened — which is when a diagnostic is
    // read. The spine carries its own `unavailable` for the same two gates the block honours, so
    // the browsing surface can never publish figures the map itself refuses to show.
    const spine = buildObservationSpine({
        transformGeneration: state.transformGeneration,
        presented,
        census,
        decision,
        // THE SAME TWO BINDINGS `admission` ABOVE CARRIES, passed from one function body. §5.2's
        // column and §5.3's row ask one relation — journal-body re-refinement — over these exact
        // tables, through the one predicate `body-protected.ts` exports. The row previously asked
        // only source 1's tool-NAME half and reported ICM's own managed content as unprotected,
        // which §5.3 line 679 defines as a statement that it is eligible. Anything that makes these
        // diverge from `admission.active`/`admission.regionActive` reopens exactly that.
        //
        // WHAT THIS DOES AND DOES NOT GUARANTEE. Sharing the bindings rules out a POPULATED-table
        // mismatch: neither surface can read a different form for the same occurrence. It does not
        // make them "unable to disagree" — an earlier version of this comment said that, and it is
        // too strong. When `regionActive` is absent the two take opposite epistemic dispositions by
        // construction: the column reports `unknown`/`partial`, the row reports no exception, which
        // reads as eligible. That gap is an accepted default under the user's 2026-09-15 ruling, not
        // a property this line secures; see `buildObservationSpine`'s `regionActive` input.
        activeTable,
        regionActive,
        toolStepByPart: input.toolStepByPart,
        // Supplied only when the callback class was actually walked. Absent `callbacks` means no
        // `callback-region` unit exists for the spine to key anyway, so this is empty-vs-absent
        // with no lost distinction — the same reasoning the `regionGrants` scope above records.
        regionGrantKeys: callbacks === undefined ? undefined : regionGrantKeys,
        regionTags: callbacks === undefined ? undefined : regionTags,
        // CP-ctx-067 Part A — the SAME object the column judged, so the frozen re-refinement
        // answer and the column cannot read different configurations.
        protection: admission,
    })

    return {
        block:
            observation.kind === "available"
                ? renderTopology(observation.input)
                : renderTopologyUnavailable(observation.cause),
        spine,
        // CP-ctx-058 L10d — the cause the row no longer prints, handed to the caller that has a
        // logger. Spread so the key is ABSENT rather than `undefined` when the tier is available:
        // a present-but-undefined field would make "no cause" and "cause not derived" the same
        // shape to any consumer that tests for the key.
        ...(fixed.kind === "unavailable" ? { fixedCause: fixed.cause } : {}),
    }
}

/**
 * The rendered block alone — every caller that wants only what it always got.
 *
 * Kept as a wrapper rather than widening the existing contract at each call site and fixture,
 * which would be churn for no behavioural gain. `buildTopologyView` is the seam the transform
 * uses, because the transform is the only caller with anywhere to PUT a spine.
 */
export function buildTopologyBlock(input: TopologyAdapterInput): string {
    return buildTopologyView(input).block
}

/**
 * Map the transform's pre-management classifications onto the census's verdict shape.
 *
 * The raw `bodyStart`/`bodyEnd` those classifications carry are STALE after management (§2.2), so
 * they are deliberately NOT forwarded: the census re-derives spans from the presented text via
 * `matchCallbackEnvelope`. Only identity and state cross this boundary.
 *
 * THE PARAMETER IS THE PRODUCER'S OWN TYPE, AND THAT IS THE REPAIR (audit B1). This function
 * previously took `ReadonlyMap<string, any>` and destructured `messageId`/`partId`/`regionKey`
 * straight off the outcome. The real producer nests them — identity lives on `witness`, region and
 * state on `value` — so all three read `undefined`, the arity guard skipped EVERY genuine
 * classification, and the adapter supplied `callbacks: []`. That is not a near-miss: an empty array
 * MEANS "walked, none found" (§2.6), so real callback mass was silently reported as prose with its
 * managed attribution gone. The `any` is what let a structural echo of the shape stand in for the
 * contract; naming `AsyncCallbackClassificationMap` makes the flattened form unwritable rather than
 * merely wrong, which is the only repair that survives the producer changing again.
 *
 * `regionKey` IS THE `asyncRegionKey` DOMAIN, NOT THE GRANT DOMAIN. The census matches this value
 * against `managedRegionKeys` (built from `manage.regionRevisions`) and `withheldRegionKeys`
 * (`overflowWithheldRegionKeys`), and both are minted by `asyncRegionKey` — `types.ts:257` names it
 * "the equality/supersession domain". `regionGrantKey`'s `region:<len>:...` form is a DIFFERENT
 * identity serving the promotion grant set, and emitting it here would leave every lookup missing
 * while looking entirely plausible.
 *
 * No runtime guard builds the target: `value.regionTag` is already an `AsyncCallbackRegionTag`, so
 * `asyncRegionTargetFor`'s validation could not fail here. Constructing the target directly keeps
 * the type doing the work instead of adding a branch that cannot be taken.
 */
export function callbackVerdictsFrom(
    classifications: AsyncCallbackClassificationMap,
): readonly CallbackVerdict[] {
    const verdicts: CallbackVerdict[] = []
    for (const outcome of classifications.values()) {
        if (outcome.kind !== "classified") continue
        const target: AsyncRegionTarget = {
            kind: "async-task-return-region",
            parentMessageId: outcome.witness.parentMessageId,
            partId: outcome.witness.partId,
            region: outcome.value.regionTag,
        }
        verdicts.push({
            messageId: outcome.witness.parentMessageId,
            partId: outcome.witness.partId,
            regionKey: asyncRegionKey(target),
            // The SAME three fields that built `target` above, carried forward rather than
            // discarded. Both region identities are derivable here and NOWHERE ELSE downstream:
            // this function is the only point holding the tag beside the census key, so dropping
            // it left the body-protected overlay unable to convert and asking the promotion grant
            // set a question in the wrong domain. See `CallbackVerdict.regionTag`.
            regionTag: outcome.value.regionTag,
            childSessionId: outcome.value.childSessionId,
            state: outcome.value.state,
        })
    }
    return verdicts
}
