/** CP-ctx-054 P3: complete, inert graph fork. No disk or SessionState writes.
 * Source/child gate is identical; per-record remapping reuses the earlier candidate engine.
 */
import type { ForkLineageHop, ToolRevisionStreamJournal, WithParts } from "./types"
import type { SessionForkInfo } from "./ref-remap"
import { remapAuthoredKey, remapCommitBoundary, remapRevision } from "./ref-remap"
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
import { computeHistoricalV6RecordIntegrity, decodeHistoricalV6ExactRecord } from "./output-authority-historical-v6"

type SupportedRecord = Exclude<CandidateCompressionRecord, { kind: "recorded-v6-exact-compress" }>
type SupportedGraph = Omit<OutputAuthorityCandidateGraph, "records"> & { records: SupportedRecord[] }
export class CompressionMappingUnavailableError extends OutputAuthorityCandidateError {}

export function projectForkedOutputAuthorityCandidateGraph(
    source: SupportedGraph, sourceMessages: readonly WithParts[], input: SessionForkInfo, targetMessages: WithParts[],
): { graph: SupportedGraph; replay: ReturnType<typeof validateOutputAuthorityCandidateGraph>; installable: false }
// eslint-disable-next-line no-redeclare -- TypeScript overload, not a second runtime declaration.
export function projectForkedOutputAuthorityCandidateGraph(
    source: OutputAuthorityCandidateGraph, sourceMessages: readonly WithParts[], input: SessionForkInfo, targetMessages: WithParts[],
): { graph: OutputAuthorityCandidateGraph; replay: ReturnType<typeof validateOutputAuthorityCandidateGraph>; installable: false }
// eslint-disable-next-line no-redeclare -- Single implementation of the two typed overloads.
export function projectForkedOutputAuthorityCandidateGraph(
    source: OutputAuthorityCandidateGraph,
    sourceMessages: readonly WithParts[],
    input: SessionForkInfo,
    targetMessages: WithParts[],
): {
    graph: OutputAuthorityCandidateGraph
    replay: ReturnType<typeof validateOutputAuthorityCandidateGraph>
    installable: false
} {
    const sourceRaw = buildRawMessageIndex(sourceMessages)
    validateOutputAuthorityCandidateGraph(source, sourceRaw)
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
    const records: CandidateCompressionRecord[] = []
    for (const outer of source.records) {
        const record = outer.kind === "recorded-v6-exact-compress" ? outer.record : outer
        if (!boundary || !mappingFingerprint) continue // empty copied prefix mints no lineage
        if (!sourceSurvives(record.commit)) continue
        const priorHop = record.forkLineage.at(-1)
        if (priorHop && priorHop.targetSessionId !== input.sourceSessionID) fail("fork lineage source session mismatch")
        const hop: ForkLineageHop = {
            sourceSessionId: input.sourceSessionID, targetSessionId: input.targetSessionID,
            sourceRecordIntegrityFingerprint: record.recordIntegrityFingerprint,
            sourceForkBoundary: { ...boundary, mappingFingerprint },
        }
        if (outer.kind === "recorded-v6-exact-compress") {
            const old = outer.record
            const commit = remapCommitBoundary(old.commit, input, target)
            if (!commit) continue
            if (commit.kind !== "tool-call" && commit.kind !== "request-tail") fail("historical exact boundary changed grade")
            const authoredKey = remapAuthoredKey(old.authoredKey, input, target)
            const anchorMessageId = input.messageIDMap[old.anchorMessageId]
            if (!authoredKey) fail("historical record has no mapped author")
            if (!anchorMessageId) throw new CompressionMappingUnavailableError("historical record anchor message was not copied")
            const inducedOutputIds = old.inducedOutputIds.filter((callId) => copied.has(callId))
            const preserveEvidence = old.preserveEvidence.filter((item) => copied.has(item.callId)).map((item) => {
                const parentMessageId = input.messageIDMap[item.parentMessageId]
                if (!parentMessageId || targetRaw.toolsByCallId.get(item.callId)?.parentMessageId !== parentMessageId) fail("historical preserve parent cannot be mapped")
                return { ...item, parentMessageId }
            })
            const consumedBlocks = old.consumedBlocks.map((edge) => {
                const anchorMessageId = input.messageIDMap[edge.anchorMessageId]
                if (!anchorMessageId) fail("historical consumed anchor cannot be mapped")
                return { ...edge, anchorMessageId }
            })
            // No effect-domain reconstruction: the frozen record carries only its original
            // induced membership. Child shared validation requires every retained pair.
            const mapped = { ...old, commit: commit as typeof old.commit, authoredKey: authoredKey!, anchorMessageId,
                selectedSourceMessageIds: mapIds(old.selectedSourceMessageIds), removableMessageIds: mapIds(old.removableMessageIds),
                retainedMessageIds: mapIds(old.retainedMessageIds), omittedMessageIds: mapIds(old.omittedMessageIds),
                marginallyNewlyOmittedMessageIds: mapIds(old.marginallyNewlyOmittedMessageIds),
                inducedOutputIds, preserveEvidence, consumedBlocks, forkLineage: [...old.forkLineage, hop] }
            mapped.recordIntegrityFingerprint = computeHistoricalV6RecordIntegrity(mapped)
            records.push(decodeHistoricalV6ExactRecord(mapped).historical)
            continue
        }
        if (outer.kind === "exact-compress") {
            if (remapCommitBoundary(outer.commit, input, target) && !input.messageIDMap[outer.anchorMessageId]) throw new CompressionMappingUnavailableError("exact compression anchor message was not copied")
            const result = projectForkedExactCandidateRecord(outer, sourceRaw,
                sourceStreams, input, target, targetRaw,
                { hop, streams: remappedStreams, matches, targetIndices })
            if (result.status === "failed") fail(result.reason)
            if (result.status === "carried") records.push(result.validationOnlyCandidate)
            continue
        }
        if (record.kind === "exact-compress") throw new OutputAuthorityCandidateError("unhandled exact fork arm")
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
    for (const record of records) if (record.kind !== "exact-compress" && record.kind !== "recorded-v6-exact-compress") record.recordIntegrityFingerprint = candidateIntegrity(record)
    const historicalOwners = new Set(source.records.flatMap((record) => record.kind === "recorded-v6-exact-compress" && sourceSurvives(record.record.commit)
        ? record.record.inducedOutputIds.map((callId) => JSON.stringify([callId, commitIdentityKey(record.record.commit)])) : []))
    // Flat quarantine facts stay in source coordinates. Only an already-recorded exact pair
    // is remapped to its carried owner's coordinates; no row is moved into an active stream.
    const quarantine = source.outputs.unresolvedLegacyOutputBaselines.filter((entry) => copied.has(entry.callId)).map((entry) => ({
        ...entry, revisions: entry.revisions.map((row) => historicalOwners.has(JSON.stringify([entry.callId, commitIdentityKey(row.commit)]))
            ? remapRevision(row, input, target) ?? row : row),
    }))
    const graph: OutputAuthorityCandidateGraph = structuredClone({
        records,
        outputs: { outputRepresentationAuthority: "journal", revisions,
            unresolvedLegacyOutputBaselines: quarantine },
        legacyCompressedMessageIds: mapIds(source.legacyCompressedMessageIds),
        nextCompressBlockId: source.nextCompressBlockId,
        ...(source.historicalOutputPrefix ? { historicalOutputPrefix: source.historicalOutputPrefix } : {}),
    })
    const replay = validateOutputAuthorityCandidateGraph(graph, targetRaw)
    return { graph, replay, installable: false }
}
