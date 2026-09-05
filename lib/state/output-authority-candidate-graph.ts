/** CP-ctx-054 P3. Pure bind/load/fork gate; no live v6 importer or persistence capability.
 * Output effects extend, rather than replace, the incumbent compression graph algebra.
 * The compatibility projection below is solely a validation/replay input, never state.
 */
import type {
    AuthoredMutationKey, BlockRemovalRecord, CommitBoundary, CompressJournal,
    ExactCompressCommitRecordCandidate, LegacyCompressRecord, OutputRepresentationState,
    RawMessageIndex, ToolRevision,
} from "./types"
import {
    assertRenderable, commitIdentityKey, replayCompressionJournal, validateCompressionGraph,
} from "./compress-journal"
import {
    computeCandidateRecordIntegrity, computeOrderedPartIdsFingerprint, stableCanonicalJson,
} from "./fingerprints"
import { recomputeRecordIntegrity, validateJournalRecordShape } from "./migration"
import { validateOutputRepresentationCandidate } from "./output-authority-migration-candidate"
import {
    OutputAuthorityCandidateError, validateExactCompressCommitRecordCandidateTopology,
    validateNoSiblingOutputEffectCollision, validateToolRevisionStreamShape,
} from "./output-authority-candidate-validators"
import { candidateCommitSurvival } from "./output-authority-candidate-render"

export type CandidateCompressionRecord = ExactCompressCommitRecordCandidate | LegacyCompressRecord | BlockRemovalRecord

/** Transient bundle, not a saved-state version or a second live authority. */
export interface OutputAuthorityCandidateGraph {
    records: CandidateCompressionRecord[]
    outputs: OutputRepresentationState
    legacyCompressedMessageIds: string[]
    nextCompressBlockId: number
}

export function candidateCompressionProjection(records: readonly CandidateCompressionRecord[]): CompressJournal {
    return records.map((record) => {
        if (record.kind !== "exact-compress") return record
        const { outputEffects, ...messageTopology } = record
        void outputEffects
        // Candidate output topology is validated separately. No old induced-parent inference.
        return { ...messageTopology, inducedOutputIds: [] }
    })
}

export function candidateIntegrity(record: CandidateCompressionRecord): string {
    return record.kind === "exact-compress"
        ? computeCandidateRecordIntegrity(record)
        : recomputeRecordIntegrity(record)
}

function fail(message: string): never {
    throw new OutputAuthorityCandidateError(message)
}

function nonempty(value: unknown): value is string {
    return typeof value === "string" && value.length > 0
}

function validateAuthoredKey(key: AuthoredMutationKey | undefined): void {
    if (!key || !Number.isSafeInteger(key.messageOrdinal) || key.messageOrdinal < 0 ||
        !Number.isSafeInteger(key.partIndex) || key.partIndex < 0 ||
        !Number.isFinite(key.messageCreatedAt) ||
        !nonempty(key.messageId) || !nonempty(key.partId) || !nonempty(key.callId)) {
        fail("invalid candidate authored key")
    }
}

function authoredIdentity(key: AuthoredMutationKey): string {
    // Ordinal/time validate the location, not a second identity for the same authored part.
    return stableCanonicalJson([key.messageId, key.partId, key.callId])
}

function validateBoundary(commit: CommitBoundary): void {
    // One shared boundary/representation grammar, including compatibility grades.
    validateToolRevisionStreamShape({ revisions: [{ representation: { kind: "prune" }, commit }], renderFrom: 0 })
    if (commit.kind !== "legacy-unanchored" && !nonempty(commit.messageId)) fail("empty boundary message")
    if ((commit.kind === "tool-call" || commit.kind === "after-part") && !nonempty(commit.partId)) fail("empty boundary part")
    if (commit.kind === "tool-call" && !nonempty(commit.callId)) fail("empty boundary call")
    if (commit.kind === "request-tail" && (!Number.isSafeInteger(commit.tailPartIndex) || commit.tailPartIndex < 0 ||
        !Number.isFinite(commit.messageCreatedAt) || !nonempty(commit.tailPartId) || !nonempty(commit.orderedPartIdsFingerprint))) {
        fail("invalid request-tail boundary")
    }
}

/** Strict construction can corroborate every target; historical load/replay tolerates absent
 * raw identities after cleanup, but never a resolvable wrong parent or reordered survivor.
 * Transient protection policy is not reconstructed at load. Bind supplies its already-derived
 * topology and optional pre-commit omission evidence to this SAME gate.
 */
export function validateOutputAuthorityCandidateGraph(
    graph: OutputAuthorityCandidateGraph,
    raw: RawMessageIndex,
    options: {
        rawMode?: "construction" | "historical"
        bindingCommit?: CommitBoundary
        preCommitOmittedMessageIds?: ReadonlySet<string>
    } = {},
): ReturnType<typeof replayCompressionJournal> {
    if (!graph || !Array.isArray(graph.records)) fail("candidate graph records must be an array")
    if (!Number.isSafeInteger(graph.nextCompressBlockId) || graph.nextCompressBlockId < 1) fail("invalid candidate high-water")
    if (!Array.isArray(graph.legacyCompressedMessageIds) || graph.legacyCompressedMessageIds.some((id) => !nonempty(id)) ||
        new Set(graph.legacyCompressedMessageIds).size !== graph.legacyCompressedMessageIds.length) fail("invalid legacy omission floor")
    if (raw.duplicateToolCallIds.size || raw.duplicateMessageIds.size) fail("ambiguous raw identity")
    validateOutputRepresentationCandidate(graph.outputs)

    const groups = new Map<string, ExactCompressCommitRecordCandidate[]>()
    const owners = new Map<string, { record: ExactCompressCommitRecordCandidate; disposition: string; matched: number }>()
    const recordKeys = new Set<string>()
    const keyFor = (callId: string, commit: CommitBoundary): string => JSON.stringify([callId, commitIdentityKey(commit)])
    for (const [index, record] of graph.records.entries()) {
        validateJournalRecordShape(record, index)
        validateBoundary(record.commit)
        if (record.kind !== "legacy-compress") {
            validateAuthoredKey(record.authoredKey)
            const key = authoredIdentity(record.authoredKey)
            if (recordKeys.has(key)) fail("duplicate candidate record authored identity")
            recordKeys.add(key)
        } else if (record.commit.kind !== "legacy-unanchored") fail("legacy record has an exact boundary")
        let previousTarget: string | undefined
        for (const hop of record.forkLineage) {
            if (!hop || !nonempty(hop.sourceSessionId) || !nonempty(hop.targetSessionId) ||
                !nonempty(hop.sourceRecordIntegrityFingerprint) || !hop.sourceForkBoundary ||
                !nonempty(hop.sourceForkBoundary.lastCopiedMessageId) || !nonempty(hop.sourceForkBoundary.mappingFingerprint)) {
                fail("invalid candidate fork lineage")
            }
            if (previousTarget && hop.sourceSessionId !== previousTarget) fail("discontinuous candidate fork lineage")
            previousTarget = hop.targetSessionId
        }
        const edgeIds = new Set<number>()
        for (const edge of record.consumedBlocks ?? []) {
            if (!edge || !Number.isSafeInteger(edge.blockId) || edge.blockId < 1 || edgeIds.has(edge.blockId) ||
                !nonempty(edge.anchorMessageId) || !nonempty(edge.storedSummaryFingerprint) ||
                (edge.producerKind !== "exact-compress" && edge.producerKind !== "legacy-compress")) fail("invalid or duplicate consumed edge")
            edgeIds.add(edge.blockId)
        }
        if (record.recordIntegrityFingerprint !== candidateIntegrity(record)) fail(`candidate b${record.createdBlockId} fingerprint mismatch`)
        if (record.kind !== "exact-compress") continue
        if (record.commit.kind !== "tool-call" && record.commit.kind !== "request-tail") fail("exact candidate has non-exact boundary")
        validateExactCompressCommitRecordCandidateTopology(record, raw, options.rawMode ?? "historical")
        const commitKey = commitIdentityKey(record.commit)!
        const siblings = groups.get(commitKey) ?? []
        siblings.push(record)
        groups.set(commitKey, siblings)
        for (const effect of record.outputEffects) {
            const key = keyFor(effect.callId, record.commit)
            if (owners.has(key)) fail("duplicate same-commit output ownership")
            owners.set(key, { record, disposition: effect.disposition, matched: 0 })
        }
    }
    for (const siblings of groups.values()) validateNoSiblingOutputEffectCollision(siblings)

    // Structural ownership spans history; renderFrom gates rendering, not evidence validity.
    // Historical-v6 extension: strict load validation may corroborate an ALREADY recorded
    // exact owner using its conserved quarantine row. Quarantine never creates ownership,
    // a parent/address/grant, a count or rendering eligibility. This complete-new gate does
    // not yet admit historical wrappers; their codec alone is not mixed-graph admission.
    // Only an already exact compress-induced row can attest dormant ownership. Other old
    // rows keep their validated compatibility shape, without new producer-grade assertions.
    for (const [callId, stream] of Object.entries(graph.outputs.revisions)) {
        const identities = new Set<string>()
        for (let i = 0; i < stream.revisions.length; i++) {
            const row = stream.revisions[i]
            validateBoundary(row.commit)
            if (row.source === "migration-barrier") continue
            const revision = row as ToolRevision
            const exact = row.commit.kind === "tool-call" || row.commit.kind === "request-tail"
            if (i < stream.renderFrom && !(exact && revision.source === "compress-induced")) continue
            if (revision.source !== undefined && !["prune", "extract-distill", "compress-induced", "sweep"].includes(revision.source)) fail("unknown revision source")
            if (revision.authoredKey) validateAuthoredKey(revision.authoredKey)
            if (exact) {
                validateAuthoredKey(revision.authoredKey)
                if (!revision.source) fail("exact revision has no source")
                const identity = stableCanonicalJson([commitIdentityKey(row.commit), authoredIdentity(revision.authoredKey!)])
                if (identities.has(identity)) fail("duplicate output revision identity")
                identities.add(identity)
            }
            if (revision.source !== "compress-induced") continue
            if (!exact) {
                if (row.commit.kind !== "legacy-unanchored") fail("degraded compress revision has retractable boundary")
                continue
            }
            const owner = owners.get(keyFor(callId, row.commit))
            if (!owner || owner.disposition !== "surviving-revision") fail("orphan or subsumed compress-induced revision")
            if (row.representation.kind !== "prune" || stableCanonicalJson(revision.authoredKey) !== stableCanonicalJson(owner.record.authoredKey)) {
                fail("compress-induced revision has wrong representation or authored owner")
            }
            owner.matched++
        }
    }
    for (const owner of owners.values()) {
        if (owner.matched !== (owner.disposition === "surviving-revision" ? 1 : 0)) fail("effect/revision bijection mismatch")
    }

    const journal = candidateCompressionProjection(graph.records)
    const survives = candidateCommitSurvival(raw, computeOrderedPartIdsFingerprint)
    validateCompressionGraph(journal, {
        nextCompressBlockId: graph.nextCompressBlockId,
        commitSurvives: survives,
        bindingCommit: options.bindingCommit,
        preCommitOmittedMessageIds: options.preCommitOmittedMessageIds,
    })
    const replay = replayCompressionJournal({ journal, legacyCompressedMessageIds: graph.legacyCompressedMessageIds, commitSurvives: survives })
    assertRenderable(replay.activeBlocks, raw)
    return replay
}
