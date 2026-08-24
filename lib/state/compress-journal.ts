import type {
    CommitBoundary,
    CompressJournal,
    CompressJournalRecord,
    CompressSummary,
    DerivedCompressionView,
    ExactCompressCommitRecord,
    LegacyCompressRecord,
    RawMessageIndex,
} from "./types"
import { computeStoredSummaryFingerprint } from "./fingerprints"

/**
 * CP-038 §2.15 — the compression journal: graph validation (CJ-4), survival-filtered
 * replay (CJ-1), renderability fail-closed (CJ-7), and the derived compression view every
 * consumer reads instead of flat state (CQ-11).
 *
 * The inversion this replaces, established at the current source:
 *   - `upsertCompressedSummary` DESTRUCTIVELY removes consumed predecessors
 *     (`compress-utils.ts:518`), so a stacked compress loses the block it folded in.
 *   - `allocateBlockId` is `max(ACTIVE)+1` (`:486-498`), so a consumed block's ID is
 *     reusable — F-51.
 *   - commit writes flat summaries/message marks directly (`staged-queue.ts:150-164`).
 *
 * Here the records are append-only and the active set is DERIVED by replay. Undo needs no
 * inverse operation: a record whose commit did not survive post-cleanup raw is simply
 * skipped, and everything it consumed is therefore never removed.
 *
 * Deep stack, stated because it is the case that looks like it needs special handling and
 * does not: `b1 → b2 → b3`, undo only b3 ⇒ active `{b2}` — NOT `{b1, b2}`. b3 is skipped so
 * b1 is never re-added; b2 survives and consumed b1, so b1 left the active set when b2 was
 * processed. If b2's boundary later disappears, b1 can re-enter if it survives.
 */

/** CJ-7: an active record cannot be rendered, so ICM must abort before provider conversion. */
export class UnrenderableCompressionError extends Error {
    constructor(message: string, readonly blockId: number) {
        super(`${message} (block b${blockId})`)
        this.name = "UnrenderableCompressionError"
    }
}

/** CJ-4: the persisted graph is malformed. Binder and loader raise the same failure. */
export class CompressionGraphError extends Error {
    constructor(message: string, readonly blockId?: number) {
        super(blockId === undefined ? message : `${message} (block b${blockId})`)
        this.name = "CompressionGraphError"
    }
}

export interface ReplayInput {
    journal: CompressJournal
    /** CJ-8: v3 omit set, seeded once, ALWAYS unioned into the derived omit set. */
    legacyCompressedMessageIds: readonly string[]
    raw: RawMessageIndex
    commitSurvives: (commit: CommitBoundary) => boolean
}

export interface ReplayResult {
    activeBlocks: Map<number, CompressSummary>
    omittedMessageIds: Set<string>
    /** Records skipped because their commit did not survive — i.e. undone. */
    skippedBlockIds: number[]
}

function isExact(record: CompressJournalRecord): record is ExactCompressCommitRecord {
    return record.kind === "exact-compress"
}

function toSummary(record: CompressJournalRecord): CompressSummary {
    return {
        blockId: record.createdBlockId,
        anchorMessageId: record.anchorMessageId,
        summary: record.storedSummary,
    }
}

/**
 * CJ-4 — the ONE graph validator, run by both the binder (before persisting a candidate)
 * and the loader (before trusting persisted state). Running the same function on both
 * sides is the point: a graph that could be written but not read is the failure mode this
 * prevents.
 */
export function validateCompressionGraph(
    journal: CompressJournal,
    options: { nextCompressBlockId?: number } = {},
): void {
    const byBlockId = new Map<number, CompressJournalRecord>()

    for (const record of journal) {
        const id = record.createdBlockId
        if (!Number.isSafeInteger(id) || id < 1) {
            throw new CompressionGraphError(`block id must be a positive safe integer, got ${String(id)}`)
        }
        if (options.nextCompressBlockId !== undefined && id >= options.nextCompressBlockId) {
            throw new CompressionGraphError(
                `block id ${id} is not below the high-water mark ${options.nextCompressBlockId}`,
                id,
            )
        }
        if (byBlockId.has(id)) {
            // EX-3's legacy collision surfaces here rather than being silently absorbed by a
            // Map overwrite downstream.
            throw new CompressionGraphError(`duplicate block id`, id)
        }
        byBlockId.set(id, record)
    }

    for (const record of journal) {
        if (!isExact(record)) continue
        validateExactRecordTopology(record)

        for (const edge of record.consumedBlocks) {
            if (edge.blockId === record.createdBlockId) {
                throw new CompressionGraphError(`record consumes itself`, record.createdBlockId)
            }
            if (edge.blockId > record.createdBlockId) {
                // Forward edges would make replay order meaningless.
                throw new CompressionGraphError(
                    `record consumes higher block b${edge.blockId}`,
                    record.createdBlockId,
                )
            }
            const producer = byBlockId.get(edge.blockId)
            if (!producer) {
                throw new CompressionGraphError(
                    `record consumes missing block b${edge.blockId}`,
                    record.createdBlockId,
                )
            }
            if (producer.kind !== edge.producerKind) {
                throw new CompressionGraphError(
                    `consumed block b${edge.blockId} producer kind mismatch: expected ${edge.producerKind}, found ${producer.kind}`,
                    record.createdBlockId,
                )
            }
            if (producer.anchorMessageId !== edge.anchorMessageId) {
                throw new CompressionGraphError(
                    `consumed block b${edge.blockId} anchor mismatch`,
                    record.createdBlockId,
                )
            }
            if (computeStoredSummaryFingerprint(producer.storedSummary) !== edge.storedSummaryFingerprint) {
                throw new CompressionGraphError(
                    `consumed block b${edge.blockId} summary fingerprint mismatch`,
                    record.createdBlockId,
                )
            }
        }
    }
}

function validateExactRecordTopology(record: ExactCompressCommitRecord): void {
    const id = record.createdBlockId
    const selected = record.selectedSourceMessageIds
    const selectedSet = new Set(selected)
    if (selectedSet.size !== selected.length) {
        throw new CompressionGraphError(`selectedSourceMessageIds contains duplicates`, id)
    }

    // CJ-4.1: the selected set is the partition domain — removable and retained partition it
    // disjointly and exhaustively.
    const removable = new Set(record.removableMessageIds)
    const retained = new Set(record.retainedMessageIds)
    for (const messageId of removable) {
        if (retained.has(messageId)) {
            throw new CompressionGraphError(
                `message ${messageId} is both removable and retained`,
                id,
            )
        }
        if (!selectedSet.has(messageId)) {
            throw new CompressionGraphError(`removable message ${messageId} is not selected`, id)
        }
    }
    for (const messageId of retained) {
        if (!selectedSet.has(messageId)) {
            throw new CompressionGraphError(`retained message ${messageId} is not selected`, id)
        }
    }
    if (removable.size + retained.size !== selectedSet.size) {
        throw new CompressionGraphError(
            `selected messages are not exhaustively partitioned into removable and retained`,
            id,
        )
    }

    // CJ-4.2: a retained parent may not also be omitted.
    for (const messageId of record.omittedMessageIds) {
        if (retained.has(messageId)) {
            throw new CompressionGraphError(`retained parent ${messageId} is also omitted`, id)
        }
    }
    const omitted = new Set(record.omittedMessageIds)
    if (omitted.size !== record.omittedMessageIds.length) {
        throw new CompressionGraphError(`omittedMessageIds contains duplicates`, id)
    }
    for (const messageId of removable) {
        if (!omitted.has(messageId)) {
            throw new CompressionGraphError(
                `removable message ${messageId} is missing from omittedMessageIds`,
                id,
            )
        }
    }

    // CJ-4.3: preserve evidence names retained parents; the anchor is a real selected member.
    for (const evidence of record.preserveEvidence) {
        if (!retained.has(evidence.parentMessageId)) {
            throw new CompressionGraphError(
                `preserve evidence names ${evidence.parentMessageId}, which is not retained`,
                id,
            )
        }
    }
    if (!record.anchorMessageId) {
        throw new CompressionGraphError(`record has no anchor`, id)
    }
}

/**
 * CJ-1 — survival-filtered replay.
 *
 * Legacy records form the ordered base (ascending `createdBlockId`); they are always
 * "surviving" because `legacy-unanchored` carries no commit proof to test (D-D). Exact
 * records are then walked in authored order, which for block-creating records is realized
 * by ascending `createdBlockId` (CJ-2 allocates in authored order and never reuses).
 */
export function replayCompressionJournal(input: ReplayInput): ReplayResult {
    const legacy: LegacyCompressRecord[] = []
    const exact: ExactCompressCommitRecord[] = []
    for (const record of input.journal) {
        if (isExact(record)) exact.push(record)
        else legacy.push(record)
    }

    legacy.sort((a, b) => a.createdBlockId - b.createdBlockId)
    exact.sort((a, b) => a.createdBlockId - b.createdBlockId)

    const activeBlocks = new Map<number, CompressSummary>()
    for (const record of legacy) activeBlocks.set(record.createdBlockId, toSummary(record))

    const omittedMessageIds = new Set<string>(input.legacyCompressedMessageIds)
    const skippedBlockIds: number[] = []

    for (const record of exact) {
        if (!input.commitSurvives(record.commit)) {
            // THE UNDO. No inverse operation exists or is needed: the record's effects were
            // never materialized in this pass, so whatever it consumed simply stays active.
            skippedBlockIds.push(record.createdBlockId)
            continue
        }

        for (const edge of record.consumedBlocks) activeBlocks.delete(edge.blockId)
        activeBlocks.set(record.createdBlockId, toSummary(record))
        for (const messageId of record.omittedMessageIds) omittedMessageIds.add(messageId)
    }

    return { activeBlocks, omittedMessageIds, skippedBlockIds }
}

/**
 * CJ-7 — fail closed BEFORE model conversion.
 *
 * Note the deliberate asymmetry: arbitrary missing source that does not break renderability
 * is not an error at all. The block stays active and CJ-6 governs what a later restore
 * yields. Only a missing anchor, an invalid stored summary, or an unresolved anchor
 * collision reaches here.
 */
export function assertRenderable(
    activeBlocks: ReadonlyMap<number, CompressSummary>,
    raw: RawMessageIndex,
): void {
    const anchors = new Map<string, number>()
    for (const [blockId, summary] of activeBlocks) {
        if (typeof summary.summary !== "string" || summary.summary.length === 0) {
            throw new UnrenderableCompressionError("stored summary is empty or invalid", blockId)
        }
        if (!summary.anchorMessageId || !raw.messagesById.has(summary.anchorMessageId)) {
            throw new UnrenderableCompressionError(
                `anchor message ${summary.anchorMessageId} is absent from post-cleanup raw`,
                blockId,
            )
        }
        const existing = anchors.get(summary.anchorMessageId)
        if (existing !== undefined) {
            // EX-2(ii): two active blocks on one anchor previously collapsed silently,
            // because summary resolution was a `.find()` on anchorMessageId. Failing closed
            // converts a silent render-order collapse into a rejected graph.
            throw new UnrenderableCompressionError(
                `anchor ${summary.anchorMessageId} is shared with active block b${existing}`,
                blockId,
            )
        }
        anchors.set(summary.anchorMessageId, blockId)
    }
}

/**
 * The derived view every consumer reads (CQ-11). `compressSummaries` and compress-induced
 * flat message marks become process-local caches, never authority.
 *
 * `enforceRenderability` distinguishes the two regimes, and the distinction is CJ-7's own:
 * it fires **"before model conversion"**. The authoritative transform sees the whole
 * post-cleanup conversation, so an active block whose anchor is absent there is genuine
 * anchor loss and must fail closed. A SPECULATIVE valuation runs `applyManagement` over a
 * message SUBSET, where a block anchored outside the subset is absent by construction and
 * simply out of scope — it renders nothing, exactly as it did before. Treating that as
 * corruption would make every range estimate throw.
 */
export function deriveCompressionView(
    input: ReplayInput & { enforceRenderability?: boolean },
): DerivedCompressionView {
    const { activeBlocks, omittedMessageIds } = replayCompressionJournal(input)
    if (input.enforceRenderability !== false) assertRenderable(activeBlocks, input.raw)

    // A call whose parent message is omitted is bodyless-by-compression (AM-5's
    // `compressed-parent`), derived rather than separately tracked.
    const compressedParentCallIds = new Set<string>()
    for (const [callID, located] of input.raw.toolsByCallId) {
        if (omittedMessageIds.has(located.parentMessageId)) compressedParentCallIds.add(callID)
    }

    return { omittedMessageIds, compressedParentCallIds, activeBlocks }
}

// --- Whole-parent compress disposition (§2.11's parent column) ---------------

/**
 * Why this is a SEPARATE api from `classifyOperation`: §2.11's whole-parent compress column
 * is not an operation over an output *body*, so folding it into the body-operation
 * classifier would make that resolver neither total nor single-valued over one domain.
 * §2.13's consumer table routes compress through `deriveCompressionView` +
 * `getParentDisposition` for exactly this reason.
 */
export type ParentDisposition =
    | { kind: "removable" }
    | { kind: "retained"; reason: "configured-protection" | "authored-preserve" | "synthetic" }
    | { kind: "absent" }

export interface ParentDispositionInput {
    parentMessageId: string
    raw: RawMessageIndex
    /** Occurrences in this parent that are still protected — i.e. NOT promoted this phase. */
    unpromotedProtectedCallIds: ReadonlySet<string>
    /** Call IDs the compress author explicitly marked `preserve`. */
    preservedCallIds: ReadonlySet<string>
    /** Synthetic/ignored messages (an injected summary block) are never folded again. */
    isSynthetic: boolean
}

export function getParentDisposition(input: ParentDispositionInput): ParentDisposition {
    if (!input.raw.messagesById.has(input.parentMessageId)) return { kind: "absent" }
    if (input.isSynthetic) return { kind: "retained", reason: "synthetic" }

    const parent = input.raw.messagesById.get(input.parentMessageId)!
    for (const part of parent.parts ?? []) {
        if (part.type !== "tool") continue
        const callID = (part as { callID?: string }).callID
        if (!callID) continue
        // CQ-5: `preserve` retains the WHOLE parent, not just the marked occurrence.
        if (input.preservedCallIds.has(callID)) {
            return { kind: "retained", reason: "authored-preserve" }
        }
        if (input.unpromotedProtectedCallIds.has(callID)) {
            return { kind: "retained", reason: "configured-protection" }
        }
    }
    return { kind: "removable" }
}

// --- v3 bridge ---------------------------------------------------------------

/**
 * CJ-8's bridge: today's blocks carry no per-block commit or source proof, so they become
 * `legacy-compress` records with `commit:{kind:'legacy-unanchored'}` — always surviving,
 * never exact-undoable. Exact undo begins with post-v4 records.
 *
 * This is the IN-MEMORY adapter that lets replay reproduce current behaviour before any
 * exact record exists; the persisted v3→v4 migration (§16, including two-pass legacy
 * block-ID assignment for EX-3) lands with persistence.
 */
export function legacyRecordsFromV3(summaries: readonly CompressSummary[]): LegacyCompressRecord[] {
    return summaries.map((summary) => ({
        kind: "legacy-compress" as const,
        createdBlockId: summary.blockId,
        anchorMessageId: summary.anchorMessageId,
        storedSummary: summary.summary,
        commit: { kind: "legacy-unanchored" as const },
        originProof: {
            kind: "legacy-migration" as const,
            // The persisted migration computes a deterministic fingerprint over the record's
            // migration bytes plus floor evidence (§16 step 3). The in-memory bridge has no
            // floor evidence to bind and never persists, so it carries the empty proof
            // rather than fabricating an origin it cannot reproduce.
            originMigrationFingerprint: "",
        },
        forkLineage: [],
        recordIntegrityFingerprint: "",
    }))
}
