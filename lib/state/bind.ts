import type {
    AuthoredMutationKey,
    BoundCommitCandidate,
    CommitBoundary,
    CompressJournal,
    CompressJournalRecord,
    ConsumedBlockEvidence,
    ExactCompressCommitRecord,
    OrdinaryCurrencyEffects,
    OverflowCurrencyEffects,
    ProviderReadingIdentity,
    RawMessageIndex,
    RawRequestTailBoundary,
    SessionState,
    StagedOperation,
    ToolCallBoundary,
    ToolRevision,
    UnboundComposedQueuePlan,
    WithParts,
} from "./types"
import type { PreparedQueueApplication } from "./staged-queue"
import { authoredKeyId, compareAuthoredKeys } from "./staged-queue"
import { legacyRecordsFromV3, replayCompressionJournal, validateCompressionGraph } from "./compress-journal"
import {
    computeBoundFingerprint,
    computeOrderedPartIdsFingerprint,
    computeRecordIntegrityFingerprint,
    computeStoredSummaryFingerprint,
} from "./fingerprints"

/**
 * CP-038 §6.1 — **bind**: turn one unbound plan plus one prepared application into the
 * `BoundCommitCandidate` that is the sole commit/accounting authority.
 *
 * Steps (1)–(3) of §6.1's bind sequence do not exist here, and that is the section's own
 * ruling rather than an omission: *"Under DD-61's `required` half alone, steps (1)–(3)
 * collapse: the mutator resolves its authored key, then acquires the exclusive section
 * directly — there is no reservation to take and no sibling barrier to await."* DD-61's
 * unresolved half is excluded from every implementation grant, so no reservation ledger
 * exists to consult.
 *
 * What remains is steps (4)–(11), all pure:
 *
 *   (4) revalidate generation / raw identity, recompute the active closure
 *   (5) resolve CB-3 / CB-4                     — the caller supplies the resolved boundary
 *   (6) sort drafts by authored key
 *   (7) preflight / allocate real IDs           — CJ-2, performed by `prepareStagedQueue`
 *   (8) rebuild exact summary bytes             — real-ID header/body/footer
 *   (9) recompute sets + both currencies
 *  (10) validate topology                       — the ONE CJ-4 validator, binder side
 *  (11) compute fingerprints + attach the shared commit
 *
 * Steps (12) local swap or durable persist→swap and (13) mark settlement are the CALLER's,
 * because they differ by path: the explicit `execute-management` path persists the
 * candidate before installing it (ML-3), while overflow — which §9 rule 7 keeps out of the
 * mutation lane entirely, since its preflight runs in the synchronous region of the
 * message-transform hook — takes §6.1's local-swap branch. Bind itself is identical on
 * both paths, which is what makes CJ-3's "one commit boundary for the whole batch" true
 * for an overflow-applied batch as well as an executed one.
 *
 * NOTE on step (4)'s "revalidate generation". CP-038 §5.3 distinguishes the **plan**
 * generation (bind-time revalidation identity) from CP-042's `managementActivityGeneration`
 * (phase-lifecycle evidence) and says neither substitutes for the other. Under DD-61's
 * required half there is no window to revalidate across: `mutation-lane.ts` records that
 * ML-4's "compute outside the lane" is deliberately NOT adopted, so the whole computation
 * runs inside the exclusive section and the state cannot move underneath it — which is
 * exactly what "removes the need for ML-6's generation check". The generation is therefore
 * CAPTURED into the bound fingerprint (so a candidate can still be proven against the state
 * it was built from) but not re-checked here. Raw identity is genuinely recomputed: the
 * caller passes a fresh index and its ordered message sequence is digested into the
 * fingerprint.
 */

/** Everything §6.1 binds except `candidateState`, which only the durable path builds. */
export type BoundCommit = Omit<BoundCommitCandidate, "candidateState">

/**
 * CB-3 — the explicit `execute-management` commit boundary.
 *
 * The authored key already IS the resolved unique part: `resolveAuthoredKey` scans within
 * `toolCtx.messageID` for the one part of the given tool and fails closed on 0 or ≥2
 * candidates, which is CB-3's rule verbatim. Deriving the boundary from the key rather
 * than re-scanning keeps one resolver, so the commit and the authored position can never
 * disagree about which part authored the mutation.
 */
export function toolCallBoundaryFromKey(key: AuthoredMutationKey): ToolCallBoundary {
    return { kind: "tool-call", messageId: key.messageId, partId: key.partId, callId: key.callId }
}

/**
 * CB-4 — the exact raw request-tail boundary for an overflow autoapply.
 *
 * "Newest raw message by verified `(time.created,id)`/API chronology, its actual last part,
 * that part's index, and a fingerprint of the ordered raw part IDs through that tail."
 * Returns null when no exact message+part boundary can be proven, which CB-4 requires to
 * mean *do not autoapply* — retain the queue and withhold.
 */
export function resolveRequestTailBoundary(
    messages: readonly WithParts[],
): RawRequestTailBoundary | null {
    let newest: WithParts | null = null
    for (const msg of messages) {
        if (!msg?.info?.id) continue
        if (newest === null) {
            newest = msg
            continue
        }
        const a = (msg.info as { time?: { created?: number } }).time?.created ?? 0
        const b = (newest.info as { time?: { created?: number } }).time?.created ?? 0
        if (a > b || (a === b && msg.info.id > newest.info.id)) newest = msg
    }
    if (newest === null) return null

    const parts = Array.isArray(newest.parts) ? newest.parts : []
    const partIds: string[] = []
    for (const part of parts) {
        const id = (part as { id?: string })?.id
        if (typeof id !== "string" || !id) return null // an unidentifiable part makes the sequence unprovable
        partIds.push(id)
    }
    if (partIds.length === 0) return null

    return {
        kind: "request-tail",
        messageId: newest.info.id,
        messageCreatedAt: (newest.info as { time?: { created?: number } }).time?.created ?? 0,
        tailPartId: partIds[partIds.length - 1],
        tailPartIndex: partIds.length - 1,
        orderedPartIdsFingerprint: computeOrderedPartIdsFingerprint(partIds),
    }
}

/**
 * The journal replay input for the LIVE path (CJ-1 + CJ-8).
 *
 * Once bind writes exact records, `state.compressJournal` is the authority — but a session
 * can still hold blocks that predate any record: v3 state restored from the sidecar
 * (`PERSISTED_VERSION` is still 3, so `compressJournal` restores empty by construction) and
 * blocks created before the first bind. Those reach replay through 1c's `legacyRecordsFromV3`
 * bridge, and are EXCLUDED from it once a real record exists for the same block, or the
 * graph would carry a duplicate `createdBlockId` and CJ-4 would fail closed on it.
 *
 * `compressSummaries` is the derived cache (§2.3) and holds only the ACTIVE set, so a block
 * consumed by a later compress leaves it. That is exactly why bind materializes a legacy
 * record for every active block before consuming any of them (see `ensureBlocksJournaled`):
 * without it, the consumed predecessor would vanish from both the cache and the journal and
 * a stacked record would consume a block the graph cannot find.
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
 * Materialize `legacy-compress` records for every active block that has none yet, so the
 * candidate journal is closed under the consumed-edge relation (CJ-4.4: "every consumed
 * block exists").
 *
 * This is CJ-8's rule applied incrementally rather than only at migration: a v3 block has
 * no per-block commit or source proof, so it becomes `legacy-unanchored` — always
 * surviving, never exact-undoable. Exact undo still begins with post-v4 records; what this
 * buys is that a post-v4 record may stack ON a pre-v4 block without the graph losing it.
 */
function ensureBlocksJournaled(journal: CompressJournal, state: SessionState): CompressJournal {
    const journaled = new Set(journal.map((record) => record.createdBlockId))
    const missing = (state.compressSummaries ?? []).filter(
        (summary) => !journaled.has(summary.blockId),
    )
    if (missing.length === 0) return journal
    return [...journal, ...legacyRecordsFromV3([...missing].sort((a, b) => a.blockId - b.blockId))]
}

export interface BindInput {
    state: SessionState
    /** Fresh post-cleanup raw index for this transform (step 4's raw identity). */
    raw: RawMessageIndex
    /** §6.1 step 7's allocation: `prepareStagedQueue` already allocated every real ID. */
    prepared: PreparedQueueApplication
    /** The recomputed unbound plan for the same staged intents. */
    plan: UnboundComposedQueuePlan
    /** CB-3 for explicit execute, CB-4 for overflow autoapply. Shared by every record (CJ-3). */
    commitBoundary: CommitBoundary
    /**
     * The provider reading this commit is denominated against, from the pre-accounting
     * transition. `null` when no usable reading exists — the pre/post split then attributes
     * everything post-reading, which is the conservative direction.
     */
    reading: ProviderReadingIdentity | null
    /** Values exact bound summary bytes (§6.1 step 9, "recomputed from exact bound bytes"). */
    countSummaryTokens: (storedSummary: string) => number
}

/** A staged intent reached bind without the authored key §2.14 requires (Strain-1). */
export class UnboundDraftError extends Error {
    constructor(message: string) {
        super(message)
        this.name = "UnboundDraftError"
    }
}

export function bindCommitCandidate(input: BindInput): BoundCommit {
    const { state, raw, prepared, plan, commitBoundary, reading, countSummaryTokens } = input

    // --- (6) sort drafts by authored key ---------------------------------
    // Output and compress drafts interleave in ONE authored order: §6.1 step 6 sorts
    // "drafts", not "compress drafts", and CJ-1 takes a record's replay position from its
    // authored key. `orderedIntentKeys` is the deduplicated projection of that order.
    const compressDrafts = [...plan.commitDraft.compressBlockDrafts].sort((a, b) =>
        compareAuthoredKeys(a.authoredKey, b.authoredKey),
    )
    const outputDrafts = [...plan.commitDraft.outputRevisionDrafts].sort((a, b) =>
        compareAuthoredKeys(a.authoredKey, b.authoredKey),
    )
    const orderedIntentKeys: AuthoredMutationKey[] = []
    const seenKeys = new Set<string>()
    for (const draft of [...compressDrafts, ...outputDrafts].sort((a, b) =>
        compareAuthoredKeys(a.authoredKey, b.authoredKey),
    )) {
        const id = authoredKeyId(draft.authoredKey)
        if (seenKeys.has(id)) continue
        seenKeys.add(id)
        orderedIntentKeys.push(draft.authoredKey)
    }

    // --- (7) the allocation, read back from the prepared candidate --------
    // Real IDs are allocated exactly once, by `prepareStagedQueue`'s CJ-2 preflight. Bind
    // reads them back rather than allocating a second time: two allocators over one
    // counter is precisely the drift §2.15's "established inversion" is made of.
    const opBySeq = new Map<number, StagedOperation>(prepared.ops.map((op) => [op.seq, op]))
    const seqByKey = new Map<string, number>()
    for (const op of prepared.ops) {
        if (op.authoredKey) seqByKey.set(authoredKeyId(op.authoredKey), op.seq)
    }
    const blockIdBySeq = new Map<number, number>()
    const storedSummaryBySeq = new Map<number, string>()
    for (const summary of prepared.candidate.perOpSummaries) {
        if (summary.tool !== "compress" || summary.blockId === undefined) continue
        blockIdBySeq.set(summary.seq, summary.blockId)
    }
    // (8) exact bound bytes: `computeQueueApplication` already rebuilt header+body+footer
    // with the REAL id when it upserted, so the exact bytes are read from that threaded
    // array rather than re-derived — one producer, no chance of a divergent second render.
    for (const summary of prepared.candidate.compressSummaries) {
        for (const [seq, blockId] of blockIdBySeq) {
            if (blockId === summary.blockId) storedSummaryBySeq.set(seq, summary.summary)
        }
    }

    // --- pre-commit derived omit set (step 9's `marginal` subtrahend) -----
    const baseJournal = ensureBlocksJournaled(composeCompressionJournal(state), state)
    const preCommitOmitted = replayCompressionJournal({
        journal: baseJournal,
        legacyCompressedMessageIds: state.legacyCompressedMessageIds ?? [],
        raw,
        // Pre-commit, the omit floor is what the CURRENT view suppresses; survival filtering
        // is the renderer's job and re-running it here would make `marginal` depend on
        // cleanup state rather than on this commit's own novelty.
        commitSurvives: () => true,
    }).omittedMessageIds

    const recordByBlockId = new Map<number, CompressJournalRecord>(
        baseJournal.map((record) => [record.createdBlockId, record]),
    )

    // --- (9) recompute sets, and (11) build the records -------------------
    const compressRecords: ExactCompressCommitRecord[] = []
    const inducedRevisions: Array<{ callID: string; authoredKey: AuthoredMutationKey }> = []
    let boundSummaryTokenTotal = 0
    let placeholderSummaryTokenTotal = 0

    for (const draft of compressDrafts) {
        const seq = seqByKey.get(authoredKeyId(draft.authoredKey))
        if (seq === undefined) {
            throw new UnboundDraftError(
                `A compress draft's authored key matches no staged operation; bind cannot ` +
                    `attach its allocated block ID (§6.1 step 7).`,
            )
        }
        const blockId = blockIdBySeq.get(seq)
        const storedSummary = storedSummaryBySeq.get(seq)
        if (blockId === undefined || storedSummary === undefined) {
            throw new UnboundDraftError(
                `Staged compress (seq ${seq}) has no allocated block ID or exact summary bytes; ` +
                    `bind refuses to commit a record it cannot address (CJ-2).`,
            )
        }
        const op = opBySeq.get(seq)

        // CJ-4.2 — `omittedMessageIds` is the stable unique union of DIRECT removals plus
        // omissions INHERITED from consumed blocks. The compiler carries direct removals
        // only; the inheritance is bind's because the journal those blocks live in is only
        // in scope here. A retained parent may not also be omitted: an inherited omission
        // that named one would be a genuine inconsistency (an omitted parent's outputs are
        // bodyless, so it could not have been selected and retained), and it fails closed at
        // step 10 through the same validator the loader runs — not silently dropped.
        const omitted = new Set(draft.omittedMessageIds)
        const consumedBlocks: ConsumedBlockEvidence[] = []
        for (const consumedId of draft.consumedBlockIds) {
            const producer = recordByBlockId.get(consumedId)
            if (!producer) {
                throw new UnboundDraftError(
                    `Staged compress (seq ${seq}) consumes block b${consumedId}, which has no ` +
                        `journal record; the commit graph would be unclosable (CJ-4.4).`,
                )
            }
            consumedBlocks.push({
                blockId: consumedId,
                producerKind: producer.kind,
                anchorMessageId: producer.anchorMessageId,
                storedSummaryFingerprint: computeStoredSummaryFingerprint(producer.storedSummary),
            })
            if (producer.kind === "exact-compress") {
                for (const messageId of producer.omittedMessageIds) omitted.add(messageId)
            }
        }

        // CI-1 — a compress that leaves its parent standing marks the ordinary outputs in
        // that parent, and those marks become journal-backed `compress-induced` revisions
        // rather than flat state. An output in a REMOVABLE parent gets none: it leaves with
        // its parent (§6.2 "subsumed"), so a revision would claim a transition nothing sees.
        const retainedSet = new Set(draft.retainedMessageIds)
        const inducedOutputIds: string[] = []
        for (const callID of op?.tool === "compress" ? op.manageableToolIds : []) {
            const parentMessageId = raw.toolsByCallId.get(callID)?.parentMessageId
            if (parentMessageId === undefined || !retainedSet.has(parentMessageId)) continue
            inducedOutputIds.push(callID)
            inducedRevisions.push({ callID, authoredKey: draft.authoredKey })
        }

        const marginal = [...omitted].filter((messageId) => !preCommitOmitted.has(messageId))

        boundSummaryTokenTotal += countSummaryTokens(storedSummary)
        placeholderSummaryTokenTotal +=
            op?.tool === "compress" ? (op.newSummaryTokens ?? 0) : 0

        const topology = {
            selectedSourceMessageIds: draft.selectedSourceMessageIds,
            removableMessageIds: draft.removableMessageIds,
            omittedMessageIds: [...omitted],
            retainedMessageIds: draft.retainedMessageIds,
            marginallyNewlyOmittedMessageIds: marginal,
            inducedOutputIds,
            createdBlockId: blockId,
            anchorMessageId: draft.anchorMessageId,
            consumedBlocks,
            preserveEvidence: draft.preserveEvidence,
        }

        compressRecords.push({
            kind: "exact-compress",
            authoredKey: draft.authoredKey,
            ...topology,
            storedSummary,
            commit: commitBoundary,
            // Filled after the bound fingerprint exists — an origin proof naming the
            // candidate cannot be an input to the digest that proves it.
            originProof: { kind: "bound-candidate", originBoundFingerprint: "" },
            forkLineage: [],
            recordIntegrityFingerprint: "",
        })
    }

    // --- (9) output revisions, in authored order --------------------------
    const outputRevisions: Array<{ callID: string; revision: ToolRevision }> = [
        ...outputDrafts.map((draft) => ({
            callID: draft.callID,
            revision: {
                representation: draft.representation,
                commit: commitBoundary,
                authoredKey: draft.authoredKey,
                source: draft.source,
            } as ToolRevision,
        })),
        ...inducedRevisions.map(({ callID, authoredKey }) => ({
            callID,
            revision: {
                representation: { kind: "prune" as const },
                commit: commitBoundary,
                authoredKey,
                source: "compress-induced" as const,
            } as ToolRevision,
        })),
    ]

    // --- (9) both currencies, from the exact bound bytes ------------------
    // §6.1: "Real-ID effects are authoritative … never the placeholder estimate." The staged
    // estimate values a summary through `PLACEHOLDER_BLOCK_ID_FOR_STAGED_TOKEN_ESTIMATE`
    // (999999, `compress.ts:35`); the committed bytes carry the real ID, so the correction
    // is the difference between the two renderings and it is applied ONCE, to the plan's
    // signed total.
    const summaryCorrection = boundSummaryTokenTotal - placeholderSummaryTokenTotal
    const finalSignedDelta = plan.ordinaryEffects.finalSignedDelta - summaryCorrection
    const nonnegativeManagedCredit = Math.max(
        0,
        plan.ordinaryEffects.nonnegativeManagedCredit - summaryCorrection,
    )

    const ordinaryEffects: OrdinaryCurrencyEffects = {
        ...plan.ordinaryEffects,
        reading: reading ?? plan.ordinaryEffects.reading,
        finalSignedDelta,
        baselineDelta: finalSignedDelta,
        nonnegativeManagedCredit,
    }

    // Pre/post-reading attribution is a BIND-time property (§6.1): it depends on the exact
    // provider reading this candidate anchors to, which an unbound plan has no commit for.
    // A target at or before the reading's message was already counted in that reading, so
    // removing it reduces the ESTABLISHED base; a target after it reduces projected growth.
    const readingOrdinal =
        reading === null ? -1 : raw.orderedMessageIds.indexOf(reading.messageId)
    const overflowPerIntent: OverflowCurrencyEffects["perIntent"] = {}
    let preReadingDelta = 0
    let postReadingDelta = 0
    for (const [seqKey, entry] of Object.entries(plan.overflowEffects.perIntent)) {
        const op = opBySeq.get(Number(seqKey))
        const total = entry.preReading + entry.postReading
        const preReading =
            readingOrdinal >= 0 && op !== undefined && isAtOrBeforeReading(op, raw, readingOrdinal)
                ? total
                : 0
        const postReading = total - preReading
        overflowPerIntent[seqKey] = { preReading, postReading, provenCredit: entry.provenCredit }
        preReadingDelta += preReading
        postReadingDelta += postReading
    }

    const overflowEffects: OverflowCurrencyEffects = {
        ...plan.overflowEffects,
        projectionBase:
            reading === null
                ? { kind: "current-active-view" }
                : { kind: "provider-reading", reading },
        preReadingDelta,
        postReadingDelta,
        // §9.4's charge answers a LARGER-PREDECESSOR selection — a compression undo that
        // restores source and therefore grows context. Bind applies forward operations, so
        // nothing it commits can grow the view; the charge that matters is the one
        // reconciliation binds when a commit stops surviving (§9.3, `overflowBoundEffects`).
        // Zero here is a determination, not a deferral.
        conservativeGrowthCharge: 0,
        provenRemovalCredit: nonnegativeManagedCredit,
        perIntent: overflowPerIntent,
    }

    // --- (10) validate topology, binder side ------------------------------
    // The SAME validator the loader runs. A graph that could be written but not read is the
    // failure mode running one function on both sides prevents.
    const candidateJournal: CompressJournal = [...baseJournal, ...compressRecords]
    validateCompressionGraph(candidateJournal, {
        nextCompressBlockId: prepared.candidate.nextCompressBlockId,
    })

    // --- (11) fingerprints + the shared commit ----------------------------
    const boundFingerprint = computeBoundFingerprint({
        sourceGeneration: state.managementActivityGeneration,
        rawIdentity: computeOrderedPartIdsFingerprint(raw.orderedMessageIds),
        commitBoundary,
        orderedIntentKeys,
        allocatedIds: compressRecords.map((record) => record.createdBlockId),
        outputRevisions,
        // The topology projection, deliberately NOT the record objects: a record carries the
        // origin proof and integrity fingerprint that are DERIVED from this digest, so
        // hashing the records themselves would be circular.
        completeCompressionTopology: compressRecords.map((record) => ({
            createdBlockId: record.createdBlockId,
            anchorMessageId: record.anchorMessageId,
            selectedSourceMessageIds: record.selectedSourceMessageIds,
            removableMessageIds: record.removableMessageIds,
            omittedMessageIds: record.omittedMessageIds,
            retainedMessageIds: record.retainedMessageIds,
            marginallyNewlyOmittedMessageIds: record.marginallyNewlyOmittedMessageIds,
            inducedOutputIds: record.inducedOutputIds,
            consumedBlocks: record.consumedBlocks,
            preserveEvidence: record.preserveEvidence,
        })),
        exactSummaryBytes: compressRecords.map((record) => record.storedSummary),
        ordinaryEffects,
        overflowEffects,
    })

    for (const record of compressRecords) {
        record.originProof = { kind: "bound-candidate", originBoundFingerprint: boundFingerprint }
        record.recordIntegrityFingerprint = computeRecordIntegrityFingerprint({
            originProof: record.originProof,
            currentTopology: {
                createdBlockId: record.createdBlockId,
                anchorMessageId: record.anchorMessageId,
                selectedSourceMessageIds: record.selectedSourceMessageIds,
                removableMessageIds: record.removableMessageIds,
                omittedMessageIds: record.omittedMessageIds,
                retainedMessageIds: record.retainedMessageIds,
                consumedBlocks: record.consumedBlocks,
                preserveEvidence: record.preserveEvidence,
            },
            currentCommit: record.commit,
            forkLineage: record.forkLineage,
        })
    }

    return {
        sourceGeneration: state.managementActivityGeneration,
        orderedIntentKeys,
        commitBoundary,
        outputRevisions,
        compressRecords,
        ordinaryEffects,
        overflowEffects,
        boundFingerprint,
    }
}

/**
 * Whether every message this intent touches sits at or before the provider reading.
 *
 * "Every", not "any": a batch straddling the reading is charged post-reading, which
 * overestimates the projected request rather than under-counting it — §9.4's stated
 * preference. Mirrors `isPreAnchorOperation`'s all-targets rule so the two attributions of
 * the same batch cannot disagree in direction.
 */
function isAtOrBeforeReading(
    op: StagedOperation,
    raw: RawMessageIndex,
    readingOrdinal: number,
): boolean {
    const ordinals: number[] = []
    const pushMessage = (messageId: string | undefined): void => {
        if (!messageId) return
        const index = raw.orderedMessageIds.indexOf(messageId)
        if (index >= 0) ordinals.push(index)
    }
    if (op.tool === "prune") {
        for (const callID of op.callIDs) pushMessage(raw.toolsByCallId.get(callID)?.parentMessageId)
    } else if (op.tool === "extract-distill") {
        pushMessage(raw.toolsByCallId.get(op.callID)?.parentMessageId)
    } else {
        for (const messageId of op.manageableMessageIds) pushMessage(messageId)
        if (ordinals.length === 0) pushMessage(op.anchorMessageId)
    }
    return ordinals.length > 0 && ordinals.every((index) => index <= readingOrdinal)
}
