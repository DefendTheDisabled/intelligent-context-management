/**
 * ICM context observation (CP-ctx-047 §2).
 *
 * This module is the home for the observation adapter: the read-only census of the presented
 * transcript that §2 specifies. It is being filled in stages, and it says what is present rather
 * than implying a completeness it does not have.
 *
 * TODAY IT HOLDS TWO THINGS:
 *   1. the `fixed` tier of §2.6 (landed with the chunk-1 seam, D-8);
 *   2. the UNIT CENSUS of §2.2-§2.4 for the snapshot-INDEPENDENT channels - `prose`,
 *      `tool-input`, `tool-input-framing`, `tool-result` and `tool-error`.
 *
 * NOT HERE YET: `block-carrier` and the two `callback-*` channels, which need the render
 * snapshot's `activeBlocks` and the pre-management classifications, and §2.7's counter selection.
 * Their absence is REPORTED, not silently omitted - see `censusComposition`'s `incomplete` set and
 * the note on §2.6 below.
 *
 * WHY AN INCOMPLETE CENSUS MUST NOT PRODUCE A NUMBER. §2.6: "An incomplete walk whose missing
 * membership cannot be bounded makes the map unavailable, not a sum of the visited prefix." A
 * census that quietly totalled the classes it happens to support would be the exact failure §2.2's
 * positive-extraction rule exists to prevent - a plausible number standing in for an unbounded
 * gap. So `incomplete` is a first-class output, and a caller that renders a grid must treat a
 * non-empty `incomplete` as `unavailable (<cause>)`.
 *
 * THE `fixed` TIER, AND WHY IT IS SHARED RATHER THAN COPIED (D-8).
 *
 * `fixed` is the mass OUTSIDE the observed message array: the system prompt and the provider/tool
 * definitions. It cannot be walked, because it never appears in the array. It is instead derived
 * from the one request that measured it - the session's first - as:
 *
 *     fixed = (first provider reading's full input side)
 *             - (local count of the first user message's authored text)
 *             - (local count of every stored notice created before the first-reading response)
 *
 * CORRECTED PREMISE (CP-ctx-065 §7.4; drift item "Fixed-tier derivation: the first-input
 * composition premise omits later plugin injections"). This block used to say the first request's
 * input side is "the fixed tier plus the first real user message and nothing else", so that the
 * subtraction's only error was the counter's basis difference on that one message. That was never
 * established for the request the provider measured: plugins transform the request in sequence,
 * and a plugin running AFTER ICM (SAMS, under the operative order) can add request-only content
 * ICM never observes — its session-start state, prepended after ICM's transform. That content sits
 * inside the provider's first reading and, being outside ICM's array, inside this residual.
 *
 * What the subtraction now removes, and why it is counted once. A stored notice (H1 marker) that
 * the first-reading request carried — SAMS's session-start state stored as an admission notice,
 * a single-step agent's last-step prompt stored before its first response — is IN ICM's array and
 * is counted in the map's `notices` column, so it is subtracted here as well; otherwise it would be
 * counted twice, in `fixed` and in `notices`. "Carried" is decided by stored order: every notice
 * created before the response that produced the first reading is present, unchanged, in that
 * response's request, unless a management application ran before it (§7.4's disclosed residual).
 *
 * What it still does NOT remove: request-only content from a plugin that runs after ICM and does
 * not store it (a SAMS that still injects its start state request-only), and host synthetic parts
 * on the first user message (attached-file expansions, a stored plan/build reminder), which the
 * endpoint deliberately excludes because it counts authored parts only. Both stay inside `fixed`,
 * and the counter's basis difference on everything subtracted remains a further, bounded error.
 *
 * `/icm context` has derived a System figure this way since long before this CP, and D-8 requires
 * the topology surface to derive `fixed` from THAT derivation rather than a second copy of it -
 * "shared, not duplicated". Sharing is what this module provides; it does not own the corpus.
 * Each consumer still decides WHICH messages are its first reading and its first real user message
 * (§2.7: "Shared extraction is not shared corpus"), then hands the two quantities here. What is
 * shared is the part that was WRONG in the shipped form, and the part that must not drift:
 * `findFirstProviderReading` / `inputSideTotal` in `token-utils` supply the selector and the
 * arithmetic; this function supplies the subtraction and the unavailable semantics.
 *
 * `fixed` IS NOT A UNIT AND NEVER ENTERS THE CENSUS. It is a separately based tier outside the
 * observed array, so it is excluded from every band cell, both overlays and every totality
 * obligation (§10.2). The census below walks the presented array only; nothing in it can reach the
 * tier, which is the structural reason the two cannot double-count.
 *
 * NEVER A CLAMPED ZERO. The shipped `/icm context` form ends in `Math.max(0, ...)`, so a
 * derivation that cannot be made reports `0` - a number, indistinguishable from a genuinely empty
 * tier, presented as knowledge. §2.6 replaces that with an explicit `unavailable (<cause>)`: the
 * degenerate cases are real (native compaction can remove either endpoint from the stored array),
 * and a map of the window is better honest about a gap than confidently wrong about its size.
 */

import type { ActiveOutput, ActiveRepresentationTable, WithParts } from "../state/types"
import type { SessionState } from "../state/types"
import type { OrdinaryBodyCounter } from "../accounting/ordinary-body-counter"
import { LEGACY_ONLY_REGISTRY } from "../accounting/legacy-body-counter"
import { bodyCounterId, countBody, memoBodyCount, resolveEpochBodyCounter } from "../state/ordinary-accounting"
import { matchCallbackEnvelope } from "./async-task-return"
import { generateStableId, isIcmGeneratedMessage } from "./utils"
import { historyHoldsNotice, isNoticeMessage } from "./notice"
import { replaysEncrypted, replayedReasoning, reasoningAmountTokens, selectReplayedRequestModel, type ReplayedReasoning, type ReplayedRequestModel } from "./replayed-reasoning"
import type { CompressSummary } from "../state/types"
import { requestMatchesOrdinaryReading } from "../state/ordinary-counter-epoch"

/** §2.6's value grammar for this tier. A quantity, or a named absence - never a substituted zero. */
export type FixedTierValue =
    | { readonly kind: "available"; readonly tokens: number }
    | { readonly kind: "unavailable"; readonly cause: string }

/**
 * §2.6 bounds a rendered `<cause>` to a controlled, single-line diagnostic label of at most 80
 * Unicode code points - a label, never an exception dump. The causes are enumerated here so the
 * bound is testable over the whole set rather than asserted per site.
 */
export const FIXED_TIER_CAUSE_MAX_CODE_POINTS = 80

export const FIXED_TIER_CAUSES = {
    /** No assistant message in the stored array carries a provider reading of the input side. */
    noReading: "no provider reading in this session",
    /** No real user message: native compaction can remove the session's opening prompt. */
    noFirstUserMessage: "no first user message in this session",
    /**
     * The subtraction did not yield a positive tier. Degenerate rather than empty: a fixed tier of
     * zero is not a thing a session has, so this is reported as unavailable, not as `0`.
     */
    notPositive: "first reading does not exceed the first user message",
    /**
     * CP-ctx-058 L4 fix 1 — the endpoint message EXISTS but could not be counted.
     *
     * A third case, and it must not be folded into either neighbour. Folding it into
     * `noFirstUserMessage` would report a message that is present as absent; substituting `0`
     * would fabricate a tier out of a failure, which is what this cause exists to prevent.
     *
     * WHY IT IS REACHABLE AT ALL, against the argument that first shipped here: the census counts
     * each unit's text SEPARATELY while the endpoint counts the opening message's parts JOINED.
     * A counter that fails on the joined string can succeed on every part of it, so census success
     * does NOT establish endpoint success, and the two cannot be assumed to fail together.
     */
    endpointUncountable: "first user message could not be counted",
    /**
     * CP-ctx-058 L4 fix 2 — the endpoint is countable, but the SUBTRACTION is not meaningful.
     *
     * The first reading is a PROVIDER measurement produced by whatever model served that request.
     * Subtracting locally-counted text from it is only valid when today's basis is the counter
     * that corresponds to that model. CP Rev 6 A4: "a first reading from another model is not
     * converted merely by subtracting text with today's counter."
     */
    endpointBasisMismatch: "first reading was measured under a different counter",
    // CP-ctx-058 L4 fixes 2 (R2) — distinct from a mismatch ON PURPOSE. A mismatch is a finding
    // about two known counters; this is the absence of the evidence needed to make any finding,
    // and reporting it as a mismatch would assert something unestablished.
    endpointIdentityUnknown: "first reading could not be attributed to a counter",
} as const

/**
 * Derive the `fixed` tier from the two quantities its consumer has already located.
 *
 * @param firstReadingInputSide  Every input-side component of the session's FIRST provider reading
 *   (`inputSideTotal` over the message `findFirstProviderReading` selects), or `null` when the
 *   session carries no such reading.
 * @param firstUserTokens  The consumer's own local count of the first REAL user message - a hidden
 *   or callback-delivered user message is not it - or `null` when there is none.
 */
export function deriveFixedTier(input: {
    readonly firstReadingInputSide: number | null
    readonly firstUserTokens: number | null
    /**
     * CP-ctx-058 L4 fixes 1 & 2 — the endpoint exists but is NOT USABLE, with the cause that says
     * why (`endpointUncountable` or `endpointBasisMismatch`).
     *
     * Carried as a cause rather than a boolean because the two reasons are different diagnoses
     * that a reader must be able to tell apart: one says the counter failed, the other says the
     * subtraction would mix two models' arithmetic.
     */
    readonly endpointUnusable?: string | null
    /**
     * CP-ctx-065 §7.4 — the local count of every stored notice created before the response that
     * produced the first reading, counted as the `notices` column counts it. Absent or `0` when
     * there is none. A notice that could not be counted is reported by the caller as
     * `endpointUnusable: endpointUncountable`, never passed here as a guessed number.
     */
    readonly firstReadingNoticeTokens?: number
}): FixedTierValue {
    const { firstReadingInputSide, firstUserTokens, endpointUnusable } = input
    const noticeTokens = input.firstReadingNoticeTokens ?? 0
    if (firstReadingInputSide === null) {
        return { kind: "unavailable", cause: FIXED_TIER_CAUSES.noReading }
    }
    // BEFORE the null check, and the order is the whole point: an endpoint that could not be
    // counted also has no token value, so testing `firstUserTokens === null` first would report a
    // message that is present as absent — the wrong diagnosis, and a silent one.
    if (endpointUnusable) {
        return { kind: "unavailable", cause: endpointUnusable }
    }
    if (firstUserTokens === null) {
        return { kind: "unavailable", cause: FIXED_TIER_CAUSES.noFirstUserMessage }
    }
    const tokens = firstReadingInputSide - firstUserTokens - noticeTokens
    if (tokens <= 0) {
        return { kind: "unavailable", cause: FIXED_TIER_CAUSES.notPositive }
    }
    return { kind: "available", tokens }
}

/**
 * CP-ctx-065 §7.4 — the `notices` column (topology map) and the Notices row (`/icm context`)
 * render under `"refuse"` delivery and wherever the session's stored history already holds a
 * notice, so a session whose model changes to one that allows request-only notices still counts
 * the notices it holds. Elsewhere both surfaces are byte-identical to the pre-column render.
 * Homed here, beside the shared fixed-tier derivation, so the two consumers cannot disagree about
 * when the column exists (D-8's "shared, not duplicated").
 *
 * `delivery` absent means request-only (`"allow"`), today's behaviour; the stream that wires
 * stored delivery supplies `"refuse"`.
 */
export function noticesColumnRenders(
    history: readonly WithParts[],
    delivery: "allow" | "refuse" = "allow",
): boolean {
    return delivery === "refuse" || historyHoldsNotice(history)
}

/**
 * CP-ctx-065 §7.4 — the text of every stored notice created before the response that produced the
 * first reading: the notices that first request carried, which the provider counted inside its
 * reading and which the `notices` column counts again.
 *
 * "Created before" is read from STORED ORDER, the order the host creates and returns messages in.
 * That is what makes each case come out right without naming it: SAMS's admission notice precedes
 * the first user message; a single-step agent's last-step prompt is stored before its first
 * response; a notice stored during a first request whose response failed with no reading precedes
 * the response that did produce one; and a notice stored while preparing the first request sorts
 * AFTER that request's response, so it is correctly not subtracted — it was first sent in the
 * second request.
 *
 * Returns the notices' countable text parts, one entry per part — the same units the census emits
 * as `notice-text`, so the subtraction is counted as the column counts it. Ignored parts are
 * skipped, as the census skips them. `null` when there is no first reading, or when the reading's
 * message is not in the array (nothing can then be said about what preceded it).
 */
export function firstReadingNoticeTexts(
    raw: readonly WithParts[],
    firstReadingMessageId: string | null,
): string[] | null {
    if (firstReadingMessageId === null) return null
    const texts: string[] = []
    for (const message of raw) {
        if (message.info.id === firstReadingMessageId) return texts
        if (!isNoticeMessage(message)) continue
        for (const part of Array.isArray(message.parts) ? (message.parts as any[]) : []) {
            if (part?.type !== "text" || part.ignored) continue
            if (typeof part.text === "string" && part.text.length > 0) texts.push(part.text)
        }
    }
    return null
}

/**
 * CP-ctx-058 L4 fix 2 — may today's basis be subtracted from the session's FIRST provider reading?
 *
 * THE QUESTION IS OWNERSHIP, NOT EQUALITY OF NAMES. The first reading is a number the PROVIDER
 * produced with its own tokenizer for whatever model served that request. Subtracting a locally
 * counted opening prompt from it yields a meaningful remainder only when today's basis is the
 * counter that corresponds to THAT model. A session that began on Opus and is now on a GPT route
 * has a perfectly valid current basis and a perfectly valid first reading, and the subtraction
 * between them is still meaningless — which is why this cannot be inferred from either one alone.
 *
 * Asked through the REGISTRY rather than by comparing model ids, because that is the same
 * resolution selection uses: two aliases of one model must answer "yes", and two models that
 * happen to share an executable (an exact GPT registration and the o200k class proxy) must also
 * answer "yes", since the arithmetic is what has to match, not the label.
 *
 * A reading whose identity cannot be read at all answers `false`: an unestablished premise is not
 * a licence to subtract.
 */
/**
 * CP-ctx-058 L4 fixes 2 (R2) — three outcomes, because there are three states.
 *
 * `shares` and `mismatch` are claims about arithmetic; `unknown` is the absence of the evidence
 * those claims require. Collapsing `unknown` into either is what produced both observed defects:
 * folded into `shares` it published a cross-basis subtraction, folded into `mismatch` it withheld
 * from sessions whose reading was perfectly attributable.
 */
export type FirstReadingOwnership = "shares" | "mismatch" | "unknown"

export function firstReadingSharesBasis(
    state: SessionState,
    firstReadingInfo:
        | { readonly id?: string; readonly providerID?: string; readonly modelID?: string }
        | null
        | undefined,
    decision: CounterDecision,
): FirstReadingOwnership {
    if (decision.kind === "unavailable") return "unknown"
    const providerId = firstReadingInfo?.providerID
    const modelId = firstReadingInfo?.modelID
    if (!providerId || !modelId) return "unknown"
    const registry = state.ordinaryCounters ?? LEGACY_ONLY_REGISTRY

    // CP-ctx-058 L4 fix (1 of 2) — USE THE ESTABLISHED IDENTITY, DON'T DISCARD IT.
    //
    // This previously passed `apiModelId: null` unconditionally. A message's `info` carries only
    // the provider/model ALIAS, but Claude registrations qualify on a CORROBORATED API identity —
    // so a genuine Opus first reading resolved to legacy, and the gate then compared legacy
    // against the session's real basis. Observed consequences: Opus-first/Opus-current wrongly
    // WITHHELD, and Opus-first/legacy-current wrongly ACCEPTED (the subtraction it exists to stop).
    //
    // The corroborated identity for a message is recorded by the real `chat.params` hook and keyed
    // by assistant message id, so it is looked up here rather than synthesized. If that process
    // record is absent, only the lower-precedence evidence sources below may answer — never the
    // bare alias. CP-ctx-067 B2 adds the already-saved binding as a bounded cold-resume source.
    const observed = firstReadingInfo?.id
        ? state.ordinaryRequestObservations?.get(firstReadingInfo.id)
        : undefined
    // CP-ctx-058 L4 fixes 2 (R2) — EVIDENCE, OR NOTHING. Never the bare alias.
    //
    // Two sources carry a first reading's established identity, and a cold resume keeps only the
    // second: `state.ts:520` retains the validated binding while `:522-523` clear the reading
    // identity and every observation. Reading the observations alone therefore lost the evidence
    // across a restart, and the alias fallback then resolved a genuine Opus reading to legacy.
    //
    // THE ALIAS FALLBACK IS GONE. It made "we have no evidence" indistinguishable from "this model
    // qualifies nothing", so an Opus reading under a legacy basis compared legacy-to-legacy and
    // SHARED — republishing the 52,993/52,994 subtraction this gate exists to stop. Absence of
    // qualification evidence must not prove legacy, so it now yields `unknown` and the tier is
    // withheld under its own cause.
    const binding = state.acceptedReadingBinding
    const fromBinding =
        binding && firstReadingInfo?.id && binding.reading?.messageId === firstReadingInfo.id
            ? binding.identity
            : undefined
    // CP-ctx-058 L10d — THE THIRD SOURCE preserves the oldest preparation after eviction.
    //
    // Both sources above lean toward the RECENT end of the conversation while this consumer asks
    // about the OLDEST message: `ordinaryRequestObservations` is a 32-entry FIFO whose eviction
    // deletes the first-inserted key, and the binding is installed from `selectProviderReading`,
    // which walks backwards and names the newest reading. So from the 33rd distinct assistant
    // message onward neither could answer, and the tier was withheld for the rest of the session
    // — measured in the field as 16 of 21 renders, switching at exactly `currentStep: 33`.
    //
    // ABSENCE ONLY, NEVER A RECORDED CONFLICT. `createReadingProvenanceHandler` writes `null` for
    // a message whose retries disagreed about the model, and `has(id)` is what distinguishes that
    // recorded finding from the evidence gap eviction leaves. Gating on the falsy VALUE instead
    // would let this slot answer for a conflicted reading, converting a deliberate `unknown` into
    // an attribution — a semantic change wearing a bug fix's clothes.
    //
    // After live evidence; CP-ctx-067 B2 adds a still-lower-precedence restart source below.
    //
    // CP-ctx-058 L10e — READ-ONLY NOW. The fill moved to `createReadingProvenanceHandler`, which
    // is the only writer; this function is a pure question again. L10d filled here, on the first
    // successful attribution, and that could not serve the majority case: this consumer is
    // management- or checkpoint-gated, and 56.4% of the production sessions that render topology
    // at all first render after step 32 — by which point the record it would have captured is
    // already evicted. See the handler for the producer-side rule and its inertness argument.
    //
    // THE ALIAS IS CORROBORATED, exactly as the `observed` arm above corroborates it. The memo now
    // carries raw preparation evidence rather than an identity this function already accepted, so
    // without this check it could answer where the live record would have fallen through — a
    // widening wearing a relocation's clothes. With it the memo is an exact stand-in for the
    // record eviction removed, and nothing more.
    const observations = state.ordinaryRequestObservations
    const memo = state.firstReadingIdentityMemo
    const fromMemo =
        firstReadingInfo?.id &&
        memo?.messageId === firstReadingInfo.id &&
        memo.identity.providerId === providerId &&
        memo.identity.modelId === modelId &&
        !observations?.has(firstReadingInfo.id)
            ? memo.identity
            : undefined
    // CP-ctx-067 B2 item 3 — the already-saved binding attributes a cold first reading only
    // under the SAME configured model, with unconflicted, known API identity. Never fill a
    // recorded observation conflict. The existing profile comparison below still owns arithmetic.
    const fromResumedBinding = binding &&
        binding.identity.providerId === providerId && binding.identity.modelId === modelId &&
        binding.conflicted !== true && binding.identity.apiModelId !== null &&
        (!firstReadingInfo?.id || !observations?.has(firstReadingInfo.id))
            ? binding.identity
            : undefined
    const identity =
        observed && observed.providerId === providerId && observed.modelId === modelId
            ? observed
            : (fromBinding ?? fromMemo ?? fromResumedBinding)
    if (!identity) return "unknown"

    // CP-ctx-058 L4 fix (2 of 2) — COMPARE METADATA, NEVER RESOLVE AN EXECUTABLE.
    //
    // `selectPreferred` takes the synchronous bounded fallback when the selected profile's engine
    // is unprepared (`registry.ts:535-537`, `surface: "selection"`), so comparing against a
    // HISTORICAL model could force that model's engine to load during topology construction — a
    // diagnostic causing a load. `describeIdentity` answers the same question from the association
    // alone, leaving `synchronousFallbacks()` empty.
    //
    // `null` means "qualifies no profile", i.e. the declared legacy fallback — so it compares
    // against the legacy profile rather than being treated as a mismatch.
    // `null` here means an ESTABLISHED identity that qualifies no profile — i.e. genuine legacy
    // arithmetic. That is a different claim from the removed alias fallback, which guessed at the
    // identity itself and then read its own guess as legacy.
    const firstProfileId = registry.describeIdentity(identity) ?? registry.legacy.profileId
    return firstProfileId === decision.counter.profileId ? "shares" : "mismatch"
}

/* ============================================================================================== *
 * THE UNIT CENSUS (§2.2-§2.4) - the composition half
 * ============================================================================================== */

/** B2's prose split records the owner role and part kind, never the text's topic. CP-ctx-065
 *  §7.4 adds `notice-text`: text in a stored-notice record (H1 marker), which neither the user nor
 *  the agent wrote, so it is no longer counted as the user's words. */
export type UnitChannel =
    | "user-text"
    | "notice-text"
    | "assistant-text"
    | "reasoning"
    | "tool-input"
    | "tool-input-framing"
    | "tool-result"
    | "tool-error"
    | "callback-envelope"
    | "callback-region"
    | "block-carrier"

/** §2.3's base columns. Named for the CONTAINER, not the direction (`tools` counts input too). */
export type BaseColumn =
    | "user"
    | "notices"
    | "assistant"
    | "reasoning"
    | "tools"
    | "regions"
    | "blocks"
export type OverlayColumn = Extract<BaseColumn, "tools" | "regions" | "blocks">
export const isOverlayColumn = (column: BaseColumn): column is OverlayColumn =>
    column === "tools" || column === "regions" || column === "blocks"
export const emptyBaseColumns = (): Record<BaseColumn, number> =>
    ({ user: 0, notices: 0, assistant: 0, reasoning: 0, tools: 0, regions: 0, blocks: 0 })

export const CHANNEL_COLUMN: Readonly<Record<UnitChannel, BaseColumn>> = {
    "user-text": "user",
    "notice-text": "notices",
    "assistant-text": "assistant",
    reasoning: "reasoning",
    "tool-input": "tools",
    "tool-input-framing": "tools",
    "tool-result": "tools",
    "tool-error": "tools",
    "callback-envelope": "regions",
    "callback-region": "regions",
    "block-carrier": "blocks",
}

/** The occurrence that holds a unit (§2.2). Only the members that apply are set. */
export interface UnitOwner {
    readonly messageId: string
    readonly partId?: string
    readonly callId?: string
    readonly regionKey?: string
    readonly blockId?: number
}

/**
 * A disjoint piece of locally observable text.
 *
 * `text` is a TRANSIENT EXTRACTION INPUT (§2.2): it exists so the counter can value the unit, and
 * the retained record keeps counts and fingerprints rather than another transcript copy. It is not
 * a place to accumulate a second corpus.
 */
export interface Unit {
    readonly owner: UnitOwner
    readonly channel: UnitChannel
    readonly text: string
    /** B1/B2: message-owned R is an amount, never tokenized text or a reasoning-part count. */
    readonly replayedReasoning?: ReplayedReasoning
    /** §2.4: true iff THIS unit's current presented content is the product of a recorded ICM
     *  transformation OF THAT SAME UNIT. Never inherited from a sibling. */
    readonly managed: boolean
    /** For `tool-input` value units: the top-level member whose serialized value this is. */
    readonly inputKey?: string
}

/** Cost fix S3d: the topology observation and the observation spine walk the SAME census units with
 * the SAME decision, so each unit was valued twice per render. A unit is an immutable census object;
 * its value is a pure function of it and the decision's counter, so the value is kept per unit object
 * and counter, and dies with the census. */
const unitValues = new WeakMap<Unit, { readonly counter: unknown; readonly value: number }>()

/** All three informational consumers value message-owned R through the same job rule. */
export const valueObservedUnit = (
    unit: Unit,
    decision: Exclude<CounterDecision, { kind: "unavailable" }>,
): number => {
    if (unit.replayedReasoning) return reasoningAmountTokens(unit.replayedReasoning, "information")
    const known = unitValues.get(unit)
    if (known && known.counter === decision.counter) return known.value
    // S3c: across renders, an unchanged shown unit is answered by the count memo.
    const value = memoBodyCount(decision.counter, unit.text)
    unitValues.set(unit, { counter: decision.counter, value })
    return value
}

/** Text that was observed but could not be attributed. Disclosed separately, never folded (§2.6). */
export interface UnattributedSpan {
    readonly messageId: string
    readonly partId?: string
    readonly cause: string
    readonly chars: number
}

/**
 * §2.6's OTHER disclosed population: content the walk OBSERVED but the text counter cannot value,
 * because it is not text. Kept as its own collection, and the separation is the point.
 *
 * WHY IT IS NOT A UNIT. A unit carries `text` and is summed into a band's column (§2.3), so
 * minting one for a part with no text would either contribute zero - understating the window while
 * looking like a measurement - or invite a fabricated character count. The map's claim is narrow
 * and stated on its own surface: "estimates of observable TEXT content". Non-text is therefore
 * disclosed BY COUNT and excluded from the grid, which is what lets the count be honest.
 *
 * WHY IT IS NOT `incomplete` EITHER. A non-empty `incomplete` makes the whole map render
 * `unavailable` (see below). One attached image would blank a grid that is otherwise entirely
 * correct - the walk did not fail, it observed something it does not price.
 *
 * SCOPE, stated because it is partial. This counts TOP-LEVEL file parts, the shape
 * `overflow-protection.ts:1773` already treats as media (`type: "file"` with a `mime`; "image" is
 * a normalized metadata label there, NOT a part type). Media also reaches a request as tool-result
 * `state.attachments`, which this parts walk never sees - those ride a tool part that already mints
 * its own units. Internal marker parts (`step-start`, `step-finish`, `toast`) are deliberately NOT
 * counted: they are not user-visible content, and sweeping them in with a catch-all `else` would
 * replace one misstated population with another.
 */
export interface NonTextItem {
    readonly messageId: string
    readonly partId?: string
    /** The part's own `type`, retained so a later reader can see WHAT went uncounted. */
    readonly partType: string
    /** Present when the part declares one - the media kind, never its payload. */
    readonly mime?: string
}

export interface CensusComposition {
    readonly units: readonly Unit[]
    readonly unattributed: readonly UnattributedSpan[]
    /**
     * Observed, counted, and NOT valued (§2.6). Empty means a complete walk saw none — the same
     * "silence means none" rule the disclosure above follows, never "not checked".
     */
    readonly nonText: readonly NonTextItem[]
    /**
     * Classes whose walk could not be completed or is not implemented. NON-EMPTY MEANS THE MAP
     * RENDERS `unavailable` (§2.6) - a caller must never total the supported classes and present
     * the result as the window's composition.
     */
    readonly incomplete: readonly string[]
}

/**
 * §2.2's JSON partition, and the invariant that makes it trustworthy.
 *
 * A tool input object is serialized exactly as existing input accounting serializes it, then
 * partitioned into each top-level member's COMPLETE serialized value and the contiguous framing
 * spans between values. The spans must reconstruct the serialization character for character:
 * that is the whole guarantee, because a partition that drops or double-counts framing produces
 * totals that look entirely plausible and are quietly wrong.
 *
 * The reconstruction is CHECKED here rather than assumed. `JSON.stringify` has behaviours this
 * builder deliberately does not attempt to reproduce - `toJSON` hooks, `undefined` members,
 * non-enumerable or symbol keys, replacer semantics - so instead of encoding those rules the
 * builder emits its own spans and compares the join against the real serialization. On any
 * mismatch it returns `null` and the caller DISCLOSES the input as unsupported. §2.2: "Unsupported
 * serialization is disclosed, never guessed."
 */
export interface InputSpan {
    readonly kind: "framing" | "value"
    readonly text: string
    readonly key?: string
}

export function partitionToolInput(input: unknown): readonly InputSpan[] | null {
    let serialized: string
    try {
        serialized = JSON.stringify(input) ?? ""
    } catch {
        return null
    }
    if (serialized === "") return null

    // A string input is ONE input unit; any non-object JSON is one value unit (§2.2).
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
        return [{ kind: "value", text: serialized }]
    }

    const spans: InputSpan[] = []
    let open = "{"
    let emitted = 0
    for (const key of Object.keys(input as Record<string, unknown>)) {
        const value = (input as Record<string, unknown>)[key]
        let valueText: string
        try {
            valueText = JSON.stringify(value) ?? ""
        } catch {
            return null
        }
        // `JSON.stringify` omits members whose value serializes to undefined; skip them here so
        // the reconstruction check below can still succeed rather than failing the whole input.
        if (valueText === "") continue
        spans.push({ kind: "framing", text: `${open}${JSON.stringify(key)}:` })
        spans.push({ kind: "value", text: valueText, key })
        open = ","
        emitted++
    }
    spans.push({ kind: "framing", text: emitted === 0 ? "{}" : "}" })

    // THE INVARIANT. Every character of the real serialization, exactly once, in source order.
    if (spans.map((s) => s.text).join("") !== serialized) return null
    return spans
}

/**
 * §2.4's predicate, mapped onto the representation union that actually records it
 * (`types.ts:1727-1775`). The CP states the predicate in prose and never names the union, which is
 * the gap this mapping closes.
 *
 * `raw-terminal` is UNMANAGED - it is the untransformed body. The journal kinds are the recorded
 * transformations: `journal-body` is an extract-distill replacement and `journal-part-removed` a
 * whole-part removal. `journal-prune` is NOT uniform - it is answered per REPRESENTATION, because
 * only its `ordinary-stub` form transforms the result, while the three scrub forms retain the
 * host's output or error and transform the input instead. `legacy-opaque-question` is likewise
 * managed only when its INPUT was actually scrubbed, which is why both are decided per channel
 * below rather than per occurrence.
 *
 * Whole-part removal is deliberately absent from the result-side answer: §2.4 says such a part has
 * NO current units at all, so the walk never reaches this function for it.
 */
function resultChannelManaged(active: ActiveOutput | undefined): boolean {
    if (!active) return false
    switch (active.kind) {
        case "journal-body":
            return true
        case "journal-prune":
            // AUDIT B2 — NOT every prune. `journal-prune` spans four representations and only ONE
            // of them transforms the result: `ordinary-stub` carries the replacement `text`
            // (`active-representation.ts:566-568`). The other three carry `retained` — the type
            // itself says the host's output or error SURVIVED — and they transform the INPUT
            // instead (`:569-571`). Returning `true` for all four marked a retained answer, and a
            // retained error, as ICM-managed mass: the exact inversion the auditor reproduced
            // through `renderActiveOutputForTarget`.
            return active.representation.kind === "ordinary-stub"
        case "raw-terminal":
        case "legacy-opaque-edit-write":
        case "legacy-opaque-question":
        case "journal-part-removed":
        case "external-bodyless":
        case "nonterminal":
        case "absent":
            return false
    }
}

/**
 * Which top-level input members a recorded transformation actually replaced, if any.
 *
 * §2.2 is explicit that an input transformation "marks only the value units it actually replaces",
 * so a scrub's changed values must NOT drag untouched keys, punctuation or other values into the
 * overlay. Returning the exact key SET rather than a boolean is what keeps that true at the unit
 * level - and a SET rather than the single key this once returned, because the error scrub reaches
 * every string-valued member, which one key cannot express.
 */
const NO_INPUT_KEYS: ReadonlySet<string> = new Set<string>()

/**
 * The member `withScrubbedQuestions` replaces: `questions`, and ONLY when it is already defined
 * (`active-representation.ts:305-309`). A tool whose input carries no `questions` member had
 * nothing replaced, so nothing is attributable.
 */
function questionInputKeys(input: unknown): ReadonlySet<string> {
    if (input === null || typeof input !== "object" || Array.isArray(input)) return NO_INPUT_KEYS
    return (input as Record<string, unknown>).questions !== undefined ? new Set(["questions"]) : NO_INPUT_KEYS
}

/**
 * The members `withScrubbedErrorInputs` replaces: EVERY string-valued key
 * (`active-representation.ts:313-322`, "v3 parity: `removeManagedToolErrors` replaces EVERY
 * string-valued input key"). Read off the MATERIALIZED input, which is what this walk sees: a
 * replaced member is still a string, and a member the scrub skipped is still a non-string, so the
 * set computed here is exactly the set that was rewritten.
 */
function stringValuedInputKeys(input: unknown): ReadonlySet<string> {
    if (input === null || typeof input !== "object" || Array.isArray(input)) return NO_INPUT_KEYS
    const keys = new Set<string>()
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
        if (typeof value === "string") keys.add(key)
    }
    return keys
}

function managedInputKeys(active: ActiveOutput | undefined, input: unknown): ReadonlySet<string> {
    if (!active) return NO_INPUT_KEYS
    if (active.kind === "legacy-opaque-question") {
        return active.questionInput === "scrubbed" ? questionInputKeys(input) : NO_INPUT_KEYS
    }
    if (active.kind !== "journal-prune") return NO_INPUT_KEYS
    switch (active.representation.kind) {
        // The stub replaces the RESULT and leaves the input alone.
        case "ordinary-stub":
            return NO_INPUT_KEYS
        case "question-input-scrub":
            return questionInputKeys(input)
        // AUDIT B2 - both of these route to `withScrubbedErrorInputs`, NOT the question scrub
        // (`active-representation.ts:569-571`: only `question-input-scrub` takes the question
        // branch; `question-error-input-scrub` falls through to the error branch with it despite
        // the "question" in its name). Keying on "is this a question form" would get it wrong.
        case "question-error-input-scrub":
        case "error-input-scrub":
            return stringValuedInputKeys(input)
    }
}

/** A part whose whole body was removed contributes NOTHING - not to a column, not to the overlay. */
function partIsRemoved(active: ActiveOutput | undefined): boolean {
    return active?.kind === "journal-part-removed"
}

/**
 * Walk the presented array and emit units for the snapshot-independent channels.
 *
 * ORDERING IS THE SPEC'S, not a convenience: §2.2 requires block carriers first, then tool parts,
 * then classified callback spans, then remaining text as prose, so that a span already owned is
 * never emitted twice. The two owning classes this stage does not implement are therefore recorded
 * in `incomplete` rather than skipped silently - without them the precedence cannot be honoured,
 * because a block carrier or a callback envelope would fall through and be counted as prose.
 */
/** A pre-management callback verdict, carried to the presented part it classifies. */
export interface CallbackVerdict {
    readonly messageId: string
    readonly partId: string
    readonly regionKey: string
    /**
     * The region's tag, retained so a caller holding BOTH encodings can convert between them.
     *
     * `regionKey` above is the `asyncRegionKey` equality/supersession domain - the one this
     * census's owners carry, and the one `managedRegionKeys`/`withheldRegionKeys` are minted in.
     * The promotion grant set is keyed by `regionGrantKey`'s `region:<len>:<msgId>:<len>:<partId>:
     * <tag>` form instead, and the two NEVER compare equal. `callbackVerdictsFrom` derives both
     * from the same three fields and used to discard the tag, which left no caller able to convert
     * - so the body-protected overlay asked the grant set its question in the census domain and
     * every lookup missed while looking entirely plausible.
     *
     * Carried HERE rather than on `UnitOwner` deliberately: the owner type is about ATTRIBUTION,
     * and coupling it to protection's key format would make the census reconstruct a scope its
     * caller already holds. Typed `string` rather than `AsyncCallbackRegionTag` because the census
     * never interprets it and `regionGrantKey` takes plain strings; the producer assigns from an
     * already-narrowed tag, so the real type still governs what can be written.
     */
    readonly regionTag: string
    readonly childSessionId: string
    readonly state: "completed" | "error" | "cancelled"
}

export interface CensusInput {
    readonly messages: readonly WithParts[]
    /** Pre-management configured request identity; absent standalone callers select from messages. */
    readonly requestModel?: ReplayedRequestModel | null
    readonly activeTable?: ActiveRepresentationTable
    /**
     * SUPPLYING A SNAPSHOT INPUT IS WHAT MARKS ITS CLASS WALKED. An empty map or array means
     * "walked, none found" - a complete known zero. OMITTING it means "not walked", and the class
     * joins `incomplete`, which withholds every number (2.6). That is the known-zero vs unavailable
     * distinction made structural rather than promised.
     */
    readonly activeBlocks?: ReadonlyMap<number, CompressSummary>
    readonly callbacks?: readonly CallbackVerdict[]
    /** Region keys whose interior IS a recorded ICM transformation (2.4). */
    readonly managedRegionKeys?: ReadonlySet<string>
    /** Region keys whose body was WITHHELD. Transport, not refinement - never managed (2.6). */
    readonly withheldRegionKeys?: ReadonlySet<string>
}

/**
 * A carrier matches on EVERY element the renderer sets, not on its ID.
 *
 * 2.2 is explicit that "a matching ID or broad ICM-generated prefix alone is insufficient: the
 * renderer's duplicate-insertion guard is ID-only". So a message that merely occupies the carrier's
 * ID is not evidence that the certified summary is what is presented there. A present mismatch is
 * disclosed as unattributed - never counted as `blocks`, and never priced as though the stored
 * summary were on screen.
 */
function matchBlockCarrier(
    message: WithParts,
    summary: CompressSummary,
): { ok: true; partId: string } | { ok: false; cause: string } {
    const expectedPartId = generateStableId("prt_icm_summary", summary.anchorMessageId)
    if ((message.info as any)?.role !== "user") {
        return { ok: false, cause: "block carrier is not a user message" }
    }
    const parts = Array.isArray(message.parts) ? (message.parts as any[]) : []
    if (parts.length !== 1) return { ok: false, cause: "block carrier is not a single part" }
    const part = parts[0]
    if (part?.type !== "text") return { ok: false, cause: "block carrier part is not text" }
    if (part.id !== expectedPartId) return { ok: false, cause: "block carrier part id differs" }
    if (part.synthetic !== true) return { ok: false, cause: "block carrier part is not synthetic" }
    if (part.text !== summary.summary) {
        return { ok: false, cause: "block carrier text differs from the certified summary" }
    }
    return { ok: true, partId: expectedPartId }
}

/**
 * Walk the presented array and emit units, in 2.2's ownership order.
 *
 * ORDER IS THE SPEC'S: certified block carriers, then tool parts, then classified callback spans,
 * then remaining text as prose. A span already owned is never emitted again, which is what keeps
 * the classes disjoint - and it is why a carrier or a callback part `continue`s even when its match
 * FAILS: the bytes are disclosed as unattributed, never re-attributed to prose. Re-emitting a
 * failed carrier as prose would move mass between classes on a matching failure, which is exactly
 * the silent misattribution positive extraction exists to prevent.
 *
 * OFFSETS ARE RE-DERIVED, NEVER CARRIED. The verdict's own `bodyStart`/`bodyEnd` are stale the
 * moment a region is replaced or withheld, so the spans come from `matchCallbackEnvelope` against
 * the PRESENTED text. Trusting the recorded offsets is how a plausible-looking number silently
 * attributes the wrong characters.
 */
export function censusComposition(input: CensusInput): CensusComposition {
    const units: Unit[] = []
    const unattributed: UnattributedSpan[] = []
    const nonText: NonTextItem[] = []
    const incomplete: string[] = []
    const { messages, activeTable, activeBlocks, callbacks } = input
    const requestModel = input.requestModel === undefined ? selectReplayedRequestModel(messages) : input.requestModel

    if (!activeBlocks) incomplete.push("block-carrier")
    if (!callbacks) incomplete.push("callback-envelope", "callback-region")

    const carriers = new Map<string, CompressSummary>()
    if (activeBlocks) {
        for (const summary of activeBlocks.values()) {
            carriers.set(generateStableId("msg_icm_summary", summary.anchorMessageId), summary)
        }
    }
    const callbackKey = (m: string, p: string) => `${m}\u0000${p}`
    const callbackByPart = new Map<string, CallbackVerdict>()
    for (const verdict of callbacks ?? []) {
        callbackByPart.set(callbackKey(verdict.messageId, verdict.partId), verdict)
    }

    for (const message of messages) {
        const messageId = message?.info?.id
        if (!messageId) continue

        const summary = carriers.get(messageId)
        if (summary) {
            const match = matchBlockCarrier(message, summary)
            if (match.ok) {
                units.push({
                    owner: { messageId, partId: match.partId, blockId: summary.blockId },
                    channel: "block-carrier",
                    text: summary.summary,
                    managed: true,
                })
            } else {
                unattributed.push({ messageId, cause: match.cause, chars: 0 })
            }
            continue
        }

        // Certified block carriers above remain blocks. Other ICM injections are not prose.
        if (isIcmGeneratedMessage(message)) continue
        const parts = Array.isArray(message.parts) ? (message.parts as any[]) : []
        for (const part of parts) {
            // CP-ctx-064 C1 — OpenCode does not serialize ignored USER text to the provider
            // (`message-v2.ts:263`). Exclude it before any ordinary ownership decision so an
            // ignored callback lookalike cannot fall through to prose. Block carriers were handled
            // above and assistant text has different host semantics, hence the exact role/type gate.
            const partFlags = part as { type?: unknown; ignored?: unknown }
            if (
                message.info.role === "user" &&
                partFlags.type === "text" &&
                Boolean(partFlags.ignored)
            )
                continue

            const partId: string | undefined = part?.id
            const owner = (extra?: Partial<UnitOwner>): UnitOwner => ({ messageId, partId, ...extra })

            const verdict = partId ? callbackByPart.get(callbackKey(messageId, partId)) : undefined
            if (verdict) {
                const text: string = typeof part.text === "string" ? part.text : ""
                const span = matchCallbackEnvelope(text, verdict.childSessionId, verdict.state as any, message.host?.row)
                if (!span) {
                    unattributed.push({
                        messageId,
                        partId,
                        cause: "callback envelope did not match the presented text",
                        chars: text.length,
                    })
                    continue
                }
                const regionOwner = owner({ regionKey: verdict.regionKey })
                const prefix = text.slice(0, span.bodyStart)
                const interior = text.slice(span.bodyStart, span.bodyEnd)
                const suffix = text.slice(span.bodyEnd)
                // A RETAINED ENVELOPE IS NOT MANAGED (2.4); only the interior can be.
                // EMISSION FOLLOWS SOURCE ORDER: prefix, interior, suffix. §2.2 requires the spans
                // to "preserve source order and every character exactly once", and order is a
                // separate property from coverage - emitting the suffix before the interior yields
                // exactly the right total mass while reconstructing the wrong string. A sum-of-
                // lengths check cannot see that; the reconstruction assertion can, and did.
                if (prefix) units.push({ owner: regionOwner, channel: "callback-envelope", text: prefix, managed: false })
                if (interior) {
                    // WITHHOLDING WINS OVER ANY MANAGED CLAIM. It is a transport action, not
                    // semantic refinement, so the presented notice is valued once and is not
                    // managed - enforced here rather than trusted to the caller.
                    const withheld = input.withheldRegionKeys?.has(verdict.regionKey) ?? false
                    units.push({
                        owner: regionOwner,
                        channel: "callback-region",
                        text: interior,
                        managed: !withheld && (input.managedRegionKeys?.has(verdict.regionKey) ?? false),
                    })
                }
                if (suffix) units.push({ owner: regionOwner, channel: "callback-envelope", text: suffix, managed: false })
                continue
            }

            if (part?.type === "tool") {
                const callId: string | undefined = part.callID
                const active = callId ? activeTable?.get(callId) : undefined
                if (partIsRemoved(active)) continue

                const state = part.state ?? {}
                const spans = state.input === undefined ? null : partitionToolInput(state.input)
                if (state.input !== undefined && spans === null) {
                    unattributed.push({
                        messageId,
                        partId,
                        cause: "unsupported tool-input serialization",
                        chars: 0,
                    })
                } else if (spans) {
                    const scrubbedKeys = managedInputKeys(active, state.input)
                    for (const span of spans) {
                        units.push({
                            owner: owner({ callId }),
                            channel: span.kind === "value" ? "tool-input" : "tool-input-framing",
                            text: span.text,
                            managed:
                                span.kind === "value" && span.key !== undefined && scrubbedKeys.has(span.key),
                            inputKey: span.key,
                        })
                    }
                }

                const managedResult = resultChannelManaged(active)
                if (typeof state.output === "string" && state.output.length > 0) {
                    units.push({ owner: owner({ callId }), channel: "tool-result", text: state.output, managed: managedResult })
                }
                if (typeof state.error === "string" && state.error.length > 0) {
                    units.push({ owner: owner({ callId }), channel: "tool-error", text: state.error, managed: managedResult })
                }
                continue
            }

            if (part?.type === "text" || part?.type === "reasoning") {
                const text: unknown = part.text
                if (typeof text === "string" && text.length > 0) {
                    // CP-ctx-065 §7.4 — a stored notice's text is its own channel. The MARKER on the
                    // record decides, never the part flags or an imitation `<notice>` wrapper in
                    // ordinary user text.
                    const channel =
                        part.type === "reasoning"
                            ? "reasoning"
                            : message.info.role === "user"
                              ? isNoticeMessage(message)
                                  ? "notice-text"
                                  : "user-text"
                              : "assistant-text"
                    units.push({ owner: owner(), channel, text, managed: false })
                }
                continue
            }

            // §2.6's non-text population. ENUMERATED, never a catch-all `else`: `step-start`,
            // `step-finish` and `toast` parts also reach here and are not user-visible content,
            // so counting them would inflate a figure that claims to describe attached media.
            if (part?.type === "file") {
                nonText.push({
                    messageId,
                    ...(typeof part.id === "string" ? { partId: part.id } : {}),
                    partType: part.type,
                    ...(typeof part.mime === "string" ? { mime: part.mime } : {}),
                })
            }
        }
        if (replaysEncrypted(message, requestModel)) units.push({ owner: { messageId }, channel: "reasoning", text: "", replayedReasoning: replayedReasoning(message), managed: false })
    }

    return { units, unattributed, nonText, incomplete }
}

/** §2.3 aggregation. Returns raw character sums; valuation under a counter identity is §2.7. */
export function baseColumnChars(units: readonly Unit[]): Readonly<Record<BaseColumn, number>> {
    const totals = emptyBaseColumns()
    for (const unit of units) totals[CHANNEL_COLUMN[unit.channel]] += unit.text.length
    return totals
}

/**
 * §2.4's overlay: an *of-which* over the SAME units, never added to a base column.
 *
 * Prose columns are absent from the return by construction: prose carries no tool-body
 * operation, and a compressed range appears as a `blocks` carrier rather than as managed prose
 * (§3.1's subset invariants).
 */
export function managedOverlayChars(
    units: readonly Unit[],
): Readonly<Record<OverlayColumn, number>> {
    const totals = { tools: 0, regions: 0, blocks: 0 }
    for (const unit of units) {
        if (!unit.managed) continue
        const column = CHANNEL_COLUMN[unit.channel]
        if (!isOverlayColumn(column)) continue
        totals[column] += unit.text.length
    }
    return totals
}

/* ============================================================================================== *
 * VALUATION (2.7) - one declared counter identity per observation
 * ============================================================================================== */

/**
 * 2.7's ordered decision, implemented as an ordered decision.
 *
 * THE WARNING THE SECTION OPENS WITH IS THE WHOLE DESIGN: "Epoch acceptance, request matching and
 * `not provisional` do not by themselves identify a validated counter." A matching GPT reading has
 * an accepted legacy epoch and is not a provisional Anthropic registration, so every one of those
 * three checks passes for it - and it is still a LEGACY count that must be labelled as such.
 * `classifyOrdinaryEpochRelation` classifies continuity, not profile qualification. The controlling
 * facts are descriptor equality and the registry's actual selection, which is why steps 4 and 5
 * exist and why neither can be folded into the checks above them.
 *
 * THE THREE STATES ARE SEPARATELY LABELLED, never collapsed to two. `declared fallback` is a real
 * answer carrying a real count; `unavailable` withholds the number. Reporting a legacy count under
 * a validated label, or substituting zero for an unresolvable one, are the two failures the
 * hard constraints forbid outright.
 *
 * THIS FUNCTION READS STATE AND MUTATES NOTHING. It never rekeys an epoch, never stamps statistics,
 * and never changes what `activeOrdinaryCounter` would return. Note the deliberate divergence from
 * that function: on an unresolvable epoch `activeOrdinaryCounter` THROWS, because ordinary
 * accounting must not proceed on a guess - a diagnostic must not take the process down for a
 * number nobody asked for, so this reports `unavailable` instead. Same evidence, different duty.
 */
export const COUNTER_CAUSE_MAX_CODE_POINTS = 80

export const COUNTER_CAUSES = {
    /** Step 2: a retained modern epoch that this process cannot resolve is NOT silently legacy. */
    epochUnresolvable: "accepted epoch does not resolve to a counter",
    noAcceptedReading: "no accepted reading for this session",
    noCurrentRequest: "no current request to screen against",
    requestMismatch: "current request does not match the accepted reading",
    /** Step 5: a retained modern HOLD over a now-unadmitted registration is not validated. */
    provisionalRegistration: "accepted identity is an unadmitted registration",
    registrySelectionDiffers: "registry does not prefer the retained descriptor",
    /** Step 6: an operation-time failure withholds the number, not the identity. */
    countFailed: "body count failed",
} as const

export type CounterDecision =
    | {
          readonly kind: "validated" | "declared-fallback"
          readonly counter: OrdinaryBodyCounter
          readonly counterId: string
          /**
           * CP-ctx-058 A4/EP-G — the class POLICY behind a class-proxy selection, else `null`.
           *
           * REQUIRED rather than optional, so every construction site answers it. The alternative
           * — an optional field — lets a new decision path omit it and read as "no policy", which
           * is the one wrong answer that looks exactly like the common right one.
           *
           * WHY THE DECISION CARRIES IT AT ALL. `counterId` is the descriptor triple of the engine
           * that counted, and for a GPT class proxy that engine is o200k — the same engine an
           * exact `gpt-6-astra` registration would select. So `counterId` alone cannot tell a
           * reader whether this count rests on exact-model evidence or on a generation-class
           * guess, which is precisely the distinction `declared-fallback` exists to report.
           *
           * RENDERED NOWHERE TODAY — and keeping the field is still right. L4b took the
           * prompt-craft review CP §9 required and ruled for the policy, giving it two readers:
           * `messages/topology-surface.ts` printed `basis: declared fallback (<classProxyId ??
           * counterId>)`, and A4's first-use notice named the proxy in its plain-language
           * sentence. BOTH are gone. L10c deleted the `basis` line on the user's 2026-09-18
           * recipient-action ruling (`topology-surface.ts:97`), and EP-12's reversal withdrew the
           * notice (`accounting/basis-notice.ts:4`). The three amount surfaces — the tool cache,
           * promote, `/icm context` — always took this decision to COUNT and rendered no basis
           * text, so nothing was left behind when the other two went.
           *
           * WHAT IT DOES NOW. It is the machine-readable discriminator on the decision itself:
           * the required field that makes every construction site answer whether this count rests
           * on exact-model evidence or on a generation-class policy, after `counterId` has
           * collapsed both onto the same engine. Its live readers are the conformance suite,
           * which uses it as the registry's own witness that the two admissions stay
           * distinguishable. It is NOT logged — `ordinaryBodyProfileId` is what a debug log
           * carries — and it reaches no agent- or user-facing surface. Keep it because the
           * distinction is real and costs one nullable field: the moment a surface again needs to
           * say WHY a count is a declared fallback, this is the only place that can answer.
           *
           * ⚠ THIS PARAGRAPH HAS NOW GONE STALE TWICE, IN OPPOSITE DIRECTIONS. It said "NOT YET
           * RENDERED" until L8a, nine commits after the render landed, and that stale line was
           * then read as evidence ABOUT the renderer and recorded as such in a landing report — a
           * claim about behaviour verified against a neighbouring artifact instead of against the
           * mechanism. It then said "rendered at both surfaces" through L10c and EP-12's
           * reversal, which removed both. The lesson is not "check harder": a docblock that
           * narrates OTHER files' behaviour will drift every time one of them moves. Correct this
           * line against the mechanism, and prefer describing what THIS field is to describing
           * what someone else does with it.
           */
          readonly classProxyId: string | null
      }
    | { readonly kind: "unavailable"; readonly cause: string }

export function decideObservationCounter(state: SessionState): CounterDecision {
    const registry = state.ordinaryCounters ?? LEGACY_ONLY_REGISTRY
    const legacyId = bodyCounterId(registry.legacy)

    // 1. No epoch: the known registry legacy counter, exactly as `activeOrdinaryCounter` does.
    if (state.ordinaryCounterEpoch === null) {
        // The legacy counter, reached without consulting any policy.
        return {
            kind: "declared-fallback",
            counter: registry.legacy,
            counterId: legacyId,
            classProxyId: null,
        }
    }

    // 2. Resolve the epoch. Absent/malformed/unsupported IN THIS PROCESS is unavailable - never a
    //    substituted legacy count under a retained modern epoch.
    const resolved = resolveEpochBodyCounter(state, state.ordinaryCounterEpoch)
    if (!resolved) return { kind: "unavailable", cause: COUNTER_CAUSES.epochUnresolvable }

    // 3. Screen the accepted reading against the current request.
    const identity = state.ordinaryReadingIdentity
    if (!identity) return { kind: "unavailable", cause: COUNTER_CAUSES.noAcceptedReading }
    if (!state.modelLimitsFor) return { kind: "unavailable", cause: COUNTER_CAUSES.noCurrentRequest }
    if (!requestMatchesOrdinaryReading(state.modelLimitsFor, identity)) {
        return { kind: "unavailable", cause: COUNTER_CAUSES.requestMismatch }
    }

    // 4. The registry's legacy descriptor is a DECLARED FALLBACK, not a validated profile. This is
    //    the matched-GPT route: everything above passed, and the answer is still legacy.
    const resolvedId = bodyCounterId(resolved)
    if (resolvedId === legacyId) {
        // A retained epoch whose descriptor IS the legacy one. Reached without a policy, and
        // deliberately without asking the registry what it would prefer today.
        return {
            kind: "declared-fallback",
            counter: resolved,
            counterId: resolvedId,
            classProxyId: null,
        }
    }

    // 5. A nonlegacy descriptor must be BOTH admitted AND the registry's actual preference.
    //
    //    BOTH determinations come from THIS registry's route-first resolution — never from the
    //    global registration tables. Asking a global table whether the reported `apiModelId` is
    //    admitted overrules the route that already qualified itself: the same route, executable and
    //    admission then returned `validated` or `unavailable` purely according to which API name
    //    the provider happened to echo. The registry is the only thing that knows which
    //    association was actually used, so it is the only thing that may refuse it.
    //
    //    The two causes stay distinct, and the discriminant is closed rather than prose: a model
    //    this registry knows and declines to admit is a different diagnosis from a registry that
    //    simply prefers some other profile than the retained descriptor.
    const selection = registry.selectPreferred(identity)
    if (selection.fallbackCause === "registered-not-admitted") {
        return { kind: "unavailable", cause: COUNTER_CAUSES.provisionalRegistration }
    }
    if (bodyCounterId(selection.counter) !== resolvedId) {
        return { kind: "unavailable", cause: COUNTER_CAUSES.registrySelectionDiffers }
    }

    // 6. CP-ctx-058 EP-G: admission decides the LABEL, and only among the three that already
    //    exist. An unconfirmed class proxy produced this value, so it is a declared fallback —
    //    `validated` would assert the exact-model qualification a class proxy has not earned.
    //
    //    A4/EP-G ADDS THE POLICY IDENTITY, and only this branch can supply it. Step 5 has already
    //    established that `selection.counter` IS `resolved`, so the selection genuinely describes
    //    the engine this decision hands back — which is what makes its `classProxyId` a fact about
    //    this count rather than about some other selection the registry might make.
    //
    //    The two branches state their invariants rather than sharing one expression: a `validated`
    //    decision carrying a proxy policy would be a contradiction, so it is written as `null`
    //    instead of passing `selection.classProxyId` through and trusting it to be null there.
    return selection.admission === "class-proxy"
        ? {
              kind: "declared-fallback",
              counter: resolved,
              counterId: resolvedId,
              classProxyId: selection.classProxyId,
          }
        : { kind: "validated", counter: resolved, counterId: resolvedId, classProxyId: null }
}

export type ValuedCensus =
    | {
          readonly kind: "valued"
          readonly counterState: "validated" | "declared-fallback"
          readonly counterId: string
          readonly columns: Readonly<Record<BaseColumn, number>>
          readonly overlay: Readonly<Record<OverlayColumn, number>>
      }
    | { readonly kind: "unavailable"; readonly cause: string }

/**
 * Value a completed census under one declared counter identity.
 *
 * TWO GATES, IN ORDER. A non-empty `incomplete` withholds the numbers before any counting happens:
 * 2.6 forbids totalling a visited prefix, and no counter identity makes an unbounded gap bounded.
 * Only then does the counter decision apply.
 *
 * A COUNTING FAILURE WITHHOLDS THE NUMBER, NOT THE PROCESS. `countBody` throws
 * `OrdinaryAccountingError` by design, because ordinary accounting must fail loudly. A diagnostic
 * has the opposite duty - "Diagnostic unavailability never fails transport" - so the throw is
 * caught here and converted, leaving the selected identity and every accounting field untouched.
 *
 * AUDIT C2 - THE SCOPE OF THAT CONVERSION IS A DESIGN CHOICE, AND THE TWO GOVERNING TEXTS DISAGREE.
 * Recorded here rather than resolved, because resolving it silently would be the worse error.
 *
 *   2.6 (CP line 247): "A numeric aggregate is valid iff its constituent membership is known and
 *   every unit it purports to total has a count. This applies to band cells, row totals, channel
 *   totals and both overlays. A count failure in an unrelated, known-excluded unit does not poison
 *   a smaller valid aggregate."
 *
 *   2.7 (CP line 278): "Any operation-time counting failure makes that numeric observation
 *   unavailable, without changing its selected identity or any accounting state."
 *
 * WHAT THE CODE DOES: the `try` wraps the WHOLE loop, so one unit's failure discards all four
 * columns and both overlays - 2.7's global reading.
 *
 * WHY 2.6 POINTS THE OTHER WAY: `CHANNEL_COLUMN` maps every unit to exactly ONE column, so the
 * columns are sums over disjoint sets. A failing `tool-result` unit is therefore precisely
 * "unrelated, known-excluded" with respect to `text`, which still holds a count for every unit IT
 * purports to total. Under 2.6 that smaller aggregate survives; here it does not.
 *
 * WHY THIS IS A DESIGN CHANGE RATHER THAN A REPAIR, and so was not taken here:
 *   - `ValuedCensus` cannot express it. It is `valued` with a complete `Record<BaseColumn, number>`
 *     or `unavailable` outright; per-column availability needs a different value type, which
 *     changes every consumer of `columns` and `overlay`.
 *   - The SURFACE could carry it - 2.6 supplies the vocabulary ("A known partial can be shown only
 *     as `partial`, never as the total") and `TopologyCell` already has a `partial` kind - so the
 *     gap is in the value type, not the renderer. That makes the change tractable, not trivial.
 *   - It is model-visible. A count failure would begin rendering `partial` cells beside real
 *     figures where today the block renders `unavailable`, and CP-047's model-visible text is
 *     user-approved. Changing what an agent reads is not an implementation detail.
 *
 * 2.7's sentence is ALSO not obviously a granularity claim: its subject is step 6 of the counter
 * decision and its operative half is "without changing its selected identity or any accounting
 * state" - isolation from accounting, which is a different question from how much of the
 * observation a single failure withholds. Read that way the texts are reconcilable and 2.6, being
 * the specific rule about aggregates, would govern. Read literally they conflict. Either way the
 * decision belongs to whoever owns the CP text, not to this function's implementer.
 *
 * The current contract is PINNED by "AUDIT C2: one unit's failure discards ALL columns" in
 * `tests/cp047-census-valuation.test.ts`, which should be the first test to go red if this is
 * decided the other way.
 */
export function valueCensus(
    census: CensusComposition,
    decision: CounterDecision,
    incompleteCause = "census walk incomplete",
): ValuedCensus {
    if (census.incomplete.length > 0) {
        return { kind: "unavailable", cause: incompleteCause }
    }
    if (decision.kind === "unavailable") {
        return { kind: "unavailable", cause: decision.cause }
    }

    const columns = emptyBaseColumns()
    const overlay = { tools: 0, regions: 0, blocks: 0 }
    try {
        for (const unit of census.units) {
            const value = valueObservedUnit(unit, decision)
            const column = CHANNEL_COLUMN[unit.channel]
            columns[column] += value
            if (unit.managed && isOverlayColumn(column)) overlay[column] += value
        }
    } catch {
        return { kind: "unavailable", cause: COUNTER_CAUSES.countFailed }
    }

    return {
        kind: "valued",
        counterState: decision.kind,
        counterId: decision.counterId,
        columns,
        overlay,
    }
}
