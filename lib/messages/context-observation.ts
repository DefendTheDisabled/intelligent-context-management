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

/* ============================================================================================== *
 * THE UNIT CENSUS (§2.2-§2.4) - the composition half
 * ============================================================================================== */

/** §2.2's channel set. `prose` includes reasoning; the split is by OWNER PART, not by topic. */
export type UnitChannel =
    | "prose"
    | "tool-input"
    | "tool-input-framing"
    | "tool-result"
    | "tool-error"
    | "callback-envelope"
    | "callback-region"
    | "block-carrier"

/** §2.3's base columns. Named for the CONTAINER, not the direction (`tools` counts input too). */
export type BaseColumn = "text" | "tools" | "regions" | "blocks"

const CHANNEL_COLUMN: Readonly<Record<UnitChannel, BaseColumn>> = {
    prose: "text",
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
    /** §2.4: true iff THIS unit's current presented content is the product of a recorded ICM
     *  transformation OF THAT SAME UNIT. Never inherited from a sibling. */
    readonly managed: boolean
    /** For `tool-input` value units: the top-level member whose serialized value this is. */
    readonly inputKey?: string
}

/** Text that was observed but could not be attributed. Disclosed separately, never folded (§2.6). */
export interface UnattributedSpan {
    readonly messageId: string
    readonly partId?: string
    readonly cause: string
    readonly chars: number
}

export interface CensusComposition {
    readonly units: readonly Unit[]
    readonly unattributed: readonly UnattributedSpan[]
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
 * transformations: `journal-body` is an extract-distill replacement, `journal-prune` a prune, and
 * `journal-part-removed` a whole-part removal. `legacy-opaque-question` is managed only when its
 * INPUT was actually scrubbed, which is why it is decided per channel below rather than per
 * occurrence.
 *
 * Whole-part removal is deliberately absent from the result-side answer: §2.4 says such a part has
 * NO current units at all, so the walk never reaches this function for it.
 */
function resultChannelManaged(active: ActiveOutput | undefined): boolean {
    if (!active) return false
    switch (active.kind) {
        case "journal-body":
        case "journal-prune":
            return true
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
 * Which top-level input member a recorded transformation actually replaced, if any.
 *
 * §2.2 is explicit that an input transformation "marks only the value units it actually replaces",
 * so question pruning's changed `questions` value must NOT drag untouched keys, punctuation or
 * other values into the overlay. Returning a single key rather than a boolean is what keeps that
 * true at the unit level.
 */
function managedInputKey(active: ActiveOutput | undefined): string | null {
    if (!active) return null
    if (active.kind === "legacy-opaque-question" && active.questionInput === "scrubbed") {
        return "questions"
    }
    return null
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
export function censusComposition(input: {
    readonly messages: readonly WithParts[]
    readonly activeTable?: ActiveRepresentationTable
}): CensusComposition {
    const units: Unit[] = []
    const unattributed: UnattributedSpan[] = []
    const { messages, activeTable } = input

    for (const message of messages) {
        const messageId = message?.info?.id
        if (!messageId) continue
        const parts = Array.isArray(message.parts) ? message.parts : []

        for (const part of parts as any[]) {
            const partId: string | undefined = part?.id
            const owner = (extra?: Partial<UnitOwner>): UnitOwner => ({
                messageId,
                partId,
                ...extra,
            })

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
                    const scrubbedKey = managedInputKey(active)
                    for (const span of spans) {
                        units.push({
                            owner: owner({ callId }),
                            channel: span.kind === "value" ? "tool-input" : "tool-input-framing",
                            text: span.text,
                            managed: span.kind === "value" && span.key === scrubbedKey,
                            inputKey: span.key,
                        })
                    }
                }

                const managedResult = resultChannelManaged(active)
                if (typeof state.output === "string" && state.output.length > 0) {
                    units.push({
                        owner: owner({ callId }),
                        channel: "tool-result",
                        text: state.output,
                        managed: managedResult,
                    })
                }
                if (typeof state.error === "string" && state.error.length > 0) {
                    units.push({
                        owner: owner({ callId }),
                        channel: "tool-error",
                        text: state.error,
                        managed: managedResult,
                    })
                }
                continue
            }

            // §2.2: reasoning counts, and it uses its real message/part identity and whole span,
            // just like ordinary prose. The two are the SAME channel and must not be told apart by
            // the census - only their part type differs, and that is not a compositional fact.
            if (part?.type === "text" || part?.type === "reasoning") {
                const text: unknown = part.text
                if (typeof text === "string" && text.length > 0) {
                    units.push({ owner: owner(), channel: "prose", text, managed: false })
                }
            }
        }
    }

    return {
        units,
        unattributed,
        // Stated, not omitted. A caller rendering a grid must treat this as `unavailable`.
        incomplete: ["block-carrier", "callback-envelope", "callback-region"],
    }
}

/** §2.3 aggregation. Returns raw character sums; valuation under a counter identity is §2.7. */
export function baseColumnChars(units: readonly Unit[]): Readonly<Record<BaseColumn, number>> {
    const totals: Record<BaseColumn, number> = { text: 0, tools: 0, regions: 0, blocks: 0 }
    for (const unit of units) totals[CHANNEL_COLUMN[unit.channel]] += unit.text.length
    return totals
}

/**
 * §2.4's overlay: an *of-which* over the SAME units, never added to a base column.
 *
 * `text` is absent from the return by construction, not by omission: prose carries no tool-body
 * operation, and a compressed range appears as a `blocks` carrier rather than as managed prose
 * (§3.1's subset invariants).
 */
export function managedOverlayChars(
    units: readonly Unit[],
): Readonly<Record<Exclude<BaseColumn, "text">, number>> {
    const totals = { tools: 0, regions: 0, blocks: 0 }
    for (const unit of units) {
        if (!unit.managed) continue
        const column = CHANNEL_COLUMN[unit.channel]
        if (column === "text") continue
        totals[column] += unit.text.length
    }
    return totals
}
