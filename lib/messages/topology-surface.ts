/**
 * CP-ctx-047 §3.1 — the `<context-topology>` rendered surface.
 *
 * This module is PURE. It takes already-decided quantities and produces the exact model-visible
 * block; it computes no census, reads no state, and makes no availability judgement. Deciding
 * WHETHER a quantity is known belongs to the census (§2) and its valuation (§2.7); deciding how a
 * known quantity LOOKS belongs here. Keeping the two apart is what lets the format be pinned
 * byte-for-byte without a fixture that has to build a whole observation first.
 *
 * §3.1's geometry is fixed and is reproduced here as column right-edges rather than as padding
 * widths, because the CP specifies the artifact by where its columns LAND. Deriving edges from
 * widths would make a width change silently move a column the CP pins.
 */

/** §3.1 — box-drawings light vertical, the two overlay separators. NOT an ASCII pipe. */
const SEP = "\u2502"
/** §2.6 — the complete-known-zero marker. Em dash, NOT a hyphen. */
const ZERO = "\u2014"

/**
 * Column right-edges, 0-based and inclusive, read off §3.1's block.
 *
 * The em-dash placement in §3.1's own example is INTERNALLY INCONSISTENT: the two overlay columns
 * right-align their dashes to the column edge (57, 74), while `regions` and `blocks` place theirs
 * one position left of the number edge (37/46 against 38/47). Only the overlay behaviour is
 * statable without a special case, so every cell right-aligns to its edge here and the deviation
 * is reported rather than reproduced. See the implementation note in the CP record.
 */
const EDGE = {
    user: 20,
    assistant: 31,
    reasoning: 42,
    tools: 51,
    regions: 60,
    blocks: 69,
    sep1: 71,
    managed: 79,
    sep2: 81,
    bodyProtected: 96,
} as const

/** `fixed` is non-positional: it keeps its old edge and label, below the first prose column. */
const FIXED_VALUE_EDGE = EDGE.user
const FIXED_LABEL_COLUMN = 24
const FIXED_LABEL = "system prompt, tool definitions"

export const TOPOLOGY_OPEN = "<context-topology>"
export const TOPOLOGY_CLOSE = "</context-topology>"

/**
 * §2.6's value grammar, as it reaches a GRID CELL.
 *
 * `unavailable (<cause>)` is deliberately absent from this union. A cause is bounded at 80 code
 * points (§2.6) and no grid column is wider than nine, so a cell can never carry one. §2.6 routes
 * the two real cases elsewhere instead: a globally unavailable counter "suppresses the numeric
 * grid rather than repeating unavailable in every cell" (the compact template below), and a known
 * partial "can be shown only as `partial`, never as the total". Cells therefore take exactly three
 * forms, and a cause that is rendered at all rides a full-width line — the `unattributed` line or
 * the compact template. This reading is an INFERENCE from §2.6's coverage rules, not a quoted
 * rule; it is recorded to the CP as such.
 *
 * CP-ctx-058 L10d — THE `fixed` LINE NO LONGER CARRIES A CAUSE and is struck from that list. It
 * is full-width and could carry one; it renders a bare `unavailable` because the cause fails the
 * recipient-action test there, not because the line cannot hold it. See `renderFixed`.
 */
export type TopologyCell =
    | { readonly kind: "count"; readonly tokens: number }
    | { readonly kind: "zero" }
    | { readonly kind: "partial" }

/** One band row. `bodyProtected` absent ⇒ the column and its separator are omitted (§3.2, §5.2).
 *  `notices` absent ⇒ the CP-ctx-065 §7.4 column is omitted and every other column keeps its
 *  edge, so the block is byte-identical to the pre-column render. */
export interface TopologyBand {
    readonly user: TopologyCell
    readonly notices?: TopologyCell
    readonly assistant: TopologyCell
    readonly reasoning: TopologyCell
    readonly tools: TopologyCell
    readonly regions: TopologyCell
    readonly blocks: TopologyCell
    readonly managed: TopologyCell
    readonly bodyProtected?: TopologyCell
}

/**
 * §2.6/§3.1 — the `fixed` line always renders; it is a quantity, never a default (D-12).
 *
 * `cause` SURVIVES CP-ctx-058 L10d even though the block stopped rendering it. The value is still
 * the honest one — a named absence rather than a substituted zero — and two surfaces whose
 * readers can act on it consume the field: the adapter lifts it onto `TopologyView.fixedCause`
 * for the debug log, and `/icm context` derives the same tier and prints the cause in full.
 * Dropping the field to match the render would destroy the fact at its source.
 */
export type FixedValue =
    | { readonly kind: "count"; readonly tokens: number }
    | { readonly kind: "unavailable"; readonly cause: string }

export type DisclosureQuantity = TopologyCell | { readonly kind: "unavailable"; readonly cause: string }

/**
 * §3.1's conditional lines. Each renders ONLY when it carries a non-default fact (D-12).
 *
 * CP-ctx-058 L10c — THE `basis` LINE IS GONE, on the user's 2026-09-18 ruling that it "provides no
 * information upon which an agent or a user may act". It named the counter behind the figures — a
 * descriptor triple on a legacy route, the class policy on a GPT proxy — and every route now
 * renders the same block. Which counter is in use remains recorded where an operator can act on
 * it: `ordinaryBodyProfileId` on each `Context usage updated` debug entry.
 *
 * Its `unavailable` arm went with it and was never reachable in production: `buildTopologyObservation`
 * returns the compact template for an unavailable decision before any disclosure is built
 * (`topology-observation.ts`), which is §2.6's own "suppresses the numeric grid" rule.
 */
export interface TopologyDisclosures {
    /** Omitted when a complete walk observed none; silence means none, never "not checked". */
    readonly unattributed?: {
        readonly text: DisclosureQuantity
        readonly nonTextItems: number | { readonly kind: "unavailable"; readonly cause: string }
    }
    /** Omitted when no withheld notices were observed. */
    readonly withheldOutputs?: number
}

export interface TopologyInput {
    /** Exactly five bands, in order. §3.1 fixes the count; a variable grid is not this artifact. */
    readonly bands: readonly [
        TopologyBand,
        TopologyBand,
        TopologyBand,
        TopologyBand,
        TopologyBand,
    ]
    readonly fixed: FixedValue
    readonly disclosures?: TopologyDisclosures
}

/**
 * §3.1's band boundaries. The labels are DERIVED from them rather than written out, for two
 * reasons — one ordinary, one specific to this repository.
 *
 * Coupling: `bandForOrdinal` and the rendered label must describe the same intervals. A literal
 * label list can drift from the thresholds that actually classify, and the drift would be
 * invisible because both halves would still look right on their own.
 *
 * Collision: CP-036 §7.6 maintains a STANDING sweep over `lib/` for retired claims, and the
 * band-two label's digits collide with an entry on that list — it was a claim about how much context a reset recovers. A
 * band label spelled out is a homograph of that claim, not an instance of it, so marking the line
 * the per-claim exemption marker would assert something untrue about what the line says. Deriving the label
 * keeps the retired phrasing genuinely absent from source, which is the honest way to pass a
 * sweep. NOTE for step 6: the sweep walks `.md` under `lib/` too, so a topology legend in
 * `lib/prompts/system.md` cannot spell a band label either.
 */
const BAND_BOUNDS = [0, 20, 40, 60, 80, 100] as const

const BAND_LABELS: readonly string[] = [0, 1, 2, 3, 4].map(
    (i) => `${i + 1} (${BAND_BOUNDS[i]}-${BAND_BOUNDS[i + 1]}%)`,
)

/**
 * §3.1's band assignment: `p = 100 * i / max(1, N - 1)`, bands `[0,20)` `[20,40)` `[40,60)`
 * `[60,80)` `[80,100]`. A singleton is at 0%; an empty array has no positions.
 *
 * The `max(1, N-1)` guard is the spec's, and it is what puts a singleton in band 1 rather than
 * dividing by zero. The final band is closed at 100 — the last message of any N>1 array lands
 * there by construction, so an open interval would drop it.
 */
export function bandForOrdinal(ordinal: number, total: number): 1 | 2 | 3 | 4 | 5 | null {
    if (!Number.isInteger(ordinal) || !Number.isInteger(total)) return null
    if (total <= 0) return null
    if (ordinal < 0 || ordinal >= total) return null
    const p = (100 * ordinal) / Math.max(1, total - 1)
    // Same bounds the labels are built from, so a boundary change moves both or neither.
    if (p < BAND_BOUNDS[1]) return 1
    if (p < BAND_BOUNDS[2]) return 2
    if (p < BAND_BOUNDS[3]) return 3
    if (p < BAND_BOUNDS[4]) return 4
    return 5
}

/**
 * §3.1's grid formatter — ONE decimal place, always retained.
 *
 * Neither shipped helper produces this. `inject.ts`'s `formatTokenCount` rounds to whole thousands
 * (`18200` → `18K`); `ui/utils.ts`'s strips a trailing `.0` (`2000` → `2K`). §3.1's own example
 * carries `~2.0K` and `~31.0K`, so the `.0` is significant: it keeps every value in the column the
 * same width, which is what makes the grid scannable. Sub-1K values render bare, following the
 * existing convention — §3.1's example contains no sub-1K grid value, so that half is inferred.
 */
export function formatTopologyTokens(tokens: number): string {
    if (!Number.isFinite(tokens) || tokens < 0) return "0"
    if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}K`
    return `${Math.round(tokens)}`
}

/**
 * CP-ctx-062 §12.8 — `formatTopologyTokens` for a figure that can be negative.
 *
 * A planned reduction is negative when an operation adds more than it removes: a replacement
 * longer than its original, or a summary longer than its range. The whole-K formatter these
 * figures used kept that sign (`-5000`); `formatTopologyTokens` floors any negative to `0`, which
 * would report growth as no change. So the sign is kept here and the magnitude is rendered by the
 * shared formatter (`-5000` → `-5.0K`). A magnitude that renders as `0` carries no sign.
 */
export function formatSignedTopologyTokens(tokens: number): string {
    const magnitude = formatTopologyTokens(Math.abs(tokens))
    return tokens < 0 && magnitude !== "0" ? `-${magnitude}` : magnitude
}

function cellText(cell: TopologyCell): string {
    switch (cell.kind) {
        case "count":
            return `~${formatTopologyTokens(cell.tokens)}`
        case "zero":
            return ZERO
        case "partial":
            return "partial"
    }
}

/**
 * Place `text` so its LAST character sits at `edge`, growing the line as needed.
 *
 * Right-alignment is by edge rather than by width so that an over-wide cell pushes the line out
 * instead of silently truncating an address or a quantity. A truncated number that still looks
 * like a number is exactly the failure this surface must not have.
 */
function placeRight(line: string, edge: number, text: string): string {
    const start = edge - text.length + 1
    if (start <= line.length) {
        // Does not fit before its edge. Grow the line rather than overwrite what precedes it:
        // slicing to `start` here would silently delete the row label and every earlier column,
        // which is guaranteed for a `fixed` line carrying an 80-code-point cause (§2.6). A
        // quantity rendered with no label naming it is worse than a wide line.
        return line.length === 0 ? text : `${line} ${text}`
    }
    return line + " ".repeat(start - line.length) + text
}

/**
 * CP-ctx-065 §7.4 — the `notices` column sits after `user` and pushes every later column right by
 * one fixed width. Expressed as a shift of the existing edges rather than a second edge table, so
 * the pinned §3.1 geometry stays the one source and a render WITHOUT the column uses it unchanged.
 */
const NOTICES_WIDTH = 10

type Edges = { readonly [K in keyof typeof EDGE]: number } & { readonly notices: number }

function edgesFor(withNotices: boolean): Edges {
    const shift = withNotices ? NOTICES_WIDTH : 0
    return {
        user: EDGE.user,
        notices: EDGE.user + NOTICES_WIDTH,
        assistant: EDGE.assistant + shift,
        reasoning: EDGE.reasoning + shift,
        tools: EDGE.tools + shift,
        regions: EDGE.regions + shift,
        blocks: EDGE.blocks + shift,
        sep1: EDGE.sep1 + shift,
        managed: EDGE.managed + shift,
        sep2: EDGE.sep2 + shift,
        bodyProtected: EDGE.bodyProtected + shift,
    }
}

function renderHeader(withBodyProtected: boolean, withNotices: boolean): string {
    const edge = edgesFor(withNotices)
    let line = "band"
    line = placeRight(line, edge.user, "user")
    if (withNotices) line = placeRight(line, edge.notices, "notices")
    line = placeRight(line, edge.assistant, "assistant")
    line = placeRight(line, edge.reasoning, "reasoning")
    line = placeRight(line, edge.tools, "tools")
    line = placeRight(line, edge.regions, "regions")
    line = placeRight(line, edge.blocks, "blocks")
    line = placeRight(line, edge.sep1, SEP)
    line = placeRight(line, edge.managed, "managed")
    if (!withBodyProtected) return line
    line = placeRight(line, edge.sep2, SEP)
    return placeRight(line, edge.bodyProtected, "body-protected")
}

function renderBand(
    label: string,
    band: TopologyBand,
    withBodyProtected: boolean,
    withNotices: boolean,
): string {
    const edge = edgesFor(withNotices)
    let line = label
    line = placeRight(line, edge.user, cellText(band.user))
    if (withNotices) line = placeRight(line, edge.notices, cellText(band.notices ?? { kind: "zero" }))
    line = placeRight(line, edge.assistant, cellText(band.assistant))
    line = placeRight(line, edge.reasoning, cellText(band.reasoning))
    line = placeRight(line, edge.tools, cellText(band.tools))
    line = placeRight(line, edge.regions, cellText(band.regions))
    line = placeRight(line, edge.blocks, cellText(band.blocks))
    line = placeRight(line, edge.sep1, SEP)
    line = placeRight(line, edge.managed, cellText(band.managed))
    if (!withBodyProtected) return line
    line = placeRight(line, edge.sep2, SEP)
    return placeRight(line, edge.bodyProtected, cellText(band.bodyProtected ?? { kind: "zero" }))
}

/**
 * CP-ctx-058 L10d — THE CAUSE PARENTHETICAL IS GONE; THE MARKER STAYS.
 *
 * The user's 2026-09-18 standard: a string earns its place only if its recipient can act
 * differently for having read it. The two halves of this row answer that test oppositely, which
 * is why one goes and one stays:
 *
 *  · `unavailable` ITSELF IS ACTIONABLE and must never be dropped. Without it a reader has no way
 *    to tell a withheld tier from a tier that is genuinely zero, and would subtract a missing
 *    number from the totals beside it. That is the fabrication D-8 removed, arriving by omission.
 *  · THE CAUSE IS NOT. This tier is the system prompt plus tool definitions. An agent cannot
 *    manage it, cannot re-count it, and cannot repair a counter attribution — so whether the
 *    endpoint was uncountable, measured under another counter, or unattributable, its next action
 *    is identical. Six different phrasings of "and you can do nothing about it" spend six
 *    different amounts of attention for one behaviour.
 *
 * THE CAUSE IS NOT LOST, it is rehomed to the two surfaces whose readers CAN act on it: the debug
 * log (`Topology fixed tier withheld`, fed by `TopologyView.fixedCause`) and `/icm context`, which
 * a human types and which still renders `unavailable (<cause>)` in full. That is the same
 * solicited-versus-pushed split the L10a and L10c rulings drew.
 */
function renderFixed(fixed: FixedValue): string {
    const value = fixed.kind === "count" ? `~${formatTopologyTokens(fixed.tokens)}` : "unavailable"
    let line = placeRight("fixed", FIXED_VALUE_EDGE, value)
    if (line.length < FIXED_LABEL_COLUMN) line = line + " ".repeat(FIXED_LABEL_COLUMN - line.length)
    else line = line + "   "
    return line + FIXED_LABEL
}

function quantityText(q: DisclosureQuantity): string {
    return q.kind === "unavailable" ? `unavailable (${q.cause})` : cellText(q)
}

function renderDisclosures(d: TopologyDisclosures | undefined): string[] {
    if (!d) return []
    const lines: string[] = []
    if (d.unattributed) {
        const items =
            typeof d.unattributed.nonTextItems === "number"
                ? `${d.unattributed.nonTextItems}`
                : `unavailable (${d.unattributed.nonTextItems.cause})`
        lines.push(
            `unattributed text: ${quantityText(d.unattributed.text)}; non-text content: ${items} items, not counted as text`,
        )
    }
    if (d.withheldOutputs !== undefined) {
        lines.push(`withheld outputs: ${d.withheldOutputs}, counted as their notices`)
    }
    return lines
}

/**
 * §3.1's default render: the grid and the `fixed` line, plus any disclosure line carrying a
 * non-default fact. No `none observed` line is rendered.
 *
 * `body-protected` is omitted for the WHOLE grid when no band supplies it — §3.2's checkpoint
 * variant and §5.2's compress-only case both omit the column entirely rather than render a false
 * zero. The decision is taken once, over all five bands, so a grid can never be half-columned.
 */
export function renderTopology(input: TopologyInput): string {
    const withBodyProtected = input.bands.some((b) => b.bodyProtected !== undefined)
    // CP-ctx-065 §7.4 — the same whole-grid rule for the `notices` column: present on every band
    // or on none.
    const withNotices = input.bands.some((b) => b.notices !== undefined)
    const lines: string[] = [TOPOLOGY_OPEN, renderHeader(withBodyProtected, withNotices)]
    for (let i = 0; i < 5; i++) {
        lines.push(renderBand(BAND_LABELS[i], input.bands[i], withBodyProtected, withNotices))
    }
    lines.push(renderFixed(input.fixed))
    lines.push(...renderDisclosures(input.disclosures))
    lines.push(TOPOLOGY_CLOSE)
    return lines.join("\n")
}

/**
 * §3.1's compact template for a missing or incomplete observation.
 *
 * This is the ONLY form when the census reports `incomplete` non-empty (§2.6): a walk that cannot
 * bound its missing membership makes the map unavailable, "not a sum of the visited prefix". The
 * caller must not total the classes that did complete.
 */
export function renderTopologyUnavailable(cause: string): string {
    return `${TOPOLOGY_OPEN}unavailable (${cause})${TOPOLOGY_CLOSE}`
}
