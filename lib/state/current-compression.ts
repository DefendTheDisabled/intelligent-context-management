import type { RawMessageIndex, SessionState, WithParts } from "./types"
import { deriveCompressionSnapshot, type CompressionSnapshot } from "./compress-journal"
import { candidateCompressionProjection } from "./compression-projection"
import { candidateCommitSurvival } from "./output-authority-candidate-render"
import { computeOrderedPartIdsFingerprint } from "./fingerprints"
import { buildRawMessageIndex } from "../messages/active-representation"

type CompressionAuthorityState = Pick<SessionState, "outputAuthority"> &
    Partial<Pick<SessionState, "unrenderableBlocksWarned">>

export type CurrentCompressionSnapshot = CompressionSnapshot & {
    readonly commitSurvives: ReturnType<typeof candidateCommitSurvival>
    readonly authority: SessionState["outputAuthority"]
    readonly source: WithParts[] | RawMessageIndex
    readonly mode: "certifying" | "non-certifying"
}

/** One invocation-local raw/graph snapshot for rendering, body/count visibility and preparation.
 * An existing raw index may be supplied only for that same authoritative transcript. No cache
 * of summaries, graph records without survival, or speculative subset certifies block reach. */
export function deriveCurrentCompressionSnapshot(
    state: CompressionAuthorityState,
    messages: WithParts[] | RawMessageIndex,
    mode: "certifying" | "non-certifying" = "certifying",
): CurrentCompressionSnapshot {
    const raw = Array.isArray(messages) ? buildRawMessageIndex(messages) : messages
    const survives = candidateCommitSurvival(raw, computeOrderedPartIdsFingerprint)
    const snapshot = deriveCompressionSnapshot({
        journal: candidateCompressionProjection(state.outputAuthority.records),
        legacyCompressedMessageIds: state.outputAuthority.legacyCompressedMessageIds,
        raw,
        commitSurvives: survives,
        mode,
        alreadyWarnedBlockIds: state.unrenderableBlocksWarned ?? new Set<number>(),
    })
    return { ...snapshot, commitSurvives: survives, authority: state.outputAuthority, source: messages, mode }
}

/** Reuse only a certified view of this invocation's unchanged source and graph. Callers keep
 * those inputs immutable until the synchronous consumers finish; this identity fence detects
 * replacement, not arbitrary in-place host mutation. Fresh calls never consult a prior cache. */
export function certifiedCurrentCompressionSnapshot(
    state: CompressionAuthorityState,
    source: WithParts[] | RawMessageIndex,
    existing?: CurrentCompressionSnapshot,
): CurrentCompressionSnapshot {
    if (!existing) return deriveCurrentCompressionSnapshot(state, source)
    if (existing.mode !== "certifying" || existing.authority !== state.outputAuthority ||
        (existing.source !== source && existing.raw !== source)) {
        throw new Error("Current compression snapshot does not match the authoritative raw/graph")
    }
    return existing
}
