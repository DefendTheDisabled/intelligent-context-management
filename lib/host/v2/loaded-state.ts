import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { Reading, View } from "./owner-contract"
import type { RecordCore } from "./records/types"
import { createIcmV2State, decodeIcmV2State } from "./state"

/** R-76: copied readings have a parent's revision clock, even after K-8 is
 * writer-normalized. Only the immediate fork horizon admits reading origin;
 * this is NOT the position/identity rule used to partition presented growth. */
export function admitIcmV2Reading(view: Pick<View, "fork">, reading?: Reading): Reading | undefined {
    if (!reading || !view.fork || reading.seq > view.fork.through) return reading
    const { revision: _revision, attempt: _attempt, ...unbound } = reading
    return unbound
}

/** The single K-8 load path. Its caller supplies one fresh RAW view requested with
 * boundary:"latest", never the serving-model policy population. No write or local
 * reset happens here; the caller commits an owed reset before publishing this state.
 * All later writers consume this normalized, current-session-stamped value. */
export async function loadIcmV2State(
    context: Pick<RecordCore, "bodies">,
    sessionID: Session.ID,
    view: View,
) {
    const state = view.state ? decodeIcmV2State(view.state) : createIcmV2State()
    // Release clears K-8, not historical blocks. Never reuse a live/retired bN.
    for (const record of view.records) {
        const meta = record.meta
        if (
            meta &&
            typeof meta === "object" &&
            "blockId" in meta &&
            typeof meta.blockId === "number" &&
            Number.isSafeInteger(meta.blockId) &&
            meta.blockId > state.blockLabelHighWater
        ) {
            state.blockLabelHighWater = meta.blockId
        }
    }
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
    return { state, resetOwed }
}
