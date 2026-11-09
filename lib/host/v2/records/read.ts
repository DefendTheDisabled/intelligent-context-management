import type {
    AuthoredMutationKey,
    CommitBoundary,
    CompressOutputEffect,
    ExactCompressCommitRecordCandidate,
    RawMessageIndex,
    ToolRevision,
    WithParts,
} from "../../../state/types"
import type {
    CandidateCompressionRecord,
    OutputAuthorityCandidateGraph,
} from "../../../state/output-authority-candidate-graph"
import { validateOutputAuthorityCandidateGraph } from "../../../state/output-authority-candidate-graph"
import { validateExactCompressCommitRecordCandidateTopology } from "../../../state/output-authority-candidate-validators"
import {
    buildRawMessageIndex,
    deriveAppliedCallIndex,
    type AppliedCallGraph,
} from "../../../messages/active-representation"
import {
    candidateRecordIntegrityHasher,
    computeOriginMigrationFingerprint,
    computeStoredSummaryFingerprint,
    computeOrderedPartIdsFingerprint,
} from "../../../state/fingerprints"
import { recomputeRecordIntegrity } from "../../../state/migration"
import {
    asyncRegionKey,
    type AsyncRegionJournal,
    type AsyncRegionTargetEvidenceStore,
    classifyAsyncCallbacks,
    admitStructuralCandidate,
} from "../../../messages/async-task-return"
import { nativeCallbackSpan } from "../async"
import type { MappedRows } from "../evidence"
import { isSummaryCompaction } from "../source"
import type { CoreRecordView, CoreView } from "./types"
import { CarrierMeta, RecordMeta, type IcmRecordMeta } from "./meta"
import { CoreRecordReadRefusal } from "./errors"

/** Decoded storage facts, not a certified v1 replay graph. A stored predecessor's kind
 * does not say which population projection a later operation consumed. */
export interface DecodedRecordHistory {
    graph: OutputAuthorityCandidateGraph
    regions: AsyncRegionJournal
    evidence: AsyncRegionTargetEvidenceStore
    carriers: Map<number, string>
    appliedInputs: CoreRecordView[]
    withholding: CoreRecordView[]
}

/** Only the strict/projected readers below certify this as an ordinary v1 policy graph. */
export interface RecordGraph extends DecodedRecordHistory {}

/** The newer stored withholding commit presents; history and other kinds stay intact. */
export function selectWithholdingHeads(entries: readonly CoreRecordView[]): CoreRecordView[] {
    const live = entries.filter((entry) => !entry.retired && !entry.masked)
    const heads = new Map<string, CoreRecordView>(), discarded = new Set<CoreRecordView>()
    for (const entry of live) {
        const record = entry.record
        if (record?.kind !== "replace" || record.recoverable !== true ||
            (entry.meta as IcmRecordMeta | undefined)?.kind !== "withholding") continue
        const key = JSON.stringify([record.target.messageID, record.field,
            record.field === "tool.output" ? record.target.callID : record.target.ordinal ?? null])
        const old = heads.get(key)
        if (!old || entry.createdSeq > old.createdSeq) {
            if (old) discarded.add(old)
            heads.set(key, entry)
        } else discarded.add(entry)
    }
    return live.filter((entry) => !discarded.has(entry))
}

/** CP-077 needs historical products and their staging rows, not source-history
 * presentation. Masks are included; Core retirement alone removes this evidence. */
export function readAppliedCallEvidence(
    view: CoreView,
    mapped: MappedRows,
    sourceText: ReadonlyMap<string, string>,
) {
    const records: AppliedCallGraph["records"][number][] = []
    const revisions: Record<string, { revisions: ToolRevision[] }> = {}
    for (const entry of view.records) {
        if (entry.retired) continue
        try {
            const meta = (entry.kind === "carrier" ? CarrierMeta : RecordMeta).parse(entry.meta),
                record = entry.record
            if (!meta.authored) continue
            if (!record) throw new Error("ICM applied evidence body missing")
            if (meta.kind === "exact-compress" && record.kind === "carrier") {
                if (!meta.blockId) throw new Error("ICM applied block identity missing")
                records.push({
                    kind: "exact-compress",
                    createdBlockId: meta.blockId,
                    authoredKey: authoredAt(mapped, meta.authored.seq, meta.authored.callId),
                    commit: { kind: "legacy-unanchored" },
                })
            } else if (
                meta.source === "extract-distill" &&
                meta.form === "extract-distill" &&
                record.kind === "replace" &&
                typeof record.value === "string"
            ) {
                let product = record.value
                if (record.field === "text") {
                    const target = mapped.messages.find(
                        (message) => message.info.id === record.target.messageID,
                    )
                    if (!target) throw new Error("ICM applied text target missing")
                    const rawText = sourceText.get(record.target.messageID)
                    if (rawText === undefined) throw new Error("ICM applied text source missing")
                    const admitted = admitStructuralCandidate(target, target.parts[0])
                    const span =
                        meta.bodyStart !== undefined && meta.bodyEnd !== undefined
                            ? { bodyStart: meta.bodyStart!, bodyEnd: meta.bodyEnd! }
                            : (target.host && nativeCallbackSpan(target.host.row, rawText)) ||
                              (admitted.kind === "admitted" ? admitted.envelope : null)
                    if (!span) throw new Error("ICM applied text span missing")
                    if (
                        span.bodyEnd < span.bodyStart ||
                        span.bodyEnd > rawText.length ||
                        !record.value.startsWith(rawText.slice(0, span.bodyStart)) ||
                        !record.value.endsWith(rawText.slice(span.bodyEnd))
                    )
                        throw new Error(
                            "ICM applied text span does not preserve its source envelope",
                        )
                    product = record.value.slice(
                        span.bodyStart,
                        record.value.length - (rawText.length - span.bodyEnd),
                    )
                }
                revisions[entry.id] = {
                    revisions: [
                        {
                            source: "extract-distill",
                            representation: { kind: "extract-distill", text: product },
                            authoredKey: authoredAt(
                                mapped,
                                meta.authored.seq,
                                meta.authored.callId,
                            ),
                            commit: { kind: "legacy-unanchored" },
                        },
                    ],
                }
            }
        } catch (error) {
            throw new CoreRecordReadRefusal(entry.id, entry.kind, error)
        }
    }
    return deriveAppliedCallIndex({ records, outputs: { revisions } }, {}, () => true)
}
export function authoredAt(mapped: MappedRows, seq: number, callId: string): AuthoredMutationKey {
    const message = mapped.bySeq.get(seq)
    const partIndex =
        message?.parts.findIndex((part) => part.type === "tool" && part.callID === callId) ?? -1
    if (!message || partIndex < 0)
        throw new Error(`ICM record authored seq/call does not resolve: ${seq}/${callId}`)
    const row = mapped.rowByID.get(message.info.id)!
    return {
        messageId: message.info.id,
        messageOrdinal: row.ordinal ?? seq,
        messageCreatedAt: message.info.time.created,
        partIndex,
        partId: message.parts[partIndex].id,
        callId,
    }
}
export function boundaryAt(
    view: CoreView,
    entry: CoreRecordView,
    mapped: MappedRows,
    executor?: string,
): CommitBoundary {
    const commit = view.commits.find((item) => item.revision === entry.createdSeq)
    // M3d: a v1 import commit is one Core commit holding many historical groups. A group v1 applied
    // by an execute call stamps that call as `executor`; the group's author row is the entry's own.
    // Never guess among a row's execute calls: without the stamp it is the row's request tail.
    // The stamp, not the creating commit, names the boundary: Core keeps a group's records while
    // their own author row survives, after a fork or revert has removed the outer import commit's
    // row (A7 delta F1). A stamp must still resolve to exactly one call in that row, or the read refuses.
    if (commit?.authorKind === "tool-call" || executor !== undefined) {
        const author = mapped.bySeq.get(entry.authorSeq!)
        const candidates =
            author?.parts.filter(
                (item) =>
                    item.type === "tool" &&
                    (executor ? item.callID === executor : item.tool === "execute-management"),
            ) ?? []
        const part = candidates.length === 1 ? candidates[0] : undefined
        if (!author || !part || part.type !== "tool")
            throw new Error("ICM Core author does not resolve")
        return {
            kind: "tool-call",
            messageId: author.info.id,
            partId: part.id,
            callId: part.callID,
        }
    }
    // Core owns author lifetime. A host-only control row has no v1 part; use the
    // mapped request tail preceding that bound rather than inventing a control body.
    const tailRow =
        entry.authorSeq === undefined
            ? undefined
            : view.rows.findLast((row) => row.seq <= entry.authorSeq! && mapped.bySeq.has(row.seq))
    const message = tailRow && mapped.bySeq.get(tailRow.seq)
    if (!message) return { kind: "legacy-unanchored" }
    const tail = message.parts.at(-1)
    return tail
        ? {
              kind: "request-tail",
              messageId: message.info.id,
              messageCreatedAt: message.info.time.created,
              tailPartId: tail.id,
              tailPartIndex: message.parts.length - 1,
              orderedPartIdsFingerprint: computeOrderedPartIdsFingerprint(
                  message.parts.map((part) => part.id),
              ),
          }
        : { kind: "legacy-message", messageId: message.info.id }
}

/** Shared storage decoding; its explicit destinations separate historical facts from policy. */
function decodeRecordFacts(
    view: CoreView,
    mapped: MappedRows,
    highWater: number,
    entries: readonly CoreRecordView[],
    destination: "history" | "strict" | "population",
    applicable: readonly CoreRecordView[] = entries,
): { decoded: DecodedRecordHistory; raw: RawMessageIndex } {
    const live = entries.filter((entry) => !entry.retired)
    const retiredCarriers = new Set(
        view.records
            .filter((entry) => entry.kind === "carrier" && entry.retired)
            .map((entry) => entry.id),
    )
    // A projection can omit a healthy carrier. Only Core's actual retirement makes a unit orphaned.
    const orphaned = (entry: CoreRecordView) =>
        entry.unit !== undefined && retiredCarriers.has(entry.unit)
    const parsed = new Map(
        live.map((entry) => {
            try {
                if (!entry.record) throw new Error(`ICM record body missing: ${entry.id}`)
                return [
                    entry.id,
                    (entry.kind === "carrier" ? CarrierMeta : RecordMeta).parse(entry.meta),
                ] as const
            } catch (error) {
                throw new CoreRecordReadRefusal(entry.id, entry.kind, error)
            }
        }),
    )
    const graph: OutputAuthorityCandidateGraph = {
        records: [],
        outputs: {
            outputRepresentationAuthority: "journal",
            revisions: {},
            unresolvedLegacyOutputBaselines: [],
        },
        legacyCompressedMessageIds: [],
        nextCompressBlockId: highWater + 1,
    }
    const regions: AsyncRegionJournal = {},
        evidence: AsyncRegionTargetEvidenceStore = {}
    const raw = buildRawMessageIndex(mapped.messages)
    const classifications = live.some((entry) => parsed.get(entry.id)!.region)
        ? classifyAsyncCallbacks(mapped.messages)
        : new Map()
    const foldedParents = new Map([...mapped.companions].map(([parent, child]) => [child, parent]))
    const carriers = new Map<number, string>(),
        appliedInputs: CoreRecordView[] = [],
        withholding: CoreRecordView[] = []
    const built = new Map<string, CandidateCompressionRecord>()
    const removedBlocks = new Set<number>()
    const omitsByUnit = new Map<string, Set<string>>()
    const activeOmitsByUnit = new Map<string, Set<string>>()
    const projectedLegacyUnits = new Set<string>()
    const ownedRevisions: { revision: ToolRevision; unit: string }[] = []
    const summaryHides = new Set<string>()
    const summaryRows = new Set(mapped.messages.filter(isSummaryCompaction).map((m) => m.info.id))
    for (const entry of live) {
        const record = entry.record!
        if (record.kind !== "replace" || parsed.get(entry.id)!.kind !== "exact-compress") continue
        if (
            !entry.unit ||
            record.field !== "text" ||
            record.value !== "" ||
            record.target.ordinal !== undefined ||
            !summaryRows.has(record.target.messageID)
        )
            throw new CoreRecordReadRefusal(
                entry.id,
                entry.kind,
                new Error(
                    'ICM summary hide requires a linked text replacement on a completed non-window checkpoint, with value "" and no ordinal',
                ),
            )
        summaryHides.add(entry.id)
    }
    for (const entry of live)
        if ((entry.kind === "omit" || summaryHides.has(entry.id)) && entry.unit) {
            const ids = omitsByUnit.get(entry.unit) ?? new Set<string>()
            for (const id of entry.targets) ids.add(foldedParents.get(id) ?? id)
            omitsByUnit.set(entry.unit, ids)
            if (destination === "population" && !entry.masked) {
                const active = activeOmitsByUnit.get(entry.unit) ?? new Set<string>()
                for (const id of entry.targets) active.add(foldedParents.get(id) ?? id)
                activeOmitsByUnit.set(entry.unit, active)
            }
        }
    const orderedIDs = (ids: Iterable<string>) =>
        [...new Set(ids)].sort(
            (a, b) => (raw.messageIndexById.get(a) ?? 0) - (raw.messageIndexById.get(b) ?? 0),
        )
    const floor = new Set(
        live
            .filter(
                (entry) =>
                    (entry.kind === "omit" || summaryHides.has(entry.id)) &&
                    (!entry.unit || (orphaned(entry) && !entry.masked)),
            )
            .map((entry) => entry.id),
    )
    const priorOmitted = new Set<string>(
        live
            .filter((entry) => floor.has(entry.id))
            .flatMap((entry) => entry.targets.map((id) => foldedParents.get(id) ?? id)),
    )
    const rowID = (seq: number): string => {
        const row = mapped.bySeq.get(seq)
        if (!row) throw new Error(`ICM record seq does not resolve: ${seq}`)
        return row.info.id
    }
    const rowIndexBySeq = new Map(view.rows.map((row, index) => [row.seq, index]))
    // R-82: a live physical carrier target is present even when the v1-shaped
    // mapper omits its control row. Reuse a real logical row, never fabricate one.
    // A terminal control uses the last real row; policy presentation restores the
    // carrier's physical placement after the unchanged v1 renderer has run.
    const logicalAnchors = new Map<string, string>()
    let nextLogical = mapped.messages.at(-1)?.info.id
    for (let index = view.rows.length - 1; index >= 0; index--) {
        const row = view.rows[index], message = mapped.bySeq.get(row.seq)
        if (message) nextLogical = message.info.id
        logicalAnchors.set(row.id, nextLogical ?? row.id)
    }
    const edges = (entry: CoreRecordView) =>
        entry.supersedes.flatMap((id) => {
            const predecessor = built.get(id)
            if (
                !predecessor ||
                predecessor.kind === "recorded-v6-exact-compress" ||
                predecessor.kind === "block-removal"
            )
                throw new Error(`ICM consumed carrier missing: ${id}`)
            return [
                {
                    blockId: predecessor.createdBlockId,
                    producerKind: predecessor.kind,
                    anchorMessageId: predecessor.anchorMessageId,
                    storedSummaryFingerprint: computeStoredSummaryFingerprint(
                        predecessor.storedSummary,
                    ),
                },
            ]
        })
    const ordered = [...live].sort(
        (a, b) =>
            a.createdSeq - b.createdSeq ||
            (parsed.get(a.id)!.blockId ?? 0) - (parsed.get(b.id)!.blockId ?? 0) ||
            (a.kind === "carrier" ? -1 : b.kind === "carrier" ? 1 : 0),
    )
    for (const entry of ordered) {
        try {
            const record = entry.record!,
                meta = parsed.get(entry.id)!
            // Recoverable notices have target lifetime, not the ordinary commit's author.
            if (record.kind === "omit" || summaryHides.has(entry.id)) {
                if (floor.has(entry.id))
                    graph.legacyCompressedMessageIds.push(
                        ...entry.targets.map((id) => foldedParents.get(id) ?? id),
                    )
                continue
            }
            if (meta.kind === "applied-call") {
                appliedInputs.push(entry)
                continue
            }
            if (meta.kind === "withholding") {
                withholding.push(entry)
                continue
            }
            // A live hide of an already retired carrier is Core's no-op, not a forged bN removal.
            if (record.kind === "hideCarrier" && retiredCarriers.has(record.carrier)) continue
            const commit: CommitBoundary =
                meta.kind === "legacy-compress" ||
                (meta.kind === "tool" && !meta.authored && meta.source !== "compress-induced") ||
                (meta.source === "compress-induced" && (!entry.unit || orphaned(entry)))
                    ? { kind: "legacy-unanchored" }
                    : boundaryAt(view, entry, mapped, meta.executor)
            const authoredKey =
                meta.authored && authoredAt(mapped, meta.authored.seq, meta.authored.callId)
            if (record.kind === "carrier") {
                if (!meta.blockId) throw new Error("ICM carrier identity missing")
                const consumedBlocks = edges(entry)
                const start = meta.range && mapped.bySeq.get(meta.range.startSeq)
                const common = {
                    createdBlockId: meta.blockId,
                    anchorMessageId:
                        start &&
                        isSummaryCompaction(start) &&
                        omitsByUnit.get(entry.id)?.has(start.info.id)
                            ? start.info.id
                            : logicalAnchors.get(record.anchor) ?? record.anchor,
                    storedSummary: record.text,
                    consumedBlocks,
                    commit,
                    forkLineage: [],
                    originProof: {
                        kind: "bound-candidate" as const,
                        originBoundFingerprint: "core-record-readback",
                    },
                    recordIntegrityFingerprint: "",
                }
                let result: CandidateCompressionRecord
                const legacy = (): CandidateCompressionRecord => {
                    const value: CandidateCompressionRecord = {
                        ...common,
                        kind: "legacy-compress",
                        // Legacy and exact projections share the same logical presence.
                        anchorMessageId: common.anchorMessageId,
                        commit: { kind: "legacy-unanchored" },
                        originProof: {
                            kind: "legacy-migration",
                            originMigrationFingerprint: computeOriginMigrationFingerprint({
                                legacyBlockId: common.createdBlockId,
                                anchorMessageId: common.anchorMessageId,
                                storedSummary: record.text,
                                legacyFloorEvidence: [],
                            }),
                        },
                    }
                    value.recordIntegrityFingerprint = recomputeRecordIntegrity(value)
                    return value
                }
                if (meta.kind === "legacy-compress") result = legacy()
                else {
                    if (!authoredKey) throw new Error("ICM exact carrier lacks staging call")
                    if (!meta.range) throw new Error("ICM compress range missing")
                    const omitted = omitsByUnit.get(entry.id) ?? new Set<string>()
                    // CarrierMeta required original D. Index actual stored rows: absent event
                    // seqs cost no work, and a small old selection never rescans the transcript.
                    const direct: string[] = []
                    for (const [lo, hi] of meta.direct!) {
                        rowID(lo)
                        rowID(hi)
                        const start = rowIndexBySeq.get(lo),
                            end = rowIndexBySeq.get(hi)
                        if (start === undefined || end === undefined || start > end)
                            throw new Error("ICM direct selection endpoints disagree with raw rows")
                        for (let index = start; index <= end; index++)
                            direct.push(rowID(view.rows[index].seq))
                    }
                    // R81b: only Core-mandated keeps change D's readback partition.
                    // The durable receipt survives a goal ceasing to be newest; an
                    // arbitrary explicit keep is not evidence of that mandate.
                    const kept = direct.filter((id) => !omitted.has(id) &&
                        !applicable.some((item) => !item.retired && !item.masked && item.kind === "omit" && item.targets.includes(id as any)) &&
                        live.some((item) => {
                            const omit = item.record
                            if (item.unit !== entry.id || omit?.kind !== "omit") return false
                            const row = mapped.rowByID.get(id)
                            return row && omit.intervals.some((r) => r.lo <= row.seq && row.seq <= r.hi) &&
                                !item.targets.includes(id as any) && (row.keepOnly || view.commits.some((c) =>
                                    c.revision === item.createdSeq && c.normalized?.some((n) =>
                                        n.record === item.id && n.kept.includes(id as any))))
                        }))
                    const removable = orderedIDs(direct.filter((id) => !kept.includes(id)))
                    const retained = orderedIDs(
                        [...kept, ...(meta.preserve ?? []).map((item) => rowID(item.parentSeq))],
                    )
                    const selected = orderedIDs([...removable, ...retained])
                    const outputEffects: CompressOutputEffect[] = (meta.effects ?? []).map(
                        (effect) =>
                            ({
                                callId: effect.callId,
                                parentMessageId: rowID(effect.parentSeq),
                                disposition: effect.disposition,
                                ...(effect.disposition === "surviving-revision"
                                    ? { parentBases: effect.parentBases ?? [] }
                                    : {}),
                            }) as CompressOutputEffect,
                    )
                    const exact: ExactCompressCommitRecordCandidate = {
                        ...common,
                        kind: "exact-compress",
                        authoredKey,
                        selectedSourceMessageIds: selected,
                        removableMessageIds: removable,
                        retainedMessageIds: retained,
                        omittedMessageIds: orderedIDs(omitted),
                        marginallyNewlyOmittedMessageIds: orderedIDs(
                            [...omitted].filter((id) => !priorOmitted.has(id)),
                        ),
                        outputEffects,
                        preserveEvidence: (meta.preserve ?? []).map((item) => ({
                            callId: item.callId,
                            parentMessageId: rowID(item.parentSeq),
                            reason: item.reason,
                        })),
                    }
                    // Gap study X2: both digests from one serialization of the members the origin
                    // proof does not change (each equals computeCandidateRecordIntegrity(exact)).
                    const integrity = candidateRecordIntegrityHasher(exact)
                    exact.originProof = {
                        kind: "bound-candidate",
                        originBoundFingerprint: integrity(exact.originProof),
                    }
                    exact.recordIntegrityFingerprint = integrity(exact.originProof)
                    result = exact
                    if (destination === "history")
                        validateExactCompressCommitRecordCandidateTopology(exact, raw, "historical")
                    if (destination === "population") {
                        const inheritable = new Set(removable)
                        for (const id of entry.supersedes) {
                            const producer = built.get(id)
                            if (producer?.kind === "exact-compress")
                                for (const target of producer.omittedMessageIds)
                                    inheritable.add(target)
                        }
                        // R-79: topology belongs to THIS population. Never edit stored D/O to
                        // force an exact record: v1 already has a summary-only legacy kind.
                        const coherent =
                            omitted.size === inheritable.size &&
                            [...omitted].every((id) => inheritable.has(id)) &&
                            retained.every((id) => !omitted.has(id))
                        if (!coherent) {
                            result = legacy()
                            projectedLegacyUnits.add(entry.id)
                            // Partial applicability still hides its actually applied rows. This
                            // is projection-only floor authority, not a new durable floor write.
                            for (const id of activeOmitsByUnit.get(entry.id) ?? []) {
                                graph.legacyCompressedMessageIds.push(id)
                                priorOmitted.add(id)
                            }
                        }
                    }
                }
                graph.records.push(result)
                built.set(entry.id, result)
                carriers.set(meta.blockId, entry.id)
                if (result.kind === "exact-compress")
                    for (const id of result.omittedMessageIds) priorOmitted.add(id)
                graph.nextCompressBlockId = Math.max(graph.nextCompressBlockId, meta.blockId + 1)
                continue
            }
            if (record.kind === "hideCarrier") {
                if (!meta.blockId || !authoredKey)
                    throw new Error("ICM block removal identity missing")
                if (removedBlocks.has(meta.blockId)) continue
                const consumedBlocks = [...live]
                    .sort(
                        (a, b) =>
                            (parsed.get(a.id)!.edgeOrder ?? 0) - (parsed.get(b.id)!.edgeOrder ?? 0),
                    )
                    .flatMap((item) => {
                        if (
                            item.record?.kind !== "hideCarrier" ||
                            parsed.get(item.id)!.blockId !== meta.blockId
                        )
                            return []
                        if (retiredCarriers.has(item.record.carrier)) return []
                        const target = built.get(item.record.carrier)
                        if (
                            !target ||
                            target.kind === "recorded-v6-exact-compress" ||
                            target.kind === "block-removal"
                        )
                            throw new Error("ICM hidden carrier missing")
                        return [
                            {
                                blockId: target.createdBlockId,
                                producerKind: target.kind,
                                anchorMessageId: target.anchorMessageId,
                                storedSummaryFingerprint: computeStoredSummaryFingerprint(
                                    target.storedSummary,
                                ),
                            },
                        ]
                    })
                const result: CandidateCompressionRecord = {
                    kind: "block-removal",
                    authoredKey,
                    createdBlockId: meta.blockId,
                    consumedBlocks,
                    commit,
                    originProof: {
                        kind: "bound-candidate",
                        originBoundFingerprint: "core-record-readback",
                    },
                    forkLineage: [],
                    recordIntegrityFingerprint: "",
                }
                result.recordIntegrityFingerprint = recomputeRecordIntegrity(result)
                graph.records.push(result)
                removedBlocks.add(meta.blockId)
                graph.nextCompressBlockId = Math.max(graph.nextCompressBlockId, meta.blockId + 1)
                continue
            }
            if (!meta.source || !meta.form)
                throw new Error(`ICM revision metadata missing: ${entry.id}`)
            if (meta.region) {
                if (!authoredKey || record.kind !== "replace" || record.field !== "text")
                    throw new Error("ICM region record malformed")
                const message = mapped.bySeq.get(meta.region.seq)
                const classification = message && classifications.get(message.info.id)
                if (!message || classification?.kind !== "classified")
                    throw new Error("ICM region no longer classifies")
                const target = {
                    kind: "async-task-return-region" as const,
                    parentMessageId: message.info.id,
                    partId: message.parts[0].id,
                    region: meta.region.tag,
                }
                const key = asyncRegionKey(target),
                    rawText = (message.parts[0] as any).text as string
                if (
                    (meta.bodyStart !== undefined &&
                        meta.bodyStart !== classification.value.bodyStart) ||
                    (meta.bodyEnd !== undefined && meta.bodyEnd !== classification.value.bodyEnd)
                )
                    throw new Error("ICM region span does not resolve")
                const body = record.value.slice(
                    classification.value.bodyStart,
                    record.value.length - (rawText.length - classification.value.bodyEnd),
                )
                ;(regions[key] ??= []).push({
                    commit,
                    authoredKey,
                    source: meta.source as "prune" | "extract-distill" | "compress-induced",
                    representation:
                        meta.form === "prune"
                            ? { kind: "prune" }
                            : { kind: "extract-distill", text: body },
                })
                evidence[key] = { target, witness: classification.witness, sourceDescription: "" }
                continue
            }
            const callId =
                "callID" in record.target && record.target.callID
                    ? record.target.callID
                    : mapped.shells.get(record.target.messageID)?.callID
            const located = callId && raw.toolsByCallId.get(callId)
            if (!callId || !located || located.parentMessageId !== record.target.messageID)
                throw new Error("ICM revision target does not resolve")
            let value =
                record.kind === "replace" && typeof record.value === "string" ? record.value : ""
            if (meta.origin === "shell-result") {
                const span = mapped.shells.get(record.target.messageID)
                if (!span || meta.bodyStart !== span.bodyStart || meta.bodyEnd !== span.bodyEnd)
                    throw new Error("ICM shell span does not resolve")
                value = value.slice(span.bodyStart, value.length - span.tail.length)
            }
            const representation: ToolRevision["representation"] =
                meta.form === "prune"
                    ? { kind: "prune" }
                    : meta.form === "extract-distill"
                      ? { kind: "extract-distill", text: value }
                      : meta.form === "legacy-question"
                        ? {
                              kind: "legacy-opaque",
                              form: "question",
                              questionInput: "raw",
                              text: value,
                          }
                        : {
                              kind: "legacy-opaque",
                              form: meta.form === "legacy-edit" ? "edit" : "write",
                              text: value,
                          }
            const revision: ToolRevision = {
                representation,
                commit,
                ...(authoredKey ? { authoredKey } : {}),
                source: meta.source,
            }
            ;(graph.outputs.revisions[callId] ??= { renderFrom: 0, revisions: [] }).revisions.push(
                revision,
            )
            if (destination === "population" && meta.source === "compress-induced" && entry.unit)
                ownedRevisions.push({ revision, unit: entry.unit })
        } catch (error) {
            throw new CoreRecordReadRefusal(entry.id, entry.kind, error)
        }
    }
    for (const { revision, unit } of ownedRevisions)
        if (projectedLegacyUnits.has(unit)) revision.commit = { kind: "legacy-unanchored" }
    graph.legacyCompressedMessageIds = orderedIDs(graph.legacyCompressedMessageIds)
    return { decoded: { graph, regions, evidence, carriers, appliedInputs, withholding }, raw }
}

/** Historical storage facts/products keep D/O and authorship even when the complete durable
 * lineage is not one ordinary v1 graph. This result never installs policy or grants write authority. */
export function readRecordHistory(
    view: CoreView,
    mapped: MappedRows,
    highWater = 0,
    applicable: readonly CoreRecordView[] = view.records,
): DecodedRecordHistory {
    return decodeRecordFacts(view, mapped, highWater, view.records, "history", applicable).decoded
}

/** Decode, then the unchanged complete v1 validator. "population" is the policy read below;
 * "strict" (no masked-history projection) is the tests' strict oracle,
 * tests/host-v2-record-oracle.ts (necessity N5 moved its 3.x-unused wrapper there). */
export function certifyRecords(
    view: CoreView,
    mapped: MappedRows,
    highWater: number,
    entries: readonly CoreRecordView[],
    destination: "strict" | "population",
): RecordGraph {
    const { decoded, raw } = decodeRecordFacts(view, mapped, highWater, entries, destination)
    try {
        validateOutputAuthorityCandidateGraph(decoded.graph, raw)
    } catch (error) {
        throw new CoreRecordReadRefusal("graph", "graph", error)
    }
    return decoded
}

/** R-79 application view, then the unchanged complete v1 validator. Never persisted. */
export function readPolicyRecordGraph(
    view: CoreView,
    mapped: MappedRows,
    highWater: number,
    entries: readonly CoreRecordView[],
): RecordGraph {
    return certifyRecords(view, mapped, highWater, entries, "population")
}

type PopulationFunctions = Pick<
    typeof import("../owner-contract"),
    "lineage" | "applies" | "contains"
>

/** Core owns applicability; ICM adds only its masked-history selection below. */
function populationUnits(view: CoreView, runtime: PopulationFunctions) {
    if (!view.population) throw new Error("ICM policy view requires Core's population")
    const population = { lo: view.population.boundary, hi: Number.MAX_SAFE_INTEGER }
    const index = runtime.lineage(
        view.records.filter((entry) => !entry.retired),
        population,
    )
    const carrierIDs = new Set(
        view.records
            .filter(
                (entry) =>
                    !entry.retired && entry.kind === "carrier" && index.get(entry.id) === true,
            )
            .map((entry) => entry.id),
    )
    return {
        carrierIDs,
        applies: (entry: CoreRecordView) => runtime.applies(entry, population, index),
    }
}

/** CP-097 v0.20 lineage. Kept units are checkpoint text, not addressable policy blocks. */
export function policyRecords(
    view: CoreView,
    runtime: PopulationFunctions,
): readonly CoreRecordView[] {
    const { carrierIDs, applies } = populationUnits(view, runtime)
    const candidates = new Map(
        view.records
            .filter(
                (entry) =>
                    !entry.retired &&
                    (entry.kind === "carrier"
                        ? carrierIDs.has(entry.id)
                        : entry.record?.kind === "hideCarrier"
                          ? carrierIDs.has(entry.record.carrier)
                          : applies(entry)),
            )
            .map((entry) => [entry.id, entry]),
    )
    const selected = new Set<string>(),
        pending = [...candidates.values()].filter((entry) => !entry.masked).map((entry) => entry.id)
    for (const id of pending) {
        if (selected.has(id)) continue
        const entry = candidates.get(id)
        if (!entry) continue
        selected.add(id)
        pending.push(...entry.supersedes)
    }
    return view.records.filter((entry) => selected.has(entry.id))
}
