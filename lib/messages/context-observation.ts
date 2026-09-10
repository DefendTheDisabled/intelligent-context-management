/**
 * ICM context observation (CP-ctx-047 §2).
 *
 * This module is the home for the observation adapter: the read-only census of the presented
 * transcript that §2 specifies. It is being filled in stages. TODAY IT HOLDS ONE THING - the
 * `fixed` tier of §2.6 - and it says so rather than implying a census that is not here yet.
 *
 * THE `fixed` TIER, AND WHY IT IS SHARED RATHER THAN COPIED (D-8).
 *
 * `fixed` is the mass OUTSIDE the observed message array: the system prompt and the provider/tool
 * definitions. It cannot be walked, because it never appears in the array. It is instead derived
 * from the one request that measured it - the session's first - as:
 *
 *     fixed = (first provider reading's full input side) - (local count of the first user message)
 *
 * The first request's input side is the fixed tier plus the first real user message and nothing
 * else, so the subtraction isolates the tier. Its only error is the counter's basis difference on
 * that one user message: bounded, and small against a tier of tens of thousands of tokens.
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
 * NEVER A CLAMPED ZERO. The shipped `/icm context` form ends in `Math.max(0, ...)`, so a
 * derivation that cannot be made reports `0` - a number, indistinguishable from a genuinely empty
 * tier, presented as knowledge. §2.6 replaces that with an explicit `unavailable (<cause>)`: the
 * degenerate cases are real (native compaction can remove either endpoint from the stored array),
 * and a map of the window is better honest about a gap than confidently wrong about its size.
 */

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
}): FixedTierValue {
    const { firstReadingInputSide, firstUserTokens } = input
    if (firstReadingInputSide === null) {
        return { kind: "unavailable", cause: FIXED_TIER_CAUSES.noReading }
    }
    if (firstUserTokens === null) {
        return { kind: "unavailable", cause: FIXED_TIER_CAUSES.noFirstUserMessage }
    }
    const tokens = firstReadingInputSide - firstUserTokens
    if (tokens <= 0) {
        return { kind: "unavailable", cause: FIXED_TIER_CAUSES.notPositive }
    }
    return { kind: "available", tokens }
}
