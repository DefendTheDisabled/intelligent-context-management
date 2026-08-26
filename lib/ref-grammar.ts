/**
 * CP-040 §3.2 / §3.2.1 — THE ref grammar, single-homed in a dependency-free module.
 *
 * WHY A SEPARATE MODULE, AND WHY IT MUST IMPORT NOTHING. `lib/message-ids.ts` already imports
 * `generateStableId` / `isVisibleHostUserMessage` from `lib/messages/utils.ts`, so the helpers in
 * `utils.ts` cannot import the grammar back out of `message-ids.ts` — that is a cycle. Before this
 * module the two files therefore carried DIFFERENT, independently-drifted productions for the same
 * object: allocation and tag-stripping were strictly `msg\d{4}`, while the promotion and
 * compound-ref helpers were `msg\d{4,5}`. Neither was right, and the mismatch is what
 * CP-040 §3.2.1 means by "put every site on one predicate". This module is that predicate; it
 * imports nothing so that every site can import it.
 *
 * TWO INDEPENDENT PRODUCTIONS LIVE HERE, and conflating them is the error this file exists to
 * prevent:
 *
 *   1. the MESSAGE component, `msgNNNN` — an ICM-allocated session-local label; and
 *   2. the compound-ref FRAGMENT, which is a DISJUNCTION of two alternatives (§3.2) — a minted
 *      CallID fragment, or an exposed region tag naming an interior of a message's body.
 */

/* ------------------------------------------------------------------------------------------ *
 * 1. The message component
 * ------------------------------------------------------------------------------------------ */

/**
 * The MINIMUM zero-padded width, not a fixed one (§3.2.1). Four digits carry `msg0000`-`msg9999`;
 * a session that allocates past that widens to five at 10000, six at 100000, and so on. Widening
 * happens ONLY ON CROSSING and no already-allocated ref is renumbered, so a long session carries
 * MIXED WIDTHS — that is correct and must not be "normalized". Byte-stability is what makes it
 * safe: a ref whose tag is already embedded in cached request text keeps its bytes for the life of
 * the alias-map epoch. (The epoch ends at native compaction, which resets `messageRefs` wholesale
 * and re-derives every tag on the far side — `lib/state/utils.ts`.)
 */
export const MESSAGE_REF_MIN_WIDTH = 4

export const MESSAGE_REF_MIN_INDEX = 0

/**
 * Four-or-more digits. The grammar alone ADMITS non-canonical spellings — `msg00042` matches it as
 * readily as `msg0042` — which is why `parseMessageRef` gates on the round-trip below rather than
 * on this regex alone.
 */
const MESSAGE_REF_REGEX = /^msg(\d{4,})$/

/**
 * The message-component production as a pattern SOURCE, for callers that must embed it in a larger
 * regex (the `<icm-id>` tag strippers). Exported as a string rather than as a shared RegExp object
 * on purpose: a `/g` regex carries mutable `lastIndex`, so one shared instance across modules would
 * couple their scan state. Each caller builds its own.
 */
export const MESSAGE_REF_PATTERN_SOURCE = "msg\\d{4,}"

/**
 * Render an index as its canonical ref.
 *
 * The bound is `Number.isSafeInteger`, NOT a capacity limit (§3.2.1): `nextRef` is a `number`, so
 * the scheme is unbounded IN PRACTICE and bounded in principle at 2^53 — a ceiling no real session
 * reaches. The guard is a correctness backstop that keeps a corrupted or overflowed index from
 * silently rendering as `msg1e+21`; migrating to `bigint` would buy nothing.
 */
export function formatMessageRef(index: number): string {
    if (!Number.isSafeInteger(index) || index < MESSAGE_REF_MIN_INDEX) {
        throw new Error(
            `Message ID index out of bounds: ${index}. Supported range is ${MESSAGE_REF_MIN_INDEX}-${Number.MAX_SAFE_INTEGER}.`,
        )
    }
    return `msg${index.toString().padStart(MESSAGE_REF_MIN_WIDTH, "0")}`
}

/**
 * STRICT: is this string EXACTLY a canonical message ref — no trimming, no case folding?
 *
 * CANONICAL FORM IS DEFINED BY ROUND-TRIP, and this is load-bearing rather than fastidious
 * (§3.2.1). Once the width is variable, a naive `^msg(\d{4,})$` accepts `msg00042` AND `msg0042`,
 * giving one index two spellings and one message two refs. The rule is: a ref is canonical iff
 * `formatMessageRef(parse(ref)) === ref`. A non-canonical ref is REJECTED rather than normalized,
 * so a malformed agent-supplied ref fails visibly instead of silently resolving to a message the
 * agent did not name.
 */
export function isCanonicalMessageRef(ref: string): boolean {
    const match = ref.match(MESSAGE_REF_REGEX)
    if (!match) {
        return false
    }
    const index = Number.parseInt(match[1], 10)
    if (!Number.isSafeInteger(index) || index < MESSAGE_REF_MIN_INDEX) {
        return false
    }
    return formatMessageRef(index) === ref
}

/**
 * TOLERANT: parse a message ref to its index, or null.
 *
 * The `trim().toLowerCase()` is a LONG-STANDING ACCOMMODATION for agent-typed compress boundaries
 * (`parseBoundaryId`), preserved here deliberately. It is a case/whitespace tolerance only — it
 * never rescues a non-canonical spelling, because the round-trip is still checked against the
 * normalized form. The strict predicate above is what the ref HELPERS use, so the two surfaces
 * keep their existing, different tolerances while sharing one production.
 */
export function parseMessageRef(ref: string): number | null {
    const normalized = ref.trim().toLowerCase()
    return isCanonicalMessageRef(normalized) ? Number.parseInt(normalized.slice(3), 10) : null
}

/** Is this string a message-level ref? Strict, matching the helper surface it replaces. */
export function isMessageRef(ref: string): boolean {
    return isCanonicalMessageRef(ref)
}

/* ------------------------------------------------------------------------------------------ *
 * 2. The compound-ref fragment — one production, two disjoint alternatives (§3.2)
 * ------------------------------------------------------------------------------------------ */

/**
 * Alternative 1 — a minted CallID fragment. `extractFragment` produces six characters, or eight on
 * a same-message collision, always from `[a-zA-Z0-9]`.
 */
const CALL_ID_FRAGMENT_REGEX = /^[a-zA-Z0-9]{6,8}$/

/**
 * Alternative 2 — an exposed region tag: the host's own body-element name, typed by the agent
 * exactly as it reads it out of the message (`task_result`, `task_error`).
 *
 * AT LEAST ONE UNDERSCORE IS REQUIRED, and that is the whole disjointness mechanism rather than a
 * naming preference. `_` lies outside `[a-zA-Z0-9]`, so an underscore-bearing tag can never satisfy
 * alternative 1 — disjointness holds BY CONSTRUCTION, on the character class alone, independently
 * of length.
 *
 * A LOOSER PRODUCTION IS THE ERROR THIS SHAPE PREVENTS, and it is not hypothetical: a plain
 * `^[a-z][a-z0-9_]*$` was written first and the existing suite caught it immediately. Every
 * malformed CallID fragment that current source correctly REJECTS — `msg0005-abc` (below the
 * six-character floor), `msg0005-abcdefghi` (above the eight-character ceiling) — is a lowercase
 * word, so a permissive alternative 2 silently re-admits all of them as "region tags". That is
 * exactly the "loosen the class into one range" failure: the widening would have quietly repealed
 * the CallID production's bounds.
 */
const REGION_TAG_REGEX = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/

export type CompoundRefFragmentKind = "call-id" | "region"

/**
 * Which alternative does this fragment belong to, if either?
 *
 * The two alternatives are disjoint on the character class, so order cannot change any verdict —
 * but CallID is tested FIRST anyway, so that if a future alternative 2 were ever relaxed, an
 * existing CallID-shaped fragment would keep its current meaning rather than silently acquiring a
 * new one.
 *
 * `msg0042-result` therefore stays an ordinary CallID-shaped ref that resolves to nothing, and
 * `msg0042-summary` likewise (§10.4): neither is a region ref, and neither is an error — they are
 * unresolved refs, which is the boundary the narrowing draws.
 *
 * The residual risk this cannot close is stated at `exposedRegionTagCollides` below: it is a
 * property of the EXPOSED SET, not of the productions, and so is checked rather than assumed.
 */
export function classifyCompoundRefFragment(fragment: string): CompoundRefFragmentKind | null {
    if (CALL_ID_FRAGMENT_REGEX.test(fragment)) return "call-id"
    if (REGION_TAG_REGEX.test(fragment)) return "region"
    return null
}

/**
 * The normative constraint of §3.2, as an executable check rather than a comment.
 *
 * > An exposed region tag MUST NOT match `^[a-zA-Z0-9]{6,8}$`.
 *
 * Every tag today's envelope can carry fails the CallID production on TWO independent counts —
 * length (`task_result` 11, `task_error` 10, both past the ceiling of 8) and character class (`_`
 * is outside `[a-zA-Z0-9]`). But that is a fact about today's NAMES, not about the productions:
 * `summary` is seven bare alphanumerics and would be a well-formed CallID fragment. Assert over
 * the exposed set rather than assuming the coincidence holds for whatever is exposed next.
 */
export function exposedRegionTagCollides(tag: string): boolean {
    return CALL_ID_FRAGMENT_REGEX.test(tag)
}

/** Every member of an exposed region-tag set is a well-formed, non-colliding region tag. */
export function exposedRegionTagsAreWellFormed(tags: readonly string[]): boolean {
    return tags.every((tag) => !exposedRegionTagCollides(tag) && REGION_TAG_REGEX.test(tag))
}

/**
 * Parse a compound ref into its message component and its fragment.
 *
 * The message component is validated through the CANONICAL grammar above (§3.2) — not through a
 * separate, broader `msg\d{4,5}` check, which is what this file replaces.
 */
export function parseCompoundRef(ref: string): { messageRef: string; fragment: string } | null {
    const hyphen = ref.indexOf("-")
    if (hyphen <= 0) return null
    const messageRef = ref.slice(0, hyphen)
    const fragment = ref.slice(hyphen + 1)
    if (!isCanonicalMessageRef(messageRef)) return null
    if (classifyCompoundRefFragment(fragment) === null) return null
    return { messageRef, fragment }
}

/** Is this string a well-formed compound ref? Delegates so there is one rule. */
export function isCompoundRef(ref: string): boolean {
    return parseCompoundRef(ref) !== null
}
