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
 * Reference productions are distinct:
 *
 *   1. the MESSAGE component, `msgNNNN` — an ICM-allocated session-local label; and
 *   2. the compound-ref FRAGMENT, which is a DISJUNCTION of two alternatives (§3.2) — a minted
 *      CallID fragment, or an exposed region tag naming an interior of a message's body; and
 *   3. the compressed-block ref, `bN` — not part of the message or compound-ref namespace.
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
 * Alternative 1 — a minted CallID fragment: at least six characters from `[a-zA-Z0-9]`, with NO
 * UPPER BOUND (CP-ctx-047 §7 item 16, D-11).
 *
 * THE CEILING'S RETIREMENT REMOVED ONE OF THE TWO DISJOINTNESS ARGUMENTS, and saying so is the
 * point of this note. The old `{6,8}` made every exposed region tag fail alternative 1 on TWO
 * independent counts — length (`task_result` is eleven, past the ceiling of eight) and character
 * class (`_` is outside `[a-zA-Z0-9]`). Only the character class survives. That is sufficient, and
 * it was always the load-bearing count (see the note on `REGION_TAG_REGEX` below, which argued
 * disjointness "on the character class alone, independently of length" before the ceiling went) —
 * but a reader who remembers the two-count argument must know that half of it is now repealed
 * rather than merely unmentioned.
 *
 * WHAT THE WIDENING ADMITS THAT THE CEILING REJECTED: a bare-alphanumeric string longer than eight
 * — `abcdefghi`, `toolongfragment` — is now a well-formed CallID fragment. It resolves to nothing
 * unless some output's CallID actually carries it as a prefix, which is the same "well-formed and
 * unresolved" boundary `msg0042-summary` already sat on. The floor is unchanged and still bites:
 * `abc` is rejected.
 */
const CALL_ID_FRAGMENT_REGEX = /^[a-zA-Z0-9]{6,}$/

/**
 * The minimum fragment length, shared by the grammar above and the mint/resolve rule below (D-11).
 *
 * ONE CONSTANT, because these are one number. The grammar's floor and the mint's floor drifting
 * apart would mint refs the parser rejects — which is exactly the failure the retired rule had in
 * the other direction, minting eight-character refs while the parser capped at eight and a longer
 * canonical ref would have been minted and then rejected.
 */
export const CALL_ID_FRAGMENT_MIN_LENGTH = 6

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
 * > An exposed region tag MUST NOT match the CallID-fragment production.
 *
 * THE PRODUCTION IS NAMED, NOT RESTATED (D-11). This docblock previously spelled it out as
 * `^[a-zA-Z0-9]{6,8}$`, and that literal went stale the moment the ceiling was removed — a prose
 * copy is a second definition that cannot be kept honest. `CALL_ID_FRAGMENT_REGEX` above is the
 * one definition; this check reads it.
 *
 * D-11 ALSO REPEALED THE LENGTH ARGUMENT. The retired text reasoned that every exposed tag fails
 * on TWO independent counts — length (`task_result` 11, `task_error` 10, both past the ceiling of
 * 8) and character class. With six-or-more there is no ceiling, so LENGTH NO LONGER SEPARATES
 * THEM; the character class does it alone, and does it at any length because `_` is outside
 * `[a-zA-Z0-9]`. The widening makes this check BIND MORE, not less: a bare-alphanumeric tag of
 * any length at or above the floor now collides, where nine characters once slipped past.
 *
 * That is still a fact about the PRODUCTIONS, not about today's NAMES: `summary` is seven bare
 * alphanumerics and would be a well-formed CallID fragment. Assert over the exposed set rather
 * than assuming the coincidence holds for whatever is exposed next.
 */
export function exposedRegionTagCollides(tag: string): boolean {
    return CALL_ID_FRAGMENT_REGEX.test(tag)
}

/** Every member of an exposed region-tag set is a well-formed, non-colliding region tag. */
export function exposedRegionTagsAreWellFormed(tags: readonly string[]): boolean {
    return tags.every((tag) => !exposedRegionTagCollides(tag) && REGION_TAG_REGEX.test(tag))
}

/* ------------------------------------------------------------------------------------------ *
 * 2b. The fragment RULE — one mint, one resolver (D-11)
 * ------------------------------------------------------------------------------------------ */

/**
 * Provider prefixes stripped before a fragment is computed. Extending this list is the documented
 * response to a provider whose IDs share long common prefixes (D-11's "what would reverse it"):
 * extend the stripped-prefix list, never the rule.
 */
const CALL_ID_PREFIXES = ["toolu_", "call_"] as const

/** The prefix-stripped CallID. Returns the input unchanged when no known prefix applies. */
export function stripCallIdPrefix(callID: string): string {
    for (const prefix of CALL_ID_PREFIXES) {
        if (callID.startsWith(prefix)) return callID.slice(prefix.length)
    }
    return callID
}

/**
 * THE MINT (D-11): a tool output's displayed fragment is the shortest prefix of at least six
 * characters of its prefix-stripped CallID that is unique among the message's outputs.
 *
 * WHY THIS REPLACED THREE RULES. The shipped chain was `first six after the prefix`, else `the LAST
 * six`, then `eight on a same-message collision` — three rules for one thing, reading as a fallback
 * sequence. Worse, its two minting sites DISAGREED: admission gave the first collider six and the
 * second eight, while message-wide promotion gave both eight, so the same output could carry
 * different refs depending on which path minted it. And the collision re-mint stopped at eight: two
 * outputs sharing eight characters silently overwrote one another's binding.
 *
 * `siblingCallIDs` IS THE WHOLE MESSAGE'S OUTPUTS, NOT A FILTERED SUBSET, and that is what makes
 * the ref "a pure function of its message's CallIDs" (§4.2). The retired sites each scoped
 * uniqueness to their own working set — admission to what it had admitted so far, promotion to the
 * parts it deemed promotable — so the same output's ref depended on which outputs its caller
 * happened to be looking at. Pass every tool part's CallID and every surface computes the same
 * answer with no issuance record and no round-trip collision check.
 *
 * ORDER-INDEPENDENT AND TOTAL. The result depends on the SET of siblings, never on their order or
 * on which one is minted first. Two degenerate cases are handled rather than excluded:
 *
 *  - A stripped ID shorter than six characters has no six-character prefix; it mints as itself.
 *  - When one stripped ID is a prefix of another (`task_result` inside `task_resultX`), NO prefix
 *    of the shorter is unique. It mints as its full stripped form, which is still distinct from the
 *    longer one. `resolveCallIdFragment` matches exact stripped IDs BEFORE prefixes precisely so
 *    this fragment resolves to the output that minted it rather than reading as an ambiguous prefix.
 *
 * The one case that cannot be rescued is two DIFFERENT raw CallIDs with identical stripped forms
 * (`toolu_abc123` beside `call_abc123` — two providers inside one message). Both mint the same
 * fragment and the resolver reports the ambiguity as unresolvable. That is fail-closed and
 * truthful, and strictly better than the retired rule's silent overwrite.
 */
export function mintCallIdFragment(callID: string, siblingCallIDs: readonly string[]): string {
    const stripped = stripCallIdPrefix(callID)
    const others: string[] = []
    for (const sibling of siblingCallIDs) {
        if (sibling === callID) continue
        others.push(stripCallIdPrefix(sibling))
    }
    for (let length = CALL_ID_FRAGMENT_MIN_LENGTH; length < stripped.length; length++) {
        const candidate = stripped.slice(0, length)
        if (!others.some((other) => other.startsWith(candidate))) return candidate
    }
    return stripped
}

/**
 * THE RESOLVER (D-11): any unique prefix of at least six characters — of the stripped OR of the raw
 * CallID — names the output. Returns the CallID, or null when the fragment matches no sibling or
 * more than one.
 *
 * TOLERANCE IS THE POINT. The prompt can teach "six, or more where six would repeat" and never a
 * canonical length, because an agent that writes seven where seven suffices, or eight, names the
 * same output. The retired resolution sites instead RECOMPUTED the mint at whatever length the
 * agent typed and compared for equality — which happened to work for prefixed IDs and silently
 * failed for unprefixed ones, where the retired mint took a SUFFIX: the six- and seven-character
 * forms of one CallID were different strings, so typing seven characters of a ref displayed at six
 * resolved to nothing.
 *
 * THE RAW DOMAIN IS ACCEPTED TOO, so an agent reading `toolu_01NFqK…` out of its own transcript and
 * typing what it sees is not punished for including the prefix.
 *
 * EXACT BEFORE PREFIX, in both domains, for the degenerate case documented on the mint: when one
 * stripped ID is a prefix of another, the shorter mints as its full stripped form, and only an
 * exact-match-first resolver returns the output that minted it instead of rejecting it as ambiguous.
 */
/**
 * CP-ctx-061 §3.1 — the SAME scan, reporting WHY it failed.
 *
 * `resolveCallIdFragment` collapses "no sibling matched" and "several matched" into one `null`,
 * which is enough for a caller that only needs an identity and wrong for a caller that must tell
 * an agent what to do next: a no-match calls for checking the ref, an ambiguity calls for typing
 * more CallID characters. The two attempts below already MATERIALIZE their hit set, so the count
 * is a projection of work the matcher does anyway — not a second matching algorithm, which this
 * module deliberately does not acquire.
 */
export type CallIdFragmentResolution =
    | { kind: "resolved"; callID: string }
    | { kind: "ambiguous"; candidateCount: number }
    | { kind: "not-found" }

const FRAGMENT_NOT_FOUND: CallIdFragmentResolution = { kind: "not-found" }

/**
 * THE DETAILED RESOLVER. Precedence is byte-identical to the string-or-null projection below:
 * exact-stripped, exact-raw, prefix-stripped, prefix-raw, and the FIRST attempt with any hit at
 * all decides — a two-hit exact match is `ambiguous` and never falls through to a prefix attempt
 * that might have found one.
 *
 * THE FLOOR BOUNDS PREFIXES, NOT IDENTITIES. A prefix shorter than six characters cannot name
 * anything and reports `not-found`. An EXACT match below the floor still resolves, because the mint
 * produces exactly that fragment for a stripped ID shorter than six characters ("it mints as
 * itself"); refusing it would publish a ref that can never reach the output that minted it. The
 * empty fragment names nothing.
 *
 * A RAW EXACT HIT CAN CAPTURE ANOTHER SIBLING'S MINT - the one exception to "first hit decides".
 * The mint works on stripped forms, and exact-raw runs before prefix-stripped. So when one sibling's
 * stripped form begins with a strippable prefix (`call_call_abcdef111`, minting `call_abcdef`
 * beside `call_call_abcdeg222`) and another sibling's whole raw CallID is that fragment
 * (`call_abcdef`), the fragment reads as both, and the raw reading used to win silently: the
 * minted ref named the wrong output. When exact-raw decides and a stripped prefix also names a
 * DIFFERENT sibling, the fragment is `ambiguous`, so every reading by identity refuses rather than
 * picks.
 * - This needs a doubly-prefixed CallID: if the raw winner had no strippable prefix, exact-stripped
 *   would have found it first.
 * - It refuses any fragment in that position, not only a published mint. A typed raw `call_abcdef`
 *   beside `call_call_abcdef111` is two-readable too.
 * - Promotion refuses it before reading the admission map, even for a ref the map holds. When one
 *   sibling minted the fragment, it names the longer ref that reaches that output
 *   (`unambiguousFragment`).
 */
export function resolveCallIdFragmentDetailed(
    fragment: string,
    siblingCallIDs: readonly string[],
): CallIdFragmentResolution {
    if (fragment.length === 0) return FRAGMENT_NOT_FOUND
    const prefixesAllowed = fragment.length >= CALL_ID_FRAGMENT_MIN_LENGTH
    const attempt = (
        project: (id: string) => string,
        matches: (projected: string) => boolean,
    ): CallIdFragmentResolution | undefined => {
        const hits = siblingCallIDs.filter((id) => matches(project(id)))
        if (hits.length === 1) return { kind: "resolved", callID: hits[0] }
        if (hits.length > 1) return { kind: "ambiguous", candidateCount: hits.length }
        return undefined
    }
    const exact = (projected: string): boolean => projected === fragment
    const prefix = (projected: string): boolean => projected.startsWith(fragment)
    const uncaptured = (hit: CallIdFragmentResolution | undefined): CallIdFragmentResolution | undefined => {
        if (hit?.kind !== "resolved" || !prefixesAllowed) return hit
        const competing = siblingCallIDs.filter((id) => id !== hit.callID && prefix(stripCallIdPrefix(id)))
        return competing.length === 0 ? hit : { kind: "ambiguous", candidateCount: competing.length + 1 }
    }
    for (const run of [
        () => attempt(stripCallIdPrefix, exact),
        () => uncaptured(attempt((id) => id, exact)),
        ...(prefixesAllowed
            ? [() => attempt(stripCallIdPrefix, prefix), () => attempt((id) => id, prefix)]
            : []),
    ]) {
        const hit = run()
        if (hit !== undefined) return hit
    }
    return FRAGMENT_NOT_FOUND
}

/**
 * The string-or-null PROJECTION of the detailed resolver, retained because most callers want an
 * identity and nothing else. One matcher, two views: this cannot drift from the detail above.
 */
export function resolveCallIdFragment(
    fragment: string,
    siblingCallIDs: readonly string[],
): string | null {
    const resolution = resolveCallIdFragmentDetailed(fragment, siblingCallIDs)
    return resolution.kind === "resolved" ? resolution.callID : null
}

/**
 * The shortest fragment, at or past `callID`'s mint, that the resolver hands to `callID` alone; the
 * whole raw CallID when no stripped prefix does; null when neither does.
 * - A nonempty mint with a single minter fails the test only by an exact-raw capture, and this is
 *   the longer ref a refusal of it can name.
 * - Identical stripped twins, and an empty stripped ID, reach the raw-CallID step instead.
 * It is a search with the one resolver as its oracle, not a second matching rule.
 */
export function unambiguousFragment(callID: string, siblingCallIDs: readonly string[]): string | null {
    const stripped = stripCallIdPrefix(callID)
    for (let length = mintCallIdFragment(callID, siblingCallIDs).length; length <= stripped.length; length++) {
        const candidate = stripped.slice(0, length)
        if (resolveCallIdFragment(candidate, siblingCallIDs) === callID) return candidate
    }
    return resolveCallIdFragment(callID, siblingCallIDs) === callID ? callID : null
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

/* ------------------------------------------------------------------------------------------ *
 * 3. Compressed-block refs (CP-033 §4.1)
 * ------------------------------------------------------------------------------------------ */

/** Shape only: dispatch already distinguishes a block-shaped but unusable ID from other refs. */
export function isBlockRef(ref: string): boolean {
    return /^b[1-9]\d*$/.test(ref)
}

/**
 * Parse exactly `bN`, with a positive safe integer and no leading zeros. Each block has one
 * displayed identity, not aliases (as with CP-040 message refs). The shape check alone admits
 * integers that would round and could not identify the block written by the caller.
 */
export function parseBlockRef(ref: string): number | null {
    if (!isBlockRef(ref)) return null
    const id = Number(ref.slice(1))
    return Number.isSafeInteger(id) ? id : null
}
