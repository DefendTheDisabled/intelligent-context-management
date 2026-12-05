import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { Reading, View } from "./owner-contract"
import type { RecordCore } from "./records/types"
import { createIcmV2State, decodeIcmV2State, type IcmV2State } from "./state"
import type { RecordApplicationValued } from "./records/tool-bridge"
import type { IcmV2Application } from "./state-commit"
import { accountingDelta, accountingPriceIndex } from "./accounting-facts"
import { captureHandoverRefusal, ICM_NOT_MANAGING, readHandoverBoundary, scopeToHandover } from "./handover"

export interface IcmV2NormalizationValue { readonly revision: number; readonly value: RecordApplicationValued }
type NormalizationReader = (sessionID: Session.ID, view: View, state: IcmV2State, operation?: IcmV2Application) => Promise<readonly IcmV2NormalizationValue[]>
// A process capability (the activation's real counters/pricer), never per-session history.
const normalizationReaders = new WeakMap<object, NormalizationReader>()
export function bindIcmV2NormalizationReader(context: object, read: NormalizationReader): () => void {
    normalizationReaders.set(context, read)
    return () => { if (normalizationReaders.get(context) === read) normalizationReaders.delete(context) }
}
export function pendingIcmV2Normalizations(view: View, state: IcmV2State, boundary: number | null = null): View["commits"] {
    view = scopeToHandover(view, boundary)
    const prices = accountingPriceIndex({ commits: new Map(view.commits.map((commit) => [commit.revision, commit])) })
    return view.commits.filter((commit) => {
        const original = accountingDelta(commit.delta)
        return !!commit.normalized?.length && !!original?.management &&
            (commit.revision > state.normalizationsAdoptedThrough || (prices.get(commit.revision)?.revision ?? 0) <= commit.revision)
    }).sort((a, b) => a.revision - b.revision)
}

/** The block number a record's meta contributes to the high-water, if any. CP-ctx-103: after an owner
 * takeover the census also reads another owner's records, whose meta is that owner's; their numbers count
 * too. No ceiling (review F4): the census must count every number ICM can issue, and ICM's record view
 * cannot tell its own records from another owner's, so a ceiling would let ICM reuse its own numbers above it. */
export function censusBlockId(meta: unknown): number | undefined {
    if (!meta || typeof meta !== "object" || !("blockId" in meta)) return undefined
    const id = (meta as { readonly blockId?: unknown }).blockId
    return typeof id === "number" && Number.isSafeInteger(id) ? id : undefined
}

/** Metadata-only and deliberately UNSCOPED: historical block numbers cannot be reused, including an
 * earlier ICM tenure's after another owner's takeover and ICM's return (CP-ctx-103). */
export function observeBlockHighWater(state: IcmV2State, view: Pick<View, "records">): void {
    for (const record of view.records) {
        const id = censusBlockId(record.meta)
        if (id !== undefined && id > state.blockLabelHighWater) state.blockLabelHighWater = id
    }
}

/** R-76: copied readings have a parent's revision clock, even after K-8 is
 * writer-normalized. Only the immediate fork horizon admits reading origin;
 * this is NOT the position/identity rule used to partition presented growth. */
export function admitIcmV2Reading(view: Pick<View, "fork">, reading?: Reading): Reading | undefined {
    if (!reading || !view.fork || reading.seq > view.fork.through) return reading
    const { revision: _revision, attempt: _attempt, ...unbound } = reading
    return unbound
}

/** R88 membership is a ROW sequence comparison, not a binding-revision floor.
 * R76 independently unbinds an admitted copied reading at the existing load cut. */
export function enrollmentReading(view: Pick<View, "enrolledSeq" | "fork">, reading?: Reading): Reading | undefined {
    return view.enrolledSeq !== undefined && reading && reading.seq > view.enrolledSeq
        ? admitIcmV2Reading(view, reading) : undefined
}

/** The single K-8 load path. Its caller supplies one fresh RAW view requested with
 * boundary:"latest", never the serving-model policy population. No write or local
 * reset happens here; the caller commits an owed reset before publishing this state.
 * All later writers consume this normalized, current-session-stamped value. */
export async function loadIcmV2State(
    context: Pick<RecordCore, "bodies">,
    sessionID: Session.ID,
    view: View,
    /** The accepted-revision producer loads its own raw K-8 basis, not itself recursively. */
    pricing = false,
    operation?: IcmV2Application,
) {
    // CP-ctx-103 (review F2): another owner's saved state is not ICM's to decode. A writer's fresh read can meet
    // one after a takeover, because Core refuses a stale base before it checks the owner. R6 (review r5 finding 2):
    // refuse only. `view` may be older than the entry now current, so it is no ground to set that entry aside; the
    // view's own arrival already ended the lifetime it was read for.
    if (view.owner !== undefined && view.owner !== "icm") throw new Error(ICM_NOT_MANAGING)
    const state = view.state ? decodeIcmV2State(view.state) : createIcmV2State()
    // Handover/return keeps historical records. Never reuse a live/retired bN;
    // this census must precede handover scoping of the record reader.
    observeBlockHighWater(state, view)
    if (!view.population) throw new Error("ICM state load requires Core's latest population")
    let latest: number | null = view.population.boundary
    if (latest === 0) {
        const zero = view.rows.find((row) => row.seq === 0 && row.type === "compaction")
        if (!zero) latest = null
        else {
            // Core's 0 sentinel is otherwise indistinguishable from compaction0.
            // Only this edge needs a body; ordinary prefix compactions never do.
            const bodies = await context.bodies(sessionID, [zero.id as SessionMessage.ID], {
                presented: false,
            })
            const body = bodies.find((body) => body.id === zero.id)
            if (!body || body.type !== "compaction")
                throw new Error("ICM cannot verify the seq-0 compaction")
            if (body.status !== "completed") latest = null
        }
    }
    const old = state.compactionProcessedSeq ?? -1
    let resetOwed: boolean
    if (state.writerSessionID === sessionID) {
        // Policy history is not undone: a vanished/older compaction never lowers M.
        resetOwed = latest !== null && latest > old
    } else {
        if (view.fork) state.normalizationsAdoptedThrough = Math.min(state.normalizationsAdoptedThrough, view.revision)
        // R-70: R-50's writer stamp cannot promote a foreign template fact into
        // our revision space. Its next real write carries the unknown forward.
        state.labelTemplateBase = null
        state.labelTemplateHash = null
        // Exact for an immediate writer-parent. A multi-hop or otherwise unknown
        // origin uses -1, deliberately accepting the full policy reset in World A.
        const horizon =
            view.fork && state.writerSessionID === view.fork.parent ? view.fork.through : -1
        resetOwed = latest !== null && latest > Math.min(old, horizon)
        state.compactionProcessedSeq = latest
    }
    if (resetOwed) {
        state.initControlRecord = null
        state.initManagementUsedThisEpoch = false
        state.capacityManagementOccurred = false
        state.resetNoticeShown = false
        // No governing figure exists on this path, so nothing is re-anchored from a row position or a
        // stale reading: the anchor is unestablished and the next governing figure seeds it with
        // counter 0 (v1's deferred clean-count re-anchor; a Phase B binding condition).
        state.accumulationAnchor = null
        state.compactionProcessedSeq = latest
    }
    // User1100 adopts CP-036 §8.3: a fresh fork inherits no child-local reset
    // evidence or notice history; resetCount stays a non-authorizing diagnostic.
    // Check provenance BEFORE the writer stamp. This is not R-50's compaction
    // reset: its marker/horizon rule above and every other policy slot stay intact.
    if (view.fork && state.writerSessionID !== sessionID) {
        state.capacityManagementOccurred = false
        state.resetNoticeShown = false
    }
    // Memory is ready for a compiler batch as its first real write. When no reset
    // is owed this alone causes NO commit: stored provenance remains until a write.
    state.writerSessionID = sessionID
    let pending = pricing ? [] : pendingIcmV2Normalizations(view, state)
    if (pending.length) {
        // Materialized pre-handover products are historical, not a current pricing
        // obligation. Keep their original statistics/proof, not a live retry wedge.
        view = scopeToHandover(view, await readHandoverBoundary(context, sessionID, view))
        pending = pendingIcmV2Normalizations(view, state)
    }
    if (!pending.length) return { state, resetOwed, normalizations: [] as readonly IcmV2NormalizationValue[] }
    const read = normalizationReaders.get(context)
    if (!read) {
        if (pending.some((commit) => commit.revision > state.normalizationsAdoptedThrough))
            throw new Error("ICM normalized state requires the activation's accepted-revision accounting")
        return { state, resetOwed, normalizations: [] as readonly IcmV2NormalizationValue[] }
    }
    const normalizations = await read(sessionID, view, state, operation)
    return { state: normalizations.at(-1)?.value.state ?? state, resetOwed, normalizations }
}
