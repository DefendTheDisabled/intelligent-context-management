/**
 * CP-ctx-068 R3 — has the restored state already processed the transcript's latest completed
 * compaction? Decided from what the saved state holds, never from a new saved field.
 *
 * A reset matters through what it erases, and the management entries classified here are what
 * it erases. The two possible histories leave different entries:
 *
 *  - NOT YET PROCESSED: every entry predates the summary S. (The compaction request's own
 *    transform runs on the history before S, so even an overflow commit made there names an
 *    older message.)
 *  - PROCESSED: `resetOnCompaction` emptied every store, so each entry the state holds was
 *    authored afterwards — at or after S's creation time T — and an entry that records no
 *    authoring time was built from the post-compaction view, which shows nothing older than
 *    `hiddenBefore`.
 *
 * So:
 *  - An entry that records WHEN it was authored votes by that time: before T votes `pre`, at or
 *    after T votes `post`. Its references are not consulted.
 *  - An entry that records no authoring time votes `pre` when a message it names (a target, an
 *    anchor, an omitted message) is in the transcript and older than `hiddenBefore`; otherwise it
 *    does not vote. A MISSING message is never a pre vote: the `filterCompacted` view hides
 *    messages and a revert removes them.
 *
 * Any pre vote → 0 (the caller's `checkSession` resets). Otherwise any post vote → T. With no
 * votes, the validated saved binding decides: T when its reading was created at or after T,
 * else 0.
 *
 * Creation times, never array positions: restore callers pass storage order or the transform's
 * `filterCompacted` view, which moves the retained tail after the summary, and a fork copies
 * `time.created` unchanged. Pure; no I/O and no mutation.
 */
import type {
    AcceptedReadingBinding,
    CommitBoundary,
    InitControlRecord,
    Manage,
    OverflowWithheldRegionEntry,
    WithParts,
} from "./types"
import type { OutputAuthorityCandidateGraph } from "./output-authority-candidate-graph"
import { findLatestCompletedCompaction, type CompletedCompaction } from "./compaction-timestamp"

export interface CompactionWitnessInput {
    readonly outputAuthority: OutputAuthorityCandidateGraph
    readonly manage: Pick<Manage, "regionRevisions" | "regionEvidence">
    readonly overflowWithheldCallIds: Iterable<string>
    readonly overflowWithheldOutputs: ReadonlyMap<string, unknown>
    readonly overflowWithheldRegions: ReadonlyMap<string, OverflowWithheldRegionEntry>
    readonly initControlRecord: InitControlRecord | null
    readonly acceptedReadingBinding: AcceptedReadingBinding | null
}

export type CompactionWitnessBasis =
    | "no-completed-compaction"
    | "pre-vote"
    | "post-vote"
    | "binding-after-summary"
    | "binding-before-summary"

export interface CompactionWitnessDecision {
    /** The value to seed as `lastCompaction`: T when processed, 0 when `checkSession` must reset. */
    readonly lastCompaction: number
    readonly basis: CompactionWitnessBasis
    readonly compaction: CompletedCompaction | null
    readonly preVotes: number
    readonly postVotes: number
}

interface TranscriptIndex {
    readonly createdById: ReadonlyMap<string, number>
    readonly parentByCallId: ReadonlyMap<string, string>
}

function positiveTime(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

function indexTranscript(messages: readonly WithParts[]): TranscriptIndex {
    const createdById = new Map<string, number>()
    const parentByCallId = new Map<string, string>()
    for (const message of messages) {
        const id = message?.info?.id
        if (typeof id !== "string" || createdById.has(id)) continue
        createdById.set(id, positiveTime(message.info.time?.created))
        for (const part of Array.isArray(message.parts) ? message.parts : []) {
            const callID = (part as { type?: unknown; callID?: unknown }).callID
            if ((part as { type?: unknown }).type === "tool" && typeof callID === "string" && !parentByCallId.has(callID)) {
                parentByCallId.set(callID, id)
            }
        }
    }
    return { createdById, parentByCallId }
}

/**
 * The authoring time an entry records: the first nonzero of its authored key's message time, a
 * request-tail commit's own message time, and the creation time of the message its commit or
 * invoker names when that message is in the transcript. 0 means "records none".
 */
function authoringTime(
    index: TranscriptIndex,
    authoredKey: { messageCreatedAt?: unknown } | undefined,
    commit: CommitBoundary | { messageId?: unknown; kind?: unknown } | undefined,
): number {
    const keyed = positiveTime(authoredKey?.messageCreatedAt)
    if (keyed) return keyed
    if (commit && (commit as { kind?: unknown }).kind === "request-tail") {
        const tail = positiveTime((commit as { messageCreatedAt?: unknown }).messageCreatedAt)
        if (tail) return tail
    }
    const messageId = (commit as { messageId?: unknown } | undefined)?.messageId
    return typeof messageId === "string" ? (index.createdById.get(messageId) ?? 0) : 0
}

function parentOfRegionKey(key: string): string | null {
    try {
        const parsed: unknown = JSON.parse(key)
        return Array.isArray(parsed) && typeof parsed[1] === "string" ? parsed[1] : null
    } catch {
        return null
    }
}

export function decideRestoredCompaction(
    messages: readonly WithParts[],
    input: CompactionWitnessInput,
): CompactionWitnessDecision {
    const compaction = findLatestCompletedCompaction(messages)
    if (!compaction) {
        return { lastCompaction: 0, basis: "no-completed-compaction", compaction: null, preVotes: 0, postVotes: 0 }
    }
    const T = compaction.created
    const index = indexTranscript(messages)
    let preVotes = 0
    let postVotes = 0

    const timed = (time: number): void => {
        if (time < T) preVotes++
        else postVotes++
    }
    /** No authoring time: pre only on a named message present and older than `hiddenBefore`. */
    const byReference = (messageIds: Iterable<string | null | undefined>): void => {
        for (const id of messageIds) {
            if (typeof id !== "string") continue
            const created = index.createdById.get(id)
            if (created !== undefined && created < compaction.hiddenBefore) {
                preVotes++
                return
            }
        }
    }
    const entry = (
        authoredKey: { messageCreatedAt?: unknown } | undefined,
        commit: CommitBoundary | undefined,
        names: () => Iterable<string | null | undefined>,
    ): void => {
        const time = authoringTime(index, authoredKey, commit)
        if (time) timed(time)
        else byReference(names())
    }
    const parentOf = (callId: string): string | null => index.parentByCallId.get(callId) ?? null

    // Compression records: exact compresses, block removals, degraded/v3 legacy compresses.
    for (const record of input.outputAuthority.records) {
        if (record.kind === "recorded-v6-exact-compress") {
            const r = record.record as unknown as {
                authoredKey?: { messageCreatedAt?: unknown }
                commit?: CommitBoundary
                anchorMessageId: string
                selectedSourceMessageIds: string[]
                removableMessageIds: string[]
                omittedMessageIds: string[]
                retainedMessageIds: string[]
            }
            entry(r.authoredKey, r.commit, () => [
                r.anchorMessageId,
                ...r.omittedMessageIds,
                ...r.selectedSourceMessageIds,
                ...r.removableMessageIds,
                ...r.retainedMessageIds,
            ])
        } else if (record.kind === "exact-compress") {
            entry(record.authoredKey, record.commit, () => [
                record.anchorMessageId,
                ...record.omittedMessageIds,
                ...record.selectedSourceMessageIds,
                ...record.removableMessageIds,
                ...record.retainedMessageIds,
            ])
        } else if (record.kind === "block-removal") {
            entry(record.authoredKey, record.commit, () =>
                record.consumedBlocks.map((edge) => edge.anchorMessageId),
            )
        } else {
            // `legacy-compress`: a `legacy-unanchored` commit records no authoring time.
            entry(undefined, record.commit, () => [
                record.anchorMessageId,
                ...(record.consumedBlocks ?? []).map((edge) => edge.anchorMessageId),
            ])
        }
    }
    // The legacy omit floor: each ID names an omitted message and records no time.
    for (const id of input.outputAuthority.legacyCompressedMessageIds) byReference([id])
    // Output revision streams (and migration barriers, which carry no authored key).
    for (const [callId, stream] of Object.entries(input.outputAuthority.outputs.revisions)) {
        for (const revision of stream.revisions) {
            const authoredKey = "authoredKey" in revision ? revision.authoredKey : undefined
            entry(authoredKey, revision.commit as CommitBoundary, () => [parentOf(callId)])
        }
    }
    // Unresolved legacy baselines record no authoring time; they name their target.
    for (const baseline of input.outputAuthority.outputs.unresolvedLegacyOutputBaselines) {
        byReference([parentOf(baseline.callId)])
    }
    // Async-region revisions carry an authored key; evidence records no time.
    for (const [key, revisions] of Object.entries(input.manage.regionRevisions)) {
        const target = input.manage.regionEvidence[key as keyof typeof input.manage.regionEvidence]
        const parent = target?.target.parentMessageId ?? parentOfRegionKey(key)
        for (const revision of revisions) entry(revision.authoredKey, revision.commit, () => [parent])
    }
    for (const [key, evidence] of Object.entries(input.manage.regionEvidence)) {
        byReference([evidence?.target?.parentMessageId ?? parentOfRegionKey(key)])
    }
    // Withholding entries record no authoring time; they name the withheld output's parent.
    const withheld = new Set<string>(input.overflowWithheldCallIds)
    for (const callId of input.overflowWithheldOutputs.keys()) withheld.add(callId)
    for (const callId of withheld) byReference([parentOf(callId)])
    for (const region of input.overflowWithheldRegions.values()) byReference([region.parentMessageId])
    // The init control record: its invoker's message time when that message is present.
    if (input.initControlRecord) {
        entry(undefined, input.initControlRecord.invoker, () => [input.initControlRecord!.invoker.messageId])
    }

    if (preVotes > 0) {
        return { lastCompaction: 0, basis: "pre-vote", compaction, preVotes, postVotes }
    }
    if (postVotes > 0) {
        return { lastCompaction: T, basis: "post-vote", compaction, preVotes, postVotes }
    }
    const binding = input.acceptedReadingBinding
    const bindingCreated = binding
        ? (positiveTime(index.createdById.get(binding.reading.messageId)) ||
          positiveTime(binding.reading.timeCreated))
        : 0
    return bindingCreated > 0 && bindingCreated >= T
        ? { lastCompaction: T, basis: "binding-after-summary", compaction, preVotes, postVotes }
        : { lastCompaction: 0, basis: "binding-before-summary", compaction, preVotes, postVotes }
}
