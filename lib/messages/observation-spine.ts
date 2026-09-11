/**
 * CP-ctx-047 §4.4 — the OBSERVER CACHE: a thin identity-and-order spine of the latest completed
 * observation, retained so `icm-cmd enumerate` can browse a composition it cannot itself compute.
 *
 * WHY THIS EXISTS AT ALL. §4.3 fixes a query's membership and order "from the latest completed
 * observation", but no observation survived the transform: `buildTopologyBlock` built one as a
 * local and returned only the rendered string. `enumerate` runs OUT OF BAND — an IPC command
 * handler, like `icm-cmd promote` — where the only array available is the RAW one fetched from
 * storage, while the map measures the PRESENTED array. The two differ by omitted parents,
 * generated carriers and withheld bodies, so the handler cannot reconstruct what the map saw.
 * This is §3.6's finding one layer up: there, nothing stored a presented-ORDER coordinate; here,
 * nothing stored the composition that order indexes.
 *
 * Re-deriving it in the handler is explicitly foreclosed rather than merely awkward — §4.4: "a
 * mutated presentation is never recertified as raw."
 *
 * A SPINE, NOT A CORPUS. `Unit.text` is "a TRANSIENT EXTRACTION INPUT ... not a place to
 * accumulate a second corpus", and §4.3 requires that "a thin identity-and-order spine is
 * retained. No bodies are copied and no property replica is frozen." So this keeps identity,
 * order and VALUED MASS, and drops every unit's text at capture. Retaining `CensusComposition`
 * wholesale would hold a second copy of the conversation for as long as the session lives.
 *
 * WHAT IS DELIBERATELY *NOT* HERE, and why that is the design rather than an omission. §4.4 keeps
 * three things distinct — the observer cache, the query spine, and AUTHORITY. Protection, grants,
 * queue membership and tool names are authority or live state: they are read at page time from
 * `SessionState`, never frozen into this record. Freezing them is what would make a row promise
 * an eligibility that had since lapsed. Position is likewise live, from §3.6's
 * `presentationCoordinate` — which is why §4.3 can say a row's position "may move outside the band
 * originally selected" while its membership holds.
 *
 * THE TWO GATES ARE `valueCensus`'s, IN ITS ORDER, AND FOR ITS REASONS. A non-empty `incomplete`
 * withholds the numbers before any counting happens (§2.6 forbids totalling a visited prefix), and
 * only then does the counter decision apply. A counting failure withholds the number, not the
 * process. Diverging here would let `enumerate` publish figures the map itself refuses to show —
 * two surfaces over one observation disagreeing about whether it is knowable.
 */

import type { WithParts } from "../state"
import { countBody } from "../state/ordinary-accounting"
import {
    CHANNEL_COLUMN,
    COUNTER_CAUSES,
    type BaseColumn,
    type CensusComposition,
    type CounterDecision,
    type UnitChannel,
} from "./context-observation"

export type SpineOccurrenceKind = "tool" | "region" | "block"

/**
 * One browsing member of a class view (§4.1: "one row identity per browsing member").
 *
 * The identity fields are the census owner's, unchanged. `enumerate` computes a tool occurrence's
 * displayed ref from `callId` under D-11's shared mint at PAGE time rather than storing one here:
 * §4.2 forbids minting into the admitted map for display, and a ref computed fresh from the
 * message's CallIDs cannot drift from what admission and promotion would compute.
 */
export interface SpineOccurrence {
    readonly kind: SpineOccurrenceKind
    readonly messageId: string
    readonly partId?: string
    readonly callId?: string
    readonly regionKey?: string
    readonly blockId?: number
    /**
     * Valued mass per channel, carrying only the channels this occurrence actually has. §4.1's row
     * shows "a 20K input beside a 10-token stub ... as both, not as one number", so the breakdown
     * has to survive capture — a single total could not be split back apart at render time.
     */
    readonly channels: Readonly<Partial<Record<UnitChannel, number>>>
    readonly total: number
    /** §2.4's overlay, per occurrence: mass whose CURRENT content is an ICM transformation of it. */
    readonly managed: number
    /** Presented ordinal of the owning message, fixed at capture — the default order's first key. */
    readonly messageOrdinal: number
    /** Opening part ordinal within that message — the default order's second key. */
    readonly partOrdinal: number
}

/** One row of the default (messages) view: the message's own composition, aggregated by class. */
export interface SpineMessage {
    readonly messageId: string
    readonly ordinal: number
    /** Presented parts of EVERY kind (§4.1), not just those that produced units. */
    readonly partCount: number
    readonly columns: Readonly<Record<BaseColumn, number>>
    /** Occurrence counts a class view would list — the parenthesized figures on a messages row. */
    readonly toolCount: number
    readonly regionCount: number
    readonly blockCount: number
    readonly managed: number
    readonly total: number
}

export type ObservationSpine =
    | {
          readonly kind: "available"
          readonly transformGeneration: number
          /** Presented order — the same array §3.6's coordinate indexes, captured in one transform. */
          readonly messageIds: readonly string[]
          readonly occurrences: readonly SpineOccurrence[]
          readonly messages: readonly SpineMessage[]
      }
    | {
          readonly kind: "unavailable"
          readonly transformGeneration: number
          readonly cause: string
      }

/** Stable grouping key. Distinct prefixes keep a block id and a callId from ever colliding. */
function occurrenceKeyOf(
    owner: { callId?: string; regionKey?: string; blockId?: number },
): string | null {
    if (owner.callId !== undefined) return `t:${owner.callId}`
    if (owner.regionKey !== undefined) return `r:${owner.regionKey}`
    if (owner.blockId !== undefined) return `b:${owner.blockId}`
    return null
}

function kindOf(owner: { callId?: string; regionKey?: string; blockId?: number }): SpineOccurrenceKind {
    if (owner.callId !== undefined) return "tool"
    if (owner.regionKey !== undefined) return "region"
    return "block"
}

interface OccurrenceAccumulator {
    kind: SpineOccurrenceKind
    messageId: string
    partId?: string
    callId?: string
    regionKey?: string
    blockId?: number
    channels: Partial<Record<UnitChannel, number>>
    total: number
    managed: number
    messageOrdinal: number
    partOrdinal: number
}

/**
 * Capture the spine of one completed census.
 *
 * Called from the same walk that renders the topology block, never a second one: a separate walk
 * would be a second source of truth for the same observation, and the two would diverge exactly
 * when something interesting happened.
 */
export function buildObservationSpine(input: {
    transformGeneration: number
    presented: readonly WithParts[]
    census: CensusComposition
    decision: CounterDecision
}): ObservationSpine {
    const { transformGeneration, presented, census, decision } = input

    // Gate 1 — an unbounded gap. No counter identity makes an incomplete walk countable.
    if (census.incomplete.length > 0) {
        return {
            kind: "unavailable",
            transformGeneration,
            cause: `census walk incomplete: ${census.incomplete.join(", ")}`,
        }
    }
    // Gate 2 — no usable counter.
    if (decision.kind === "unavailable") {
        return { kind: "unavailable", transformGeneration, cause: decision.cause }
    }

    const messageIds = presented.map((m) => m.info.id)
    const ordinalById = new Map<string, number>()
    const partOrdinalById = new Map<string, Map<string, number>>()
    const partCountById = new Map<string, number>()
    presented.forEach((message, ordinal) => {
        const id = message.info.id
        ordinalById.set(id, ordinal)
        const parts = (message as { parts?: readonly { id?: string }[] }).parts ?? []
        partCountById.set(id, parts.length)
        const byPart = new Map<string, number>()
        parts.forEach((part, index) => {
            if (part?.id !== undefined) byPart.set(part.id, index)
        })
        partOrdinalById.set(id, byPart)
    })

    const occurrences = new Map<string, OccurrenceAccumulator>()
    const perMessage = new Map<
        string,
        { columns: Record<BaseColumn, number>; managed: number; tools: Set<string>; regions: Set<string>; blocks: Set<number> }
    >()
    const messageBucket = (id: string) => {
        let bucket = perMessage.get(id)
        if (!bucket) {
            bucket = {
                columns: { text: 0, tools: 0, regions: 0, blocks: 0 },
                managed: 0,
                tools: new Set<string>(),
                regions: new Set<string>(),
                blocks: new Set<number>(),
            }
            perMessage.set(id, bucket)
        }
        return bucket
    }

    try {
        for (const unit of census.units) {
            const value = countBody(decision.counter, unit.text)
            const column = CHANNEL_COLUMN[unit.channel]
            const owner = unit.owner
            const bucket = messageBucket(owner.messageId)
            bucket.columns[column] += value
            // §2.4's overlay excludes `text`, exactly as `valueCensus` does: prose carries no
            // occurrence to attribute a transformation to.
            if (unit.managed && column !== "text") bucket.managed += value

            const key = occurrenceKeyOf(owner)
            if (key === null) continue

            if (owner.callId !== undefined) bucket.tools.add(owner.callId)
            else if (owner.regionKey !== undefined) bucket.regions.add(owner.regionKey)
            else if (owner.blockId !== undefined) bucket.blocks.add(owner.blockId)

            let acc = occurrences.get(key)
            if (!acc) {
                const partOrdinal =
                    (owner.partId !== undefined
                        ? partOrdinalById.get(owner.messageId)?.get(owner.partId)
                        : undefined) ?? Number.MAX_SAFE_INTEGER
                acc = {
                    kind: kindOf(owner),
                    messageId: owner.messageId,
                    partId: owner.partId,
                    callId: owner.callId,
                    regionKey: owner.regionKey,
                    blockId: owner.blockId,
                    channels: {},
                    total: 0,
                    managed: 0,
                    messageOrdinal: ordinalById.get(owner.messageId) ?? Number.MAX_SAFE_INTEGER,
                    partOrdinal,
                }
                occurrences.set(key, acc)
            }
            acc.channels[unit.channel] = (acc.channels[unit.channel] ?? 0) + value
            acc.total += value
            if (unit.managed) acc.managed += value
        }
    } catch {
        // Audit C2's pinned contract, shared deliberately: one unit's count failure withholds the
        // whole numeric observation rather than publishing a smaller aggregate the map would
        // refuse to show. If that decision is ever reversed, both surfaces move together.
        return { kind: "unavailable", transformGeneration, cause: COUNTER_CAUSES.countFailed }
    }

    const messages: SpineMessage[] = messageIds.map((id, ordinal) => {
        const bucket = perMessage.get(id)
        const columns = bucket?.columns ?? { text: 0, tools: 0, regions: 0, blocks: 0 }
        return {
            messageId: id,
            ordinal,
            partCount: partCountById.get(id) ?? 0,
            columns,
            toolCount: bucket?.tools.size ?? 0,
            regionCount: bucket?.regions.size ?? 0,
            blockCount: bucket?.blocks.size ?? 0,
            managed: bucket?.managed ?? 0,
            total: columns.text + columns.tools + columns.regions + columns.blocks,
        }
    })

    return {
        kind: "available",
        transformGeneration,
        messageIds,
        occurrences: [...occurrences.values()].map((acc) => ({
            kind: acc.kind,
            messageId: acc.messageId,
            partId: acc.partId,
            callId: acc.callId,
            regionKey: acc.regionKey,
            blockId: acc.blockId,
            channels: acc.channels,
            total: acc.total,
            managed: acc.managed,
            messageOrdinal: acc.messageOrdinal,
            partOrdinal: acc.partOrdinal,
        })),
        messages,
    }
}
