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
 * of summaries, graph records without survival, or speculative subset certifies block reach.
 *
 * `survivalSource` separates the two domains a subset render conflates. Commit survival is a
 * fact about the AUTHORITATIVE transcript — whether the message that executed an operation is
 * still there — while `messages` is only the population being rendered and counted. A
 * non-certifying subset pass therefore supplies the full transcript here; keying survival on its
 * own subset instead declares every operation whose executor sits outside the subset dead, and
 * resurrects the raw body it had already replaced (Gate C B1). It is rejected in certifying
 * mode by construction: the authoritative render's population IS its survival domain, so a
 * second domain there could only mean the two had drifted apart. */
export function deriveCurrentCompressionSnapshot(
    state: CompressionAuthorityState,
    messages: WithParts[] | RawMessageIndex,
    mode: "certifying" | "non-certifying" = "certifying",
    survivalSource?: WithParts[] | RawMessageIndex,
): CurrentCompressionSnapshot {
    if (survivalSource !== undefined && mode === "certifying") {
        throw new Error("A certifying compression snapshot renders its own survival domain")
    }
    const raw = Array.isArray(messages) ? buildRawMessageIndex(messages) : messages
    const survivalRaw =
        survivalSource === undefined
            ? raw
            : Array.isArray(survivalSource)
              ? buildRawMessageIndex(survivalSource)
              : survivalSource
    const survives = candidateCommitSurvival(survivalRaw, computeOrderedPartIdsFingerprint)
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

/** fu1 F1: a management tool reuses the certified snapshot its policy read already derived over the
 * same graph and raw array (nothing after that derivation in the read changes either), instead of
 * replaying it again. A read that supplies none, or a replaced graph or array, derives as before. */
export function policyReadSnapshot(
    state: CompressionAuthorityState,
    messages: WithParts[],
    existing: CurrentCompressionSnapshot | undefined,
): CurrentCompressionSnapshot {
    return isPolicyReadSnapshot(existing, state, messages) ? existing : deriveCurrentCompressionSnapshot(state, messages)
}

export function isPolicyReadSnapshot(
    existing: CurrentCompressionSnapshot | undefined,
    state: CompressionAuthorityState,
    messages: WithParts[],
): existing is CurrentCompressionSnapshot {
    return existing?.mode === "certifying" && existing.authority === state.outputAuthority && existing.source === messages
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
