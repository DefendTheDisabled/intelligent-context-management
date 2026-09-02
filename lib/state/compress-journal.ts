import type {
    CommitBoundary,
    CompressJournal,
    CompressJournalRecord,
    CompressSummary,
    ConsumedBlockEvidence,
    DerivedCompressionView,
    ExactCompressCommitRecord,
    LegacyCompressRecord,
    BlockRemovalRecord,
    BlockCreatingRecord,
    RawMessageIndex,
    SessionState,
} from "./types"
import type { CompressionOriginProof } from "./types"
import {
    computeOriginMigrationFingerprint,
    computeRecordIntegrityFingerprint,
    computeStoredSummaryFingerprint,
} from "./fingerprints"

/** CP-ctx-051 §7.1 — capability marker, deliberately not a persisted-version number. */
export const COMPRESSION_OMISSION_AUTHORITY = "journal" as const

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

/**
 * F-17's operator-channel text for per-block suppression.
 *
 * It names the residual rather than eliding it: a suppressed block's omissions cannot be
 * retracted for that block alone, so the covered messages stay compressed while the summary
 * standing in for them stops rendering. That is a real, if transient, gap in what the user can
 * see, and saying "temporarily unavailable" without saying what is unavailable would be the
 * reassuring half of the truth.
 *
 * **The residual is grade-neutral, and this text is right to be.** An exact record carries its
 * own `omittedMessageIds`; a CB-3 legacy record carries no local array, so CP-ctx-051 B1 adopts
 * its direct-plus-ancestry omissions into `legacyCompressedMessageIds`. During the A1→B2
 * transition `legacyOmitFloor` still unions that durable authority with `manage.messageIds`,
 * and `installQueueApplication` still mirrors every commit's direct omissions into the flat
 * cache. Filtering an exact record therefore leaves its mirrored IDs standing; filtering a
 * degraded record leaves its durable floor standing. The floor is computed once before the
 * retry loop and passed unchanged into every re-derive, so either grade has the same residual.
 *
 * The bound that makes the disposition acceptable is unaffected by grade: the source range was
 * already omitted while the block rendered, so suppression costs the summary's RENDERING, not
 * the source's availability.
 */
export function buildUnrenderableBlocksWarning(blockIds: readonly number[]): string {
    const refs = blockIds.map((id) => `b${id}`).join(", ")
    const one = blockIds.length === 1
    return (
        `[ICM] ${one ? "One compressed conversation block" : `${blockIds.length} compressed conversation blocks`} ` +
        `(${refs}) cannot be rendered on this request, so some compressed content is temporarily ` +
        `unavailable: the messages behind ${one ? "it" : "them"} stay compressed while ` +
        `${one ? "its summary is" : "their summaries are"} not shown. Nothing is deleted — ICM keeps the ` +
        `stored ${one ? "summary" : "summaries"}, and a block renders again as soon as its anchor message ` +
        "is present. See the ICM debug log (`Compression block suppressed`) for the cause."
    )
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
    /**
     * Optional because replay itself never reads it — the active set and the omit set are
     * both derived from the journal alone. It is `deriveCompressionView` that needs raw, to
     * enforce renderability and to map calls onto omitted parents, so that function requires
     * it while a bare replay (validation's active-anchor pass) can honestly omit it.
     */
    raw?: RawMessageIndex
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

/** CP-033 §4.5 — the non-creating arm: removes a block, renders none. */
function isBlockRemoval(record: CompressJournalRecord): record is BlockRemovalRecord {
    return record.kind === "block-removal"
}

/**
 * CP-033 §4.5 — the records that produce a rendered block, i.e. the only ones that can be a
 * CONSUMED PRODUCER.
 *
 * `ConsumedBlockEvidence.producerKind` already excludes `block-removal` structurally, and that
 * is not an oversight to paper over: you cannot consume a record that renders nothing. This
 * guard turns that into a type fact at the two sites that build consumption evidence, so the
 * impossibility is enforced by the compiler rather than left as a runtime hope.
 */
export function createsBlock(record: CompressJournalRecord): record is BlockCreatingRecord {
    return record.kind !== "block-removal"
}

/**
 * A legacy record's commit is `legacy-unanchored`, which carries no proof to test (D-D), so it
 * always survives. Everything else is survival-filtered.
 *
 * Stated as "is legacy" rather than as a list of the kinds that ARE filtered, deliberately: a
 * future arm then defaults to being survival-filtered rather than to always-surviving, and
 * always-surviving is the unsafe default — it would make that kind's effects un-undoable.
 */
function alwaysSurvives(record: CompressJournalRecord): boolean {
    return record.kind === "legacy-compress"
}

function toSummary(record: BlockCreatingRecord): CompressSummary {
    return {
        blockId: record.createdBlockId,
        anchorMessageId: record.anchorMessageId,
        summary: record.storedSummary,
    }
}

/**
 * The context CJ-4 checks need but a record does not carry.
 *
 * Every field is optional and every check it unlocks is skipped without it, so the ONE
 * validator stays one function rather than splitting into a binder copy and a loader copy.
 * The record-local rules — partition, omission algebra, edges, IDs — need no context and
 * always run.
 */
export interface CompressionGraphContext {
    /** CJ-4.4's ceiling. Every created block must sit below the session high-water. */
    nextCompressBlockId?: number
    /**
     * The derived omit set as it stood BEFORE the commit now being bound, with
     * `bindingCommit` naming that commit. Together they make CJ-4.2's `marginal` an
     * EQUALITY for the records this bind is adding.
     *
     * Why this is binder-only, and why the loader genuinely cannot re-derive it: the floor
     * ACCUMULATES. By the time a second commit binds, the first commit's surviving exact
     * record and the derived legacy floor already contribute to the current omit set. A
     * historical record's `marginal` was therefore measured against a strictly smaller set
     * than any later reader can reconstruct, and re-deriving it from today's floor would
     * reject correct records. The record-local half — `marginal ⊆ omitted`, no duplicates —
     * needs no context and always runs.
     */
    preCommitOmittedMessageIds?: ReadonlySet<string>
    /** The commit whose records `preCommitOmittedMessageIds` is the subtrahend for. */
    bindingCommit?: CommitBoundary
    /**
     * Post-cleanup raw. Supplying it enables CJ-4.3's induced-output ownership check, which
     * needs the call→parent map a record deliberately does not duplicate.
     */
    raw?: RawMessageIndex
    /**
     * CJ-4.4's duplicate-active-anchor rule. "Active" is survival-filtered, so the caller
     * passes the same predicate its own replay uses rather than the validator assuming one.
     */
    commitSurvives?: (commit: CommitBoundary) => boolean
}

/**
 * CJ-4 — the ONE graph validator, run by both the binder (before persisting a candidate)
 * and the loader (before trusting persisted state). Running the same function on both
 * sides is the point: a graph that could be written but not read is the failure mode this
 * prevents.
 *
 * That symmetry is also why the checks below are written against the RECORD rather than
 * against the producing code path: the binder's inputs were computed correctly by
 * construction, so every rule here earns its place on the loader's side, where the graph
 * arrives from a sidecar no earlier check has seen.
 */
export function validateCompressionGraph(
    journal: CompressJournal,
    options: CompressionGraphContext = {},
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

    // Edges are validated for the WHOLE journal before any record's derived sets, and the
    // ordering is load-bearing rather than stylistic: CJ-4.2's omission algebra INHERITS
    // from consumed producers, so asking whether a record's `omittedMessageIds` is the right
    // union is only meaningful once the edges naming those producers are known to be sane.
    // Interleaved, a forward or mis-typed edge would surface as a confusing omission
    // mismatch instead of as the edge defect it is.
    for (const record of journal) {
        // CJ-4.4's edge rules bind EVERY record that carries edges, not only exact ones.
        // A CB-3 degraded successor is a `legacy-compress` record with real consumed edges
        // (F-1's fix), and replay honours those edges exactly as it honours an exact
        // record's — so leaving them unvalidated would leave a live consumption path
        // outside the one validator both sides run.
        for (const edge of record.consumedBlocks ?? []) {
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

    for (const record of journal) {
        if (isExact(record)) validateExactRecordTopology(record, byBlockId, options.raw)
        else if (isBlockRemoval(record)) validateRemovalRecordTopology(record)
    }

    validateCommitGroups(journal, options.preCommitOmittedMessageIds, options.bindingCommit)

    if (options.commitSurvives) assertUniqueActiveAnchors(journal, options.commitSurvives)
}

/**
 * A stable identity for ONE application's commit, so CJ-3 siblings group together.
 *
 * `legacy-unanchored` returns null deliberately: every migrated and every degraded record
 * carries that same bare boundary, so it identifies no single application. Grouping on it
 * would make unrelated records look like siblings and CQ-4 would reject valid history.
 */
function commitIdentityKey(commit: CommitBoundary): string | null {
    switch (commit.kind) {
        case "legacy-unanchored":
            return null
        case "legacy-message":
            return `legacy-message\u0000${commit.messageId}`
        case "tool-call":
            return `tool-call\u0000${commit.messageId}\u0000${commit.partId}\u0000${commit.callId}`
        case "after-part":
            return `after-part\u0000${commit.messageId}\u0000${commit.partId}`
        case "request-tail":
            return (
                `request-tail\u0000${commit.messageId}\u0000${commit.tailPartId}` +
                `\u0000${commit.tailPartIndex}\u0000${commit.orderedPartIdsFingerprint}`
            )
    }
}

/**
 * The two rules that are properties of a COMMIT rather than of a record.
 *
 * **CQ-4 (§6.1 step 10's "overlap").** CJ-4.5 scopes disjointness to *"concurrently staged
 * selected raw intervals against one pre-commit view"* — and CJ-3 makes "concurrently
 * staged" observable in the graph as "carrying the same commit boundary". Historical
 * overlap across commits stays legal, which is what stacked compression is.
 *
 * `compress.ts` already rejects the same overlap at STAGE time
 * (`validateNoStagedCompressOverlap`), and that remains CQ-4's home for the agent-facing
 * error. This is not a second definition of the agent's rule: the loader never runs
 * staging, so a persisted graph carrying two overlapping siblings would otherwise reach
 * replay unchallenged — where their summaries transclude the same source twice and undoing
 * one leaves the other still omitting it.
 *
 * **CJ-4.2's `marginal` equality.** `marginallyNewlyOmittedMessageIds = omittedMessageIds −
 * preCommitDerivedOmitSet`. That subtrahend is uniform across one commit's records — bind
 * computes it once and applies it to every draft — so it is checkable exactly for the
 * commit being bound, and only there.
 *
 * It is NOT reconstructible for a historical record, and the reason is worth stating
 * because the arithmetic looks re-derivable and is not. The current derived omit set
 * accumulates surviving exact-record contributions plus durable legacy-floor authority, so a
 * later reader's subtrahend already contains omissions an earlier record measured itself
 * against. Re-deriving `marginal` from it would
 * compute the empty set and reject correct records — which is precisely what a first draft
 * of this function did, and what two stacked-commit fixtures caught.
 */
function validateCommitGroups(
    journal: CompressJournal,
    preCommitOmittedMessageIds: ReadonlySet<string> | undefined,
    bindingCommit: CommitBoundary | undefined,
): void {
    // CP-033 §4.5 — grouped over EVERY kind that carries a real commit, not only exact records.
    // A removal and a compression in the same commit can both name one block, and that is a
    // genuine double-consumption: replay would delete it twice and undo could not say which
    // record owned it.
    //
    // This used to add *"Stage-time checks reject the reachable route, but this validator is
    // what the LOADER runs over a persisted graph it has never seen"*. The first clause was
    // FALSE when written and is corrected rather than quietly deleted, because it was doing
    // work: it licensed treating this function as loader-only. `compress.ts` checked staged
    // ownership only on the `replace` path, so `prune bN` followed by a compress CARRYING the
    // same block staged both, and this validator was the thing that actually caught it — in
    // PRODUCTION, at execute, as a low-level graph error far from its cause. That gap is now
    // closed at `compress.ts`'s post-injection ownership check, over every consumed block and in
    // both directions.
    //
    // The standing rule, which the episode is evidence for: stage-time checks are a first line,
    // never a guarantee this validator may lean on. It runs on both sides — binder and loader —
    // and has to be total on its own terms, because a graph that could be written but not read
    // is exactly the failure mode running one function on both sides prevents.
    const groups = new Map<string, CompressJournalRecord[]>()
    for (const record of journal) {
        const key = commitIdentityKey(record.commit)
        if (key === null) continue
        const existing = groups.get(key)
        if (existing) existing.push(record)
        else groups.set(key, [record])
    }

    for (const siblings of groups.values()) {
        if (siblings.length < 2) continue
        const selectedOwner = new Map<string, number>()
        const consumedOwner = new Map<number, number>()
        for (const record of siblings) {
            // Selected-source overlap is exact-only: it is the only kind that selects raw.
            for (const messageId of isExact(record) ? record.selectedSourceMessageIds : []) {
                const owner = selectedOwner.get(messageId)
                if (owner !== undefined) {
                    throw new CompressionGraphError(
                        `selects ${messageId}, which sibling block b${owner} in the same commit also selects (CQ-4)`,
                        record.createdBlockId,
                    )
                }
                selectedOwner.set(messageId, record.createdBlockId)
            }
            // Consumption overlap spans every kind: a legacy degrade record, an exact
            // compression and a block removal all consume through the same edges.
            for (const edge of record.consumedBlocks ?? []) {
                const owner = consumedOwner.get(edge.blockId)
                if (owner !== undefined) {
                    throw new CompressionGraphError(
                        `consumes block b${edge.blockId}, which sibling block b${owner} in the same commit also consumes`,
                        record.createdBlockId,
                    )
                }
                consumedOwner.set(edge.blockId, record.createdBlockId)
            }
        }
    }

    if (preCommitOmittedMessageIds === undefined || bindingCommit === undefined) return
    const bindingKey = commitIdentityKey(bindingCommit)
    if (bindingKey === null) return

    // CJ-4.2's `marginal` equality is an EXACT-record property: only an exact record carries an
    // omission set of its own. A removal omits nothing (it removes a summary, not source), and
    // a degraded record's authority is grade-external in the supplied legacy floor. B1 writes
    // that authority durably for new CB-3 commits; A2 converts the pre-B1/unmarked residue.
    for (const record of (groups.get(bindingKey) ?? []).filter(isExact)) {
        const expected = record.omittedMessageIds.filter(
            (messageId) => !preCommitOmittedMessageIds.has(messageId),
        )
        const actual = new Set(record.marginallyNewlyOmittedMessageIds)
        if (actual.size !== expected.length || expected.some((id) => !actual.has(id))) {
            throw new CompressionGraphError(
                `marginallyNewlyOmittedMessageIds is not omittedMessageIds minus the ` +
                    `pre-commit derived omit set (CJ-4.2)`,
                record.createdBlockId,
            )
        }
    }
}

/**
 * CJ-4.4's duplicate-active-anchor rule, at validation time rather than at render.
 *
 * `assertRenderable` already fails closed on this, but it fires inside the message
 * transform, where there is no try/catch and the provider request simply fails — and keeps
 * failing. Catching the same condition here converts an unrecoverable session into a
 * refused commit the caller can settle (Ruling 2's disposition), and gives the loader a
 * check it otherwise reaches only by rendering.
 *
 * The survival predicate is the caller's own, so this decides "active" exactly as that
 * caller's replay will. Anchor PRESENCE in raw is deliberately not checked here: a consumed
 * or undone record whose anchor has since been cleaned up is ordinary, and only an ACTIVE
 * block's missing anchor breaks rendering — which is `assertRenderable`'s charge under CJ-7.
 */
function assertUniqueActiveAnchors(
    journal: CompressJournal,
    commitSurvives: (commit: CommitBoundary) => boolean,
): void {
    // The floor is irrelevant here: it seeds only the omit set, and this reads the ACTIVE
    // block map. Passing an empty one keeps the call honest about what it consumes.
    const { activeBlocks } = replayCompressionJournal({
        journal,
        legacyCompressedMessageIds: [],
        commitSurvives,
    })
    const anchors = new Map<string, number>()
    for (const [blockId, summary] of activeBlocks) {
        const existing = anchors.get(summary.anchorMessageId)
        if (existing !== undefined) {
            throw new CompressionGraphError(
                `anchor ${summary.anchorMessageId} is shared with active block b${existing}`,
                blockId,
            )
        }
        anchors.set(summary.anchorMessageId, blockId)
    }
}

/**
 * CP-033 §4.5 — a removal record's entire topology is its consumed edges.
 *
 * ONE RECORD PER AUTHORED PRUNE CALL, carrying an edge per block it removed — not one record
 * per block. The authored unit is the operation the agent staged, and undo is per record, so a
 * `prune` naming two blocks must restore both when skipped: that was one act, and splitting it
 * into two records would let a partial undo produce a state the agent never authored. This
 * mirrors compress, where one operation yields one record that may consume several blocks.
 *
 * Non-emptiness is the only record-local rule left. Each edge's producer resolution, kind,
 * anchor and stored-summary fingerprint are already validated by the shared edge loop, which
 * runs for every record carrying edges rather than only for exact ones.
 */
function validateRemovalRecordTopology(record: BlockRemovalRecord): void {
    if ((record.consumedBlocks ?? []).length === 0) {
        throw new CompressionGraphError(
            `block-removal record consumes nothing, so it records no effect`,
            record.createdBlockId,
        )
    }
}

function validateExactRecordTopology(
    record: ExactCompressCommitRecord,
    byBlockId: ReadonlyMap<number, CompressJournalRecord>,
    raw: RawMessageIndex | undefined,
): void {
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

    // CJ-4.2 states `omittedMessageIds` as an EQUALITY — "the stable unique union of direct
    // removals plus omissions inherited from `consumedBlocks`" — so the containment above is
    // only half of it. The other half is what makes the set trustworthy for RESTORE: it is
    // "exactly what re-appears when the commit does not survive", and an omission that is
    // neither a direct removal nor inherited would resurrect a message this record never
    // suppressed. Only an exact producer contributes: a legacy producer has no record-local
    // array because its authority belongs to the replay-supplied legacy floor (durable for new
    // B1 commits, converted by A2 for pre-B1/unmarked residue).
    const inheritable = new Set(removable)
    for (const edge of record.consumedBlocks) {
        const producer = byBlockId.get(edge.blockId)
        if (producer && isExact(producer)) {
            for (const messageId of producer.omittedMessageIds) inheritable.add(messageId)
        }
    }
    for (const messageId of omitted) {
        if (!inheritable.has(messageId)) {
            throw new CompressionGraphError(
                `omits ${messageId}, which is neither a direct removal nor inherited from a consumed block`,
                id,
            )
        }
    }
    for (const messageId of inheritable) {
        if (!omitted.has(messageId)) {
            throw new CompressionGraphError(
                `is missing inherited omission ${messageId} from a consumed block`,
                id,
            )
        }
    }

    // CJ-4.2's `marginal` is `omitted − preCommitDerivedOmitSet`. The subtrahend is not a
    // record-local fact, so the equality lives in `validateCommitGroups`; what IS decidable
    // here is that the difference is drawn from the minuend and carries no duplicates.
    const marginal = new Set(record.marginallyNewlyOmittedMessageIds)
    if (marginal.size !== record.marginallyNewlyOmittedMessageIds.length) {
        throw new CompressionGraphError(
            `marginallyNewlyOmittedMessageIds contains duplicates`,
            id,
        )
    }
    for (const messageId of marginal) {
        if (!omitted.has(messageId)) {
            throw new CompressionGraphError(
                `marginally omits ${messageId}, which this record does not omit`,
                id,
            )
        }
    }

    // CJ-4.3: preserve evidence names retained parents; every induced output belongs to one.
    for (const evidence of record.preserveEvidence) {
        if (!retained.has(evidence.parentMessageId)) {
            throw new CompressionGraphError(
                `preserve evidence names ${evidence.parentMessageId}, which is not retained`,
                id,
            )
        }
    }

    const induced = new Set(record.inducedOutputIds)
    if (induced.size !== record.inducedOutputIds.length) {
        throw new CompressionGraphError(`inducedOutputIds contains duplicates`, id)
    }
    if (raw) {
        for (const callID of induced) {
            const located = raw.toolsByCallId.get(callID)
            // A call absent from post-cleanup raw is ordinary attrition, not corruption
            // (CJ-7's own asymmetry). Only a call that RESOLVES and lands outside the
            // retained set contradicts CI-1 — an output in a removed parent leaves with its
            // parent, so a revision claiming a visible transition would describe one nothing
            // can see.
            if (!located) continue
            if (!retained.has(located.parentMessageId)) {
                throw new CompressionGraphError(
                    `induced output ${callID} belongs to ${located.parentMessageId}, which is not a retained parent`,
                    id,
                )
            }
        }
    }

    // CJ-4.3's anchor clause. Non-emptiness is the record-local half; the anchor's
    // UNIQUENESS among active blocks is `assertUniqueActiveAnchors`, and its PRESENCE in raw
    // is `assertRenderable`'s under CJ-7.
    //
    // Membership in `selectedSourceMessageIds` is deliberately NOT required, and that is a
    // production fact rather than a relaxation: the anchor is the range's start reference
    // (`compress.ts` → `resolveAnchorMessageId`), while the selected set is the MANAGEABLE
    // subset of the range — a start message holding a protected part, or a user message
    // under `protectedUserMessages`, is a legal anchor that is filtered out of selection
    // (`compress.ts:207-217`). Requiring membership would reject an ordinary compress.
    if (!record.anchorMessageId) {
        throw new CompressionGraphError(`record has no anchor`, id)
    }
}

/**
 * F-20 — the ONE definition of CJ-8's legacy omit floor.
 *
 * Two call sites consume it and they disagreed: the renderer passed `state.manage.messageIds`
 * while bind passed `state.legacyCompressedMessageIds`, which is `[]` until the v3→v4
 * migration lands. CJ-4.2 defines `marginallyNewlyOmittedMessageIds` by subtraction from
 * exactly this set, so two floors meant two answers to "already omitted" — and bind's,
 * being empty, over-reported every already-omitted message as newly omitted.
 *
 * Homed beside `composeCompressionJournal` for the same reason that one is: it is a derived
 * set both the renderer and the commit paths need, and a second inline copy is the defect.
 *
 * **§15 step 8 switches the source, not the site.** Once the journals persist (v4 onward), CJ-8's
 * `legacyCompressedMessageIds` is seeded once from v3 `manage.messageIds` and becomes
 * authoritative — *"a valid v4 field (including empty) is authoritative: never remigrate it
 * from stale flat fields"* — at which point this function returns that field and
 * `manage.messageIds` finishes its demotion to a process-local cache. Until then the flat
 * field is the only place the floor exists, so it is what both sides read.
 */
export function legacyOmitFloor(state: {
    // CP-ctx-050 §5's fork projection needs this floor from a PERSISTED source, whose
    // `manage.messageIds` is a `string[]` where a live `SessionState`'s is a `Set<string>`.
    // The input is therefore stated as the minimal shared structural shape — an ITERABLE of
    // message IDs — rather than as a `Pick<SessionState, …>`, so the one single-homed union
    // serves both callers without a cast at the fork site or a second copy of the formula.
    // The implementation and behaviour below are unchanged.
    //
    // `manage.messageIds` is REQUIRED, and the requirement is the useful half of the widening.
    // Both real shapes always carry it; making it optional would let a future caller compile
    // against `{}` and receive a silently EMPTY floor. The failure direction is worth stating
    // exactly, because it is the opposite of the intuitive reading: a floor that under-reports
    // omissions omits too LITTLE, so raw messages a compression already replaced render again
    // ALONGSIDE their summary — duplicated content and a larger request, never hidden content.
    // `legacyCompressedMessageIds` stays optional because a
    // pre-migration state genuinely has no such field. The `?? []` guards below are retained
    // deliberately: the type constrains callers, it does not validate JSON that reaches this
    // through an `as any` boundary.
    manage: { messageIds: Iterable<string> }
    legacyCompressedMessageIds?: readonly string[]
}): string[] {
    // §15 step 8 switched the SOURCE, and switched it to a UNION rather than a replacement.
    //
    // `legacyCompressedMessageIds` is authority for the v3-era floor: seeded once by the
    // migration from v3 `manage.messageIds`, never re-seeded from stale flat fields, and
    // persisted. That is the half §16 step 2 owns, and reading it here is what makes it
    // authoritative rather than write-only.
    //
    // The flat set is still read, and dropping it in B1 would be a live defect, not a cleanup:
    // `installQueueApplication` still writes every direct omission there, and the transitional
    // `isMessageCompacted` predicate still has broad callers that read it as model-view state.
    // CP-ctx-051 B1 has moved each NEW CB-3 commit's complete direct-plus-ancestry authority to
    // `legacyCompressedMessageIds`; that retires the former claim that degraded omissions exist
    // only in the flat set, but it does not migrate the readers. `manage.messageIds` finishes
    // its demotion in B2, after lane C moves those consumers; until then reading it is not
    // remigration — nothing here writes it back into the durable field.
    //
    // Both sets are retired together by `resetOnCompaction`, so the union cannot outlive
    // either half.
    //
    // ── THE COST OF THE UNION, recorded here because this is where step 9 is tracked ──
    //
    // While this function returns a union, EVERY clear, retract or carry of compression state
    // is a TWO-FIELD operation, and the second field is not named in its own type. Two
    // independent audit lanes and two independent fix lanes each reasoned about "the floor" as
    // though it were `legacyCompressedMessageIds` alone; the same assumption produced three
    // separate findings — a fork that cleared three fields and rendered history with holes
    // (D-1/F2), a residual documented as legacy-only that is grade-neutral in fact (D-2/
    // F17-PROSE), and an exact-compression undo that does not restore its source messages
    // (B1-FLAT). None is a defect in this function. All three are the shape of the union.
    //
    // WHY STEP 9 CANNOT YET DROP THE FLAT HALF. It is tempting to stop the commit paths writing
    // here as soon as B1 gives new degraded commits durable authority. Source says no:
    //
    //   (1) `manage.messageIds` is not only a floor. It backs `isMessageCompacted`
    //       (`shared-utils.ts`), which is consumed across essentially every subsystem that
    //       asks "is this message still in the model view": token counting, overflow
    //       candidate scanning and reach, every render mutator, the post-management
    //       baseline, tool-cache sync, sweep, migration, target classification and compress
    //       selection — 13 modules, and 23 call sites when last enumerated (at `a4f63b2`;
    //       it was 22 at `71eaad1`, and `a4f63b2` added one in the same delta).
    //       The count is given with its provenance BECAUSE it drifts: it moves whenever any
    //       subsystem adds a view-membership check, which is ordinary work. Re-derive it
    //       before relying on the number; the load-bearing claim is the BREADTH, which no
    //       plausible drift reduces. Stopping the
    //       writes would silently un-compact every exact-compressed message at all of them —
    //       the dominant case post-v4, and squarely inside transport accounting. Rehoming that
    //       predicate onto the derived view is renderer-adoption work, deferred (F-14).
    //
    // The earlier second reason — that CB-3 omissions existed only in the flat cache — retired
    // when CP-ctx-051 B1 began extending `legacyCompressedMessageIds`. The remaining reader
    // breadth is independently decisive, so demotion still waits for lane C/B2.
    const floor = new Set<string>(state.legacyCompressedMessageIds ?? [])
    for (const messageId of state.manage?.messageIds ?? []) floor.add(messageId)
    return [...floor]
}

/**
 * F-22 — give a legacy record real fingerprints at the moment it becomes HISTORY.
 *
 * `legacyRecordsFromV3` and `degradedCompressRecords` both emit `""` for
 * `originMigrationFingerprint` and `recordIntegrityFingerprint`. That was justified in place
 * while the bridge was purely in-memory and "never persists" — but bind now installs
 * materialized legacy records into `state.compressJournal` (F-1 made the degrade path write
 * them too), so from v4 onward they persist. §2.15 requires deterministic
 * fingerprint values and §4.12 has v4 load validate origin and current integrity before
 * rebuilding caches; a record carrying `""` would fail that, or worse, pass a check that
 * treats empty as "nothing to verify". The bridge's justification stopped covering its use.
 *
 * Sealing happens HERE — at entry into the journal — rather than inside the two producers,
 * and that placement is the point. `composeCompressionJournal` runs on every render, so
 * sealing there would hash the floor per transform step for records that never persist. More
 * importantly the floor ACCUMULATES, so a record sealed at render time would take a different
 * value each step; sealed once, at the commit that adopts it, the value is fixed by the state
 * that actually adopted it — which is exactly what §16 step 3's persisted migration does.
 *
 * The floor evidence is SORTED because it stands for a set: `manage.messageIds` is a Set whose
 * iteration order is insertion order, so two sessions reaching the same floor by different
 * routes must not fingerprint differently.
 */
export function sealLegacyRecord(
    record: LegacyCompressRecord,
    legacyFloorEvidence: readonly string[],
): LegacyCompressRecord {
    const { recordIntegrityFingerprint, originProof, forkLineage, commit, ...currentTopology } =
        record
    void recordIntegrityFingerprint
    const sealedOrigin: CompressionOriginProof =
        originProof.kind === "legacy-migration" && originProof.originMigrationFingerprint === ""
            ? {
                  kind: "legacy-migration",
                  originMigrationFingerprint: computeOriginMigrationFingerprint({
                      legacyBlockId: record.createdBlockId,
                      anchorMessageId: record.anchorMessageId,
                      storedSummary: record.storedSummary,
                      legacyFloorEvidence: [...legacyFloorEvidence].sort(),
                  }),
              }
            : originProof
    return {
        ...record,
        originProof: sealedOrigin,
        recordIntegrityFingerprint: computeRecordIntegrityFingerprint({
            originProof: sealedOrigin,
            currentTopology,
            currentCommit: commit,
            forkLineage,
        }),
    }
}

/**
 * The journal replay input for the LIVE path (CJ-1 + CJ-8).
 *
 * `state.compressJournal` is authority, but a session can still hold blocks that predate any
 * record. That residue is no longer restored v3 sidecar state: the journals persist, a
 * v4 restore carries its journal directly, and a pre-v4 file is migration-converted before
 * rendering. What remains is anything created before the first bind, plus whatever that
 * conversion left flat. Those reach
 * replay through the `legacyRecordsFromV3` bridge, and are EXCLUDED from it once a real
 * record covers the same block, or the graph would carry a duplicate `createdBlockId` and
 * CJ-4 would fail closed on it.
 *
 * This is the ONE definition of that composition. Homed here rather than in `bind.ts` because
 * both the renderer and the commit paths need it, and a second inline copy is exactly the
 * two-call-sites-disagreeing-about-a-derived-set defect this file already guards against.
 *
 * Note it bridges every active block absent from the journal, which is why no separate
 * pre-pass is needed to journal a block before consuming it: any consumable predecessor is
 * either already journaled or bridged here.
 */
export function composeCompressionJournal(
    state: Pick<SessionState, "compressJournal" | "compressSummaries">,
): CompressJournal {
    const journaled = new Set(state.compressJournal.map((record) => record.createdBlockId))
    const bridged = legacyRecordsFromV3(
        (state.compressSummaries ?? []).filter((summary) => !journaled.has(summary.blockId)),
    )
    return [...bridged, ...state.compressJournal]
}

/**
 * CP-ctx-051 §6.1.1 / R4-1 — collect the omission authority a degraded successor inherits.
 *
 * The input is a set of CONSUMED EDGES rather than degraded record IDs. The live CB-3 path
 * walks records that have not entered the journal yet, while the later fork path walks records
 * already present there; both possess the edges, so this is the one signature that serves both.
 *
 * A branch stops at its nearest exact producer. `bind.ts:699-725,754-763` constructs every
 * exact record's `omittedMessageIds` as the stable union of its direct removals and the complete
 * arrays of consumed exact producers. The array is therefore transitively complete by induction;
 * walking beyond it would only re-collect evidence it already owns. Legacy producers carry no
 * omission array, so the walk continues through their consumed edges.
 *
 * Missing/non-producing block IDs are REPORTED, never dispositioned here. The live commit path
 * fails the commit; the later fork caller preserves its own carry-failure contract.
 */
export function collectExactAncestryOmissions(
    journal: CompressJournal,
    startEdgeBlockIds: Iterable<number>,
): { ids: string[]; missingBlockIds: number[] } {
    const byBlockId = new Map<number, BlockCreatingRecord>(
        journal.filter(createsBlock).map((record) => [record.createdBlockId, record]),
    )
    const ids: string[] = []
    const missingBlockIds: number[] = []
    const seenBlocks = new Set<number>()
    const seenIds = new Set<string>()

    const walk = (blockId: number): void => {
        if (seenBlocks.has(blockId)) return
        seenBlocks.add(blockId)

        const producer = byBlockId.get(blockId)
        if (!producer) {
            missingBlockIds.push(blockId)
            return
        }
        if (producer.kind === "exact-compress") {
            for (const messageId of producer.omittedMessageIds) {
                if (seenIds.has(messageId)) continue
                seenIds.add(messageId)
                ids.push(messageId)
            }
            return
        }
        for (const edge of producer.consumedBlocks ?? []) walk(edge.blockId)
    }

    for (const blockId of startEdgeBlockIds) walk(blockId)
    return { ids, missingBlockIds }
}

/**
 * CP-ctx-051 §7.2 — the untrusted, unmarked shape accepted only as conversion input.
 *
 * `messageIds` is optional because files from the duplicated-authority era can omit the flat
 * member. The current marked shape deliberately does not share this interface; lane A2 makes
 * its closed constructors authoritative after every reader has this conversion available.
 */
export interface UnmarkedCompressionOmissionState {
    manage: { messageIds?: string[] }
    compressSummaries?: CompressSummary[]
    compressJournal?: CompressJournal
    legacyCompressedMessageIds?: string[]
    compressionOmissionAuthority?: undefined
}

export type JournalAuthorityCompressionOmissionState<
    T extends UnmarkedCompressionOmissionState,
> = Omit<
    T,
    | "manage"
    | "compressionOmissionAuthority"
    | "legacyCompressedMessageIds"
> & {
    manage: Omit<T["manage"], "messageIds">
    compressionOmissionAuthority: typeof COMPRESSION_OMISSION_AUTHORITY
    legacyCompressedMessageIds: string[]
}

export interface UnmarkedFloorConversionSummary {
    branch: "bounded-drop" | "conservative-union"
    oldFlatCount: number
    priorFloorCount: number
    resultingFloorCount: number
    priorMarkerState: "absent"
    /** Present only when the bounded branch deliberately drops proven exact-owned input. */
    droppedFlatCount?: number
    /** Nonzero means the per-file exact-ownership admission check failed (R4-4). */
    residueCount: number
}

export interface UnmarkedFloorConversion<T extends UnmarkedCompressionOmissionState> {
    state: JournalAuthorityCompressionOmissionState<T>
    summary: UnmarkedFloorConversionSummary
}

/**
 * CP-ctx-051 §7.3 / DD-12 — convert duplicated flat omission authority exactly once.
 *
 * The class test uses the COMPOSED journal, not the persisted array alone: an unjournaled
 * summary is bridged as `legacy-compress`, which must force the conservative branch. A file is
 * admitted to the bounded branch only when it has no legacy-grade record AND every flat ID is
 * owned by a retained exact record. The helper is pure and is the single home shared by resume
 * and fork; lane A1 installs it without wiring either caller.
 */
export function convertUnmarkedFloor<T extends UnmarkedCompressionOmissionState>(
    persisted: T,
): UnmarkedFloorConversion<T> {
    const composed = composeCompressionJournal({
        compressJournal: persisted.compressJournal ?? [],
        compressSummaries: persisted.compressSummaries ?? [],
    })
    const flat = persisted.manage.messageIds ?? []
    const priorFloor = persisted.legacyCompressedMessageIds ?? []
    const exactOwned = new Set<string>()
    let noLegacy = true
    for (const record of composed) {
        if (record.kind === "legacy-compress") {
            noLegacy = false
        } else if (record.kind === "exact-compress") {
            for (const messageId of record.omittedMessageIds) exactOwned.add(messageId)
        }
    }

    const residue = new Set(flat.filter((messageId) => !exactOwned.has(messageId)))
    const subsetHolds = residue.size === 0
    const bounded = noLegacy && subsetHolds
    const nextFloor = bounded
        ? [...priorFloor]
        : [...new Set<string>([...priorFloor, ...flat])]
    const { messageIds: legacyFlat, ...manage } = persisted.manage
    void legacyFlat

    const state = {
        ...persisted,
        manage,
        compressionOmissionAuthority: COMPRESSION_OMISSION_AUTHORITY,
        legacyCompressedMessageIds: nextFloor,
    } as JournalAuthorityCompressionOmissionState<T>

    return {
        state,
        summary: {
            branch: bounded ? "bounded-drop" : "conservative-union",
            oldFlatCount: flat.length,
            priorFloorCount: priorFloor.length,
            resultingFloorCount: nextFloor.length,
            priorMarkerState: "absent",
            ...(bounded ? { droppedFlatCount: flat.length } : {}),
            residueCount: residue.size,
        },
    }
}

/**
 * F-1 — the records the CB-3 DEGRADE path must still write.
 *
 * A degraded commit applies to the derived caches, where `upsertCompressedSummary` DROPS each
 * consumed predecessor, while the exact journal writers are skipped. If nothing recorded that
 * consumption, the predecessor's own exact record would survive in `compressJournal` with
 * its commit intact and replay would re-add it — the block then rendering alongside its own
 * transclusion, or colliding on a shared anchor and failing the whole request closed.
 *
 * So the degrade writes a `legacy-compress` record for each block it created, carrying that
 * block's consumed edges. The record makes no exactness claim — `legacy-unanchored`, always
 * surviving, never exact-undoable, and carrying no omission set of its own (the CB-3 candidate
 * adopts those into the durable legacy floor) — but the consumption it records is real, and
 * replay honours it.
 *
 * Producer evidence is resolved from the composed journal so the edges validate under the
 * same CJ-4.4 rules an exact record's edges do. This primitive cannot fabricate evidence for an
 * unresolvable producer, so it emits no such edge; the live CB-3 candidate separately walks the
 * requested edge IDs and fails the whole commit when one does not resolve (§6.1 / R4-1).
 */
export function degradedCompressRecords(input: {
    journal: CompressJournal
    created: ReadonlyArray<{
        blockId: number
        anchorMessageId: string
        storedSummary: string
        consumedBlockIds: readonly number[]
    }>
}): LegacyCompressRecord[] {
    // Only a block-creating record can be a consumed producer (see `createsBlock`), so the
    // lookup is narrowed rather than the evidence construction being made defensive.
    const byBlockId = new Map<number, BlockCreatingRecord>(
        input.journal.filter(createsBlock).map((record) => [record.createdBlockId, record]),
    )
    return input.created.map((created) => {
        const consumedBlocks: ConsumedBlockEvidence[] = []
        for (const blockId of created.consumedBlockIds) {
            const producer = byBlockId.get(blockId)
            if (!producer) continue
            consumedBlocks.push({
                blockId,
                producerKind: producer.kind,
                anchorMessageId: producer.anchorMessageId,
                storedSummaryFingerprint: computeStoredSummaryFingerprint(producer.storedSummary),
            })
        }
        return {
            kind: "legacy-compress",
            createdBlockId: created.blockId,
            anchorMessageId: created.anchorMessageId,
            storedSummary: created.storedSummary,
            commit: { kind: "legacy-unanchored" },
            originProof: { kind: "legacy-migration", originMigrationFingerprint: "" },
            forkLineage: [],
            recordIntegrityFingerprint: "",
            ...(consumedBlocks.length > 0 ? { consumedBlocks } : {}),
        }
    })
}

/**
 * CJ-1 — survival-filtered replay, in ONE ascending-`createdBlockId` pass.
 *
 * A legacy record always survives, because `legacy-unanchored` carries no commit proof to
 * test (D-D); an exact record is survival-filtered, and the skip IS the undo.
 *
 * D-17 — this block previously described the **two-pass** model ("legacy records form the
 * ordered base … exact records are then walked in authored order") and sat 160 lines away
 * from this function, above `legacyOmitFloor`. It therefore taught the algorithm F-1
 * removed, from the top of the file's replay section, with nothing to signal it was stale —
 * and it agreed with CJ-1's own stale text, so a reader checking both got consistent and
 * consistently wrong confirmation. The body comment below states the model the code runs.
 */
export function replayCompressionJournal(input: ReplayInput): ReplayResult {
    // ONE ascending-`createdBlockId` pass over every record, legacy and exact alike.
    //
    // Deliberately not two passes. CJ-2 makes block IDs monotonic for a session's lifetime
    // and CJ-1 states that ascending `createdBlockId` IS the realization of authored order,
    // so a single ascending walk is the causal order.
    //
    // Splitting legacy-then-exact was sound only while every legacy record was a v3 migration
    // block: those are all allocated below any post-v4 ID, so "legacy first" and "ascending"
    // agreed and the split was invisible. The CB-3 degrade path breaks that agreement — it
    // materializes a legacy record MID-SESSION, above existing exact IDs — and under the old
    // split that record's consumption of an exact predecessor ran BEFORE the predecessor was
    // added, so the predecessor was re-added afterwards and survived its own consumption
    // (F-1: it then rendered alongside its own transclusion, or collided on a shared anchor
    // and failed the whole request closed).
    const ordered = [...input.journal].sort((a, b) => a.createdBlockId - b.createdBlockId)

    const activeBlocks = new Map<number, CompressSummary>()
    const omittedMessageIds = new Set<string>(input.legacyCompressedMessageIds)
    const skippedBlockIds: number[] = []

    for (const record of ordered) {
        // A legacy record carries no commit proof to test (D-D), so it always survives.
        // Everything else is survival-filtered, and THE SKIP IS THE UNDO: no inverse operation
        // exists or is needed, because the record's effects were never materialized in this
        // pass, so whatever it consumed simply stays active.
        //
        // CP-033 §4.5 — that holds for a block REMOVAL exactly as it holds for a compression:
        // skip the record, its consumed edge never applies, and the removed block returns. This
        // is why removal needed no inverse and no tombstone.
        if (!alwaysSurvives(record) && !input.commitSurvives(record.commit)) {
            skippedBlockIds.push(record.createdBlockId)
            continue
        }

        for (const edge of record.consumedBlocks ?? []) activeBlocks.delete(edge.blockId)

        // A removal has done its entire job on the line above: it consumed its target and
        // creates nothing. The branch is enforced by the COMPILER rather than remembered —
        // `toSummary` accepts only `BlockCreatingRecord`, so the `set` below does not typecheck
        // until this arm is excluded.
        if (isBlockRemoval(record)) continue

        activeBlocks.set(record.createdBlockId, toSummary(record))
        // Only an exact record carries its own omission set. A new degraded record's complete
        // direct-plus-ancestry omissions are adopted into `legacyCompressedMessageIds` by the
        // B1 candidate; older unmarked residue reaches this replay through the caller-supplied
        // transitional floor until A2 converts it. Both are what legacy grade means here.
        if (isExact(record)) {
            for (const messageId of record.omittedMessageIds) omittedMessageIds.add(messageId)
        }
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
    input: ReplayInput & { raw: RawMessageIndex; enforceRenderability?: boolean },
): DerivedCompressionView {
    const { activeBlocks, omittedMessageIds } = replayCompressionJournal(input)
    if (input.enforceRenderability !== false) assertRenderable(activeBlocks, input.raw)

    return {
        omittedMessageIds,
        compressedParentCallIds: deriveCompressedParentCallIds(input.raw, omittedMessageIds),
        activeBlocks,
    }
}

export interface CompressionSuppressionEvent {
    blockId: number
    reason: string
    firstSighting: boolean
}

export interface CompressionSnapshot {
    raw: RawMessageIndex
    view: DerivedCompressionView
    suppressedBlockIds: ReadonlySet<number>
    /** Pure reporting facts; the caller owns logging, warning queues, and warned-set mutation. */
    suppressionEvents: readonly CompressionSuppressionEvent[]
}

export interface CompressionSnapshotInput {
    journal: CompressJournal
    legacyCompressedMessageIds: readonly string[]
    raw: RawMessageIndex
    commitSurvives: (commit: CommitBoundary) => boolean
    mode: "certifying" | "non-certifying"
    /** Read-only first-sighting evidence. This function never mutates the supplied set. */
    alreadyWarnedBlockIds: ReadonlySet<number>
}

/**
 * CP-ctx-051 §4.3 — the pure, shared compression-view kernel.
 *
 * Certifying mode preserves F-17's existing per-block recovery: survival-filter, suppress the
 * active record named by `UnrenderableCompressionError`, then re-replay until `assertRenderable`
 * succeeds. Non-certifying mode is one replay with renderability disabled, for subset valuation
 * and classification only. Every non-typed failure propagates unchanged in both modes.
 *
 * The no-progress guard is intentionally the incumbent guard, not a product state. §4.4.1 proves
 * it unreachable for a well-formed composed journal, but retaining it makes any violated premise
 * fail closed rather than spin. The kernel logs nothing and mutates no state; suppression events
 * are values for the boundary owner to report after a successful derivation.
 */
export function deriveCompressionSnapshot(input: CompressionSnapshotInput): CompressionSnapshot {
    if (input.mode === "non-certifying") {
        return {
            raw: input.raw,
            view: deriveCompressionView({
                journal: input.journal,
                legacyCompressedMessageIds: input.legacyCompressedMessageIds,
                raw: input.raw,
                commitSurvives: input.commitSurvives,
                enforceRenderability: false,
            }),
            suppressedBlockIds: new Set<number>(),
            suppressionEvents: [],
        }
    }

    const suppressed = new Set<number>()
    const suppressionEvents: CompressionSuppressionEvent[] = []
    for (;;) {
        try {
            const view = deriveCompressionView({
                journal:
                    suppressed.size === 0
                        ? input.journal
                        : input.journal.filter(
                              (record) => !suppressed.has(record.createdBlockId),
                          ),
                legacyCompressedMessageIds: input.legacyCompressedMessageIds,
                raw: input.raw,
                commitSurvives: input.commitSurvives,
                enforceRenderability: true,
            })
            return {
                raw: input.raw,
                view,
                suppressedBlockIds: suppressed,
                suppressionEvents,
            }
        } catch (error) {
            if (!(error instanceof UnrenderableCompressionError)) throw error
            // R4-2: unchanged fail-closed anti-loop invariant, never consumed as a product state.
            if (suppressed.has(error.blockId) || suppressed.size >= input.journal.length) throw error
            suppressed.add(error.blockId)
            suppressionEvents.push({
                blockId: error.blockId,
                reason: error.message,
                firstSighting: !input.alreadyWarnedBlockIds.has(error.blockId),
            })
        }
    }
}

/**
 * A call whose parent message is omitted is bodyless-by-compression (AM-5's
 * `compressed-parent`), derived rather than separately tracked.
 *
 * Exported because §9.4's growth valuation needs the same mapping over a replay it ran
 * itself (it needs `skippedBlockIds`, which the derived view does not carry). One
 * definition, so a valuation and a render can never disagree about which occurrences a
 * compression has made bodyless.
 */
export function deriveCompressedParentCallIds(
    raw: RawMessageIndex,
    omittedMessageIds: ReadonlySet<string>,
): Set<string> {
    const compressedParentCallIds = new Set<string>()
    for (const [callID, located] of raw.toolsByCallId) {
        if (omittedMessageIds.has(located.parentMessageId)) compressedParentCallIds.add(callID)
    }
    return compressedParentCallIds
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
 * §16 step 6 (EX-3) — assign missing legacy block IDs in TWO PASSES: reserve every
 * explicitly present ID, then fill each gap from the unused ones. NEVER a running maximum.
 *
 * The running maximum this replaces MANUFACTURED collisions. For `[{no blockId}, {blockId:
 * 1}]` it assigned `1` to the first record, advanced to `2`, then left the second — already
 * `1` — alone: two records holding `b1`. Nothing downstream caught it, and under this CP
 * CJ-4.4 fails closed on a duplicate active block ID, so a colliding assignment would abort
 * the session at load rather than degrade quietly.
 *
 * ONE definition for both sides §16 step 6 names: the RESTORE path (`loadSessionState`,
 * which keeps running for as long as v3 sidecars are loaded) and the MIGRATION path. Two
 * copies of an assignment rule that must agree is the defect this file already guards
 * against for the omit floor.
 *
 * Duplicates ALREADY on disk are reported, not repaired: renumbering a record whose ID other
 * persisted state may reference would trade a visible collision for a silent mis-binding.
 */
export function assignLegacyBlockIds(summaries: readonly CompressSummary[]): {
    duplicateBlockIds: number[]
} {
    // 0, negatives, non-integers and non-numbers cannot address a block, so each is treated
    // as ABSENT and filled rather than trusted.
    const isUsableBlockId = (value: unknown): value is number =>
        typeof value === "number" && Number.isInteger(value) && value > 0

    const reserved = new Set<number>()
    const duplicates = new Set<number>()
    for (const summary of summaries) {
        const blockId = (summary as { blockId?: unknown }).blockId
        if (!isUsableBlockId(blockId)) continue
        if (reserved.has(blockId)) duplicates.add(blockId)
        reserved.add(blockId)
    }

    let nextFree = 1
    for (const summary of summaries) {
        if (isUsableBlockId((summary as { blockId?: unknown }).blockId)) continue
        while (reserved.has(nextFree)) nextFree++
        ;(summary as { blockId: number }).blockId = nextFree
        reserved.add(nextFree)
    }

    return { duplicateBlockIds: [...duplicates] }
}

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
