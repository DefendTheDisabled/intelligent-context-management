/** CP-ctx-054 P3: complete, inert graph fork. No disk or SessionState writes.
 * Source/child gate is identical; per-record remapping reuses the earlier candidate engine.
 */
import type { ForkLineageHop, ToolRevisionStreamJournal, WithParts } from "./types"
import type { SessionForkInfo } from "../fork"
import { remapAuthoredKey, remapCommitBoundary } from "../fork"
import { buildRawMessageIndex } from "../messages/active-representation"
import { commitIdentityKey } from "./compress-journal"
import { computeForkMappingFingerprint, computeOrderedPartIdsFingerprint } from "./fingerprints"
import { candidateCommitSurvival } from "./output-authority-candidate-render"
import {
    candidateIntegrity, validateOutputAuthorityCandidateGraph,
    type CandidateCompressionRecord, type OutputAuthorityCandidateGraph,
} from "./output-authority-candidate-graph"
import {
    buildForkTargetIndex, projectForkedExactCandidateRecord, remapToolRevisionStreamCandidate,
    type ForkedToolRevisionStreamResult,
} from "./output-authority-fork-candidate"
import { OutputAuthorityCandidateError } from "./output-authority-candidate-validators"

type SupportedRecord = Exclude<CandidateCompressionRecord, { kind: "recorded-v6-exact-compress" }>
type SupportedGraph = Omit<OutputAuthorityCandidateGraph, "records"> & { records: SupportedRecord[] }

export function projectForkedOutputAuthorityCandidateGraph(
    source: OutputAuthorityCandidateGraph,
    sourceMessages: readonly WithParts[],
    input: SessionForkInfo,
    targetMessages: WithParts[],
): {
    graph: SupportedGraph
    replay: ReturnType<typeof validateOutputAuthorityCandidateGraph>
    installable: false
} {
    const sourceRaw = buildRawMessageIndex(sourceMessages)
    validateOutputAuthorityCandidateGraph(source, sourceRaw)
    if (source.records.some((record) => record.kind === "recorded-v6-exact-compress") || source.historicalOutputPrefix !== undefined) {
        throw new OutputAuthorityCandidateError("historical graph fork is unsupported at H2; preserve the complete source authority")
    }
    const targetRaw = buildRawMessageIndex(targetMessages)
    const target = buildForkTargetIndex(targetMessages)
    const sourceSurvives = candidateCommitSurvival(sourceRaw, computeOrderedPartIdsFingerprint)
    const fail = (message: string): never => { throw new OutputAuthorityCandidateError(message) }
    const sourceByTarget = new Map<string, string>()
    for (const [sourceId, targetId] of Object.entries(input.messageIDMap)) {
        if (!sourceRaw.messagesById.has(sourceId) || !targetRaw.messagesById.has(targetId) || sourceByTarget.has(targetId)) {
            fail("fork message mapping is missing or ambiguous")
        }
        sourceByTarget.set(targetId, sourceId)
    }
    // Validate the mapping claims the lineage fingerprint will attest. Tool commit remapping
    // may resolve by unchanged CallID; that does not license a contradictory supplied part map.
    const partParents = (raw: typeof sourceRaw): Map<string, string | null> => {
        const parents = new Map<string, string | null>()
        for (const [messageId, parts] of raw.partsByMessageId) for (const partId of parts.orderedIds) {
            parents.set(partId, parents.has(partId) ? null : messageId)
        }
        return parents
    }
    const sourcePartParents = partParents(sourceRaw), targetPartParents = partParents(targetRaw)
    const mappedParts = new Set<string>()
    for (const [from, to] of Object.entries(input.partIDMap)) {
        const sourceParent = sourcePartParents.get(from), targetParent = targetPartParents.get(to)
        if (!sourceParent || !targetParent || input.messageIDMap[sourceParent] !== targetParent || mappedParts.has(to)) {
            fail("fork part mapping is missing, contradictory or ambiguous")
        }
        mappedParts.add(to)
    }
    let lastCopiedMessageId: string | undefined
    let previousRank = -1
    for (const targetId of targetRaw.orderedMessageIds) {
        const sourceId = sourceByTarget.get(targetId)
        if (!sourceId) fail("target message has no source mapping")
        const rank = sourceRaw.messageIndexById.get(sourceId!)!
        if (rank <= previousRank) fail("fork changes source message order")
        previousRank = rank
        lastCopiedMessageId = sourceId
    }
    const copied = new Set(input.copiedCallIDs)
    if (copied.size !== input.copiedCallIDs.length || targetRaw.duplicateToolCallIds.size || targetRaw.duplicateMessageIds.size) {
        fail("fork has ambiguous copied identity")
    }
    for (const callId of copied) {
        const from = sourceRaw.toolsByCallId.get(callId)
        const to = targetRaw.toolsByCallId.get(callId)
        if (!from || !to || input.messageIDMap[from.parentMessageId] !== to.parentMessageId) fail("copied call has wrong or missing parent")
    }
    // Authored/commit tool parts may be present without membership in the managed-output
    // copiedCallIDs set (remapAuthoredKey's incumbent contract). Target presence proves those;
    // only output effects/streams use copiedCallIDs as their carry predicate.

    // One remap per stream, one ownership scan, independent of records sharing that stream.
    const remappedStreams = new Map<string, ForkedToolRevisionStreamResult>()
    const matches = new Map<string, number[]>()
    const targetIndices = new Map<string, Map<number, number>>()
    const revisions: ToolRevisionStreamJournal = {}
    const sourceStreams = new Map(Object.entries(source.outputs.revisions))
    for (const [callId, stream] of Object.entries(source.outputs.revisions)) {
        // Historical exact ownership survives a render floor; the source graph gate has
        // already proved the exact pair. This table grants no rendering eligibility.
        for (let index = 0; index < stream.revisions.length; index++) {
            const row = stream.revisions[index]
            if (row.source !== "compress-induced") continue
            const identity = commitIdentityKey(row.commit)
            if (identity === null) continue
            const key = JSON.stringify([callId, identity])
            const indices = matches.get(key) ?? []
            indices.push(index)
            matches.set(key, indices)
        }
        if (!copied.has(callId)) continue
        const remapped = remapToolRevisionStreamCandidate(stream, input, target, sourceSurvives)
        remappedStreams.set(callId, remapped)
        if (remapped.status === "carried") {
            revisions[callId] = remapped.stream
            targetIndices.set(callId, new Map(remapped.survivingSourceIndices.map((sourceIndex, targetIndex) => [sourceIndex, targetIndex])))
        }
    }
    const boundary = lastCopiedMessageId ? { lastCopiedMessageId } : undefined
    const mappingFingerprint = boundary ? computeForkMappingFingerprint({
        sourceSessionId: input.sourceSessionID, targetSessionId: input.targetSessionID,
        sourceForkBoundary: boundary, messageIDMap: input.messageIDMap,
        partIDMap: input.partIDMap, copiedCallIDs: copied,
    }) : undefined
    const mapIds = (ids: readonly string[]): string[] => ids.flatMap((id) => input.messageIDMap[id] ? [input.messageIDMap[id]] : [])
    const records: SupportedRecord[] = []
    for (const record of source.records) {
        if (record.kind === "recorded-v6-exact-compress") {
            throw new OutputAuthorityCandidateError("historical graph fork is unsupported at H2; preserve the complete source authority")
        }
        if (!boundary || !mappingFingerprint) continue // empty copied prefix mints no lineage
        if (!sourceSurvives(record.commit)) continue
        const priorHop = record.forkLineage.at(-1)
        if (priorHop && priorHop.targetSessionId !== input.sourceSessionID) fail("fork lineage source session mismatch")
        const hop: ForkLineageHop = {
            sourceSessionId: input.sourceSessionID, targetSessionId: input.targetSessionID,
            sourceRecordIntegrityFingerprint: record.recordIntegrityFingerprint,
            sourceForkBoundary: { ...boundary, mappingFingerprint },
        }
        if (record.kind === "exact-compress") {
            const result = projectForkedExactCandidateRecord(record, sourceRaw,
                sourceStreams, input, target, targetRaw,
                { hop, streams: remappedStreams, matches, targetIndices })
            if (result.status === "failed") fail(result.reason)
            if (result.status === "carried") records.push(result.validationOnlyCandidate)
            continue
        }
        const commit = remapCommitBoundary(record.commit, input, target)
        if (!commit) continue
        if (record.kind === "legacy-compress" && !input.messageIDMap[record.anchorMessageId]) continue
        const consumedBlocks = (record.consumedBlocks ?? []).map((edge) => {
            const anchorMessageId = input.messageIDMap[edge.anchorMessageId]
            if (!anchorMessageId) fail("consumed edge anchor cannot be mapped")
            return { ...edge, anchorMessageId }
        })
        if (record.kind === "legacy-compress") {
            records.push({ ...record, anchorMessageId: input.messageIDMap[record.anchorMessageId], consumedBlocks,
                forkLineage: [...record.forkLineage, hop] })
        } else {
            const authoredKey = remapAuthoredKey(record.authoredKey, input, target)
            if (!authoredKey) fail("carried removal has no remappable authored key")
            records.push({ ...record, commit, authoredKey: authoredKey!, consumedBlocks, forkLineage: [...record.forkLineage, hop] })
        }
    }
    for (const record of records) if (record.kind !== "exact-compress") record.recordIntegrityFingerprint = candidateIntegrity(record)
    // Quarantine remains evidence in source coordinates, never remapped into active streams.
    // A fork retains it only for a copied call; if that call now appears, it STILL stays inactive.
    const graph: SupportedGraph = structuredClone({
        records,
        outputs: { outputRepresentationAuthority: "journal", revisions,
            unresolvedLegacyOutputBaselines: source.outputs.unresolvedLegacyOutputBaselines.filter((entry) => copied.has(entry.callId)) },
        legacyCompressedMessageIds: mapIds(source.legacyCompressedMessageIds),
        nextCompressBlockId: source.nextCompressBlockId,
    })
    const replay = validateOutputAuthorityCandidateGraph(graph, targetRaw)
    return { graph, replay, installable: false }
}
