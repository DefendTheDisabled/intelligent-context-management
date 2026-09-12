/**
 * CP-ctx-047 §3.1 — compose the census, the authority overlay and the counter decision into the
 * grid's five banded rows.
 *
 * WHY THIS MODULE EXISTS. §2.7's `valueCensus` values a census as ONE whole-context total; §3.1
 * needs the same units distributed across five position bands. Those are different questions and
 * neither answers the other: a whole-context total cannot be split after the fact, because the
 * split is by each unit's OWNER position and that information is gone once the units are summed.
 * So the banded walk is its own pass, sharing `valueCensus`'s discipline (two gates in order, a
 * counting failure withholding the number rather than the process) without sharing its shape.
 *
 * PURE BY CONSTRUCTION. The caller supplies the presented message order as ids; nothing here reads
 * session state, the host, or the transform. That keeps §3.1's arithmetic testable against known
 * inputs, and it is what lets the two subset invariants below be established rather than asserted.
 *
 * THE SUBSET INVARIANTS HOLD BY CONSTRUCTION, NOT BY CHECK (§3.1). `managed` and `body-protected`
 * are accumulated from the SAME units as the base columns, in the same pass, gated on membership
 * rather than recomputed from a parallel source. A unit can therefore never contribute to an
 * overlay without having contributed to its base column first, which is precisely what
 * `managed ≤ (tools+regions+blocks)` and `body-protected ≤ (tools+regions+blocks)` assert. A
 * second pass over a second source is how those invariants come apart silently.
 */
import type {
    BaseColumn,
    CensusComposition,
    CounterDecision,
    FixedTierValue,
    Unit,
} from "./context-observation"
import { CHANNEL_COLUMN } from "./context-observation"
import { countBody } from "../state/ordinary-accounting"
import { bandForOrdinal } from "./topology-surface"
import type {
    FixedValue,
    TopologyBand,
    TopologyCell,
    TopologyDisclosures,
    TopologyInput,
} from "./topology-surface"
import type { BodyProtectedMembership } from "./body-protected"

/** §2.6's controlled single-line labels, enumerated so the 80-code-point bound is testable. */
export const TOPOLOGY_OBSERVATION_CAUSES = {
    censusIncomplete: "census walk incomplete",
    counterUnavailable: "counter unavailable",
    countFailed: "counter failed on an observed unit",
    ownerOffArray: "a counted unit's owner is not in the presented array",
    emptyArray: "no presented messages to band",
    unattributedNotValued: "unattributed spans are recorded by length, not valued",
} as const

export type TopologyObservation =
    | { readonly kind: "available"; readonly input: TopologyInput }
    | { readonly kind: "unavailable"; readonly cause: string }

export interface TopologyObservationInput {
    /**
     * Presented message ids, in presented order. §2.1: "The observation's coordinate is defined as
     * the ordinal within the presented array" — the raw index is a DIFFERENT coordinate and after
     * compression it overstates an item's percentile, so it must never be substituted here.
     */
    readonly messageIds: readonly string[]
    readonly census: CensusComposition
    readonly decision: CounterDecision
    readonly fixed: FixedTierValue
    /**
     * ABSENT MEANS THE COLUMN IS OMITTED, not that it is zero (§5.2, §3.2).
     *
     * Two live cases produce absence and they are not the same as an empty membership: a
     * compress-only configuration, where no body operation exists so the question is inapplicable;
     * and the U-5 checkpoint variant, which carries composition without authority. An empty
     * `units` set with the column PRESENT is the third, distinct case — the question applies and
     * the answer is none — and it renders a zero.
     */
    readonly bodyProtected?: BodyProtectedMembership
    /** §2.6's withheld line. Omitted when none were observed; never a standing `0`. */
    readonly withheldOutputs?: number
}

interface BandAccumulator {
    text: number
    tools: number
    regions: number
    blocks: number
    managedTools: number
    managedRegions: number
    managedBlocks: number
    bodyProtected: number
    bodyProtectedUnknown: boolean
}

const emptyBand = (): BandAccumulator => ({
    text: 0,
    tools: 0,
    regions: 0,
    blocks: 0,
    managedTools: 0,
    managedRegions: 0,
    managedBlocks: 0,
    bodyProtected: 0,
    bodyProtectedUnknown: false,
})

/** §2.6's value grammar for a grid cell: a quantity, or a known zero. */
const cell = (tokens: number): TopologyCell =>
    tokens > 0 ? { kind: "count", tokens } : { kind: "zero" }

/**
 * §2.6: "A known partial can be shown only as `partial`, never as the total."
 *
 * An undecidable membership is not a zero and not a total. The case that forces this is a
 * FIFO-evicted tool-cache entry, where the protected-NAME relation cannot be evaluated because the
 * name lives in the evicted collection while a `journal-body`'s re-refinement relation stays fully
 * decided (`body-protected.ts`'s `unknown` set). Rendering the decided subset as the total would
 * under-report by exactly the undecidable part, silently.
 */
const bodyProtectedCell = (acc: BandAccumulator): TopologyCell =>
    acc.bodyProtectedUnknown ? { kind: "partial" } : cell(acc.bodyProtected)

const toFixedValue = (fixed: FixedTierValue): FixedValue =>
    fixed.kind === "available"
        ? { kind: "count", tokens: fixed.tokens }
        : { kind: "unavailable", cause: fixed.cause }

/**
 * Build §3.1's five banded rows, or a named absence.
 *
 * TWO GATES, IN ORDER, MIRRORING §2.7. A non-empty `incomplete` withholds every number before any
 * counting happens — §2.6 forbids totalling a visited prefix, and banding an incomplete walk would
 * additionally distribute a known-partial total across positions as though it were whole. Only
 * then does the counter decision apply.
 */
export function buildTopologyObservation(
    input: TopologyObservationInput,
): TopologyObservation {
    const { messageIds, census, decision, fixed, bodyProtected } = input

    if (census.incomplete.length > 0) {
        return { kind: "unavailable", cause: TOPOLOGY_OBSERVATION_CAUSES.censusIncomplete }
    }
    if (decision.kind === "unavailable") {
        return { kind: "unavailable", cause: decision.cause }
    }

    const total = messageIds.length
    if (total === 0) {
        // §3.1: "an empty array has no positions". With no positions there is no grid to render,
        // and a five-band zero grid would assert a shape the observation does not have.
        if (census.units.length === 0) {
            return { kind: "unavailable", cause: TOPOLOGY_OBSERVATION_CAUSES.emptyArray }
        }
        return { kind: "unavailable", cause: TOPOLOGY_OBSERVATION_CAUSES.ownerOffArray }
    }

    const ordinalOf = new Map<string, number>()
    for (let i = 0; i < total; i++) {
        // First occurrence wins: ids are unique in a presented array, and a duplicate would make
        // the coordinate ambiguous rather than merely repeated.
        if (!ordinalOf.has(messageIds[i])) ordinalOf.set(messageIds[i], i)
    }

    const bands: BandAccumulator[] = [
        emptyBand(),
        emptyBand(),
        emptyBand(),
        emptyBand(),
        emptyBand(),
    ]

    for (const unit of census.units) {
        const ordinal = ordinalOf.get(unit.owner.messageId)
        if (ordinal === undefined) {
            // The unit was extracted FROM the presented array, so its owner must be in it. A miss
            // means the caller passed a different array than the census walked, and banding the
            // rest would silently report a partial grid as whole.
            return { kind: "unavailable", cause: TOPOLOGY_OBSERVATION_CAUSES.ownerOffArray }
        }
        const band = bandForOrdinal(ordinal, total)
        if (band === null) {
            return { kind: "unavailable", cause: TOPOLOGY_OBSERVATION_CAUSES.ownerOffArray }
        }

        let value: number
        try {
            value = countBody(decision.counter, unit.text)
        } catch {
            // §2.7: a counting failure withholds the NUMBER, not the process. `countBody` throws by
            // design because ordinary accounting must fail loudly; a diagnostic has the opposite duty.
            return { kind: "unavailable", cause: TOPOLOGY_OBSERVATION_CAUSES.countFailed }
        }

        const acc = bands[band - 1]
        const column: BaseColumn = CHANNEL_COLUMN[unit.channel]
        acc[column] += value

        if (unit.managed && column !== "text") {
            if (column === "tools") acc.managedTools += value
            else if (column === "regions") acc.managedRegions += value
            else acc.managedBlocks += value
        }

        if (bodyProtected) {
            // Membership is by unit identity, exactly as §5.2's union is deduplicated.
            if (bodyProtected.unknown.has(unit)) acc.bodyProtectedUnknown = true
            else if (bodyProtected.units.has(unit)) acc.bodyProtected += value
        }
    }

    const rows = bands.map((acc): TopologyBand => {
        const base: TopologyBand = {
            text: cell(acc.text),
            tools: cell(acc.tools),
            regions: cell(acc.regions),
            blocks: cell(acc.blocks),
            managed: cell(acc.managedTools + acc.managedRegions + acc.managedBlocks),
        }
        // Absent `bodyProtected` omits the KEY, which is what makes the renderer drop the column
        // and its separator across the whole grid rather than render an empty one.
        return bodyProtected ? { ...base, bodyProtected: bodyProtectedCell(acc) } : base
    }) as unknown as TopologyInput["bands"]

    const disclosures = buildDisclosures(input, decision)

    return {
        kind: "available",
        input: {
            bands: rows,
            fixed: toFixedValue(fixed),
            ...(disclosures ? { disclosures } : {}),
        },
    }
}

/**
 * D-12: a disclosure line renders only when it carries a NON-DEFAULT fact.
 *
 * Silence on a rendered map therefore means a complete walk found none — which is only true
 * because an incomplete walk makes the whole map unavailable above, never a silent grid. That
 * coupling is the reason the gates run first.
 */
function buildDisclosures(
    input: TopologyObservationInput,
    decision: Extract<CounterDecision, { kind: "validated" | "declared-fallback" }>,
): TopologyDisclosures | undefined {
    const disclosures: {
        basis?: TopologyDisclosures["basis"]
        unattributed?: TopologyDisclosures["unattributed"]
        withheldOutputs?: number
    } = {}

    // A validated counter is UNMARKED (§3.1). Only a declared fallback names itself.
    if (decision.kind === "declared-fallback") {
        disclosures.basis = {
            kind: "declared-fallback",
            counterId: decision.counterId,
            // CP-ctx-058 L4 — the seam L4a built and deliberately left unrendered pending the
            // prompt-craft review. Reviewed and ruled: the POLICY is what a reader needs.
            classProxyId: decision.classProxyId,
        }
    }

    // ONE line carrying TWO populations (§2.6; the approved render is `unattributed text: <value>;
    // non-text content: <count> items, not counted as text`). BOTH halves used to be fed from
    // `unattributed`, so the "non-text" figure reported unattributed TEXT spans — a label naming
    // one population over a count drawn from another, and a genuine non-text part contributed to
    // neither, having been dropped by the walk entirely. Each half now has its own source, and the
    // line renders when EITHER population was observed.
    const unattributedSpans = input.census.unattributed.length
    const nonTextCount = input.census.nonText.length
    if (unattributedSpans > 0 || nonTextCount > 0) {
        disclosures.unattributed = {
            // The spans' TEXT is not retained — §2.2 keeps `chars` and a cause, because a retained
            // transcript copy is exactly what the unit record exists to avoid. So the token
            // quantity is genuinely unavailable rather than withheld: reporting a CHARACTER count
            // inside a token grid would be a category error dressed as a number.
            //
            // With NO unattributed span observed, the honest value is ZERO, not that cause: the
            // walk valued every piece of text it found, and this line is rendering only because the
            // other population is non-empty. Reporting `unavailable` there would name a failure
            // that did not occur — the same fabrication in the opposite direction.
            text:
                unattributedSpans > 0
                    ? {
                          kind: "unavailable",
                          cause: TOPOLOGY_OBSERVATION_CAUSES.unattributedNotValued,
                      }
                    : { kind: "zero" },
            nonTextItems: nonTextCount,
        }
    }

    if (input.withheldOutputs !== undefined && input.withheldOutputs > 0) {
        disclosures.withheldOutputs = input.withheldOutputs
    }

    return Object.keys(disclosures).length > 0 ? (disclosures as TopologyDisclosures) : undefined
}
