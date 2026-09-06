/** CP-ctx-054 P3. Pure bind/load/fork gate; no live v6 importer or persistence capability.
 * Output effects extend, rather than replace, the incumbent compression graph algebra.
 * The compatibility projection below is solely a validation/replay input, never state.
 */
import type {
    AuthoredMutationKey, BlockRemovalRecord, CommitBoundary,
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
import { candidateCompressionProjection } from "./compression-projection"
export { candidateCompressionProjection } from "./compression-projection"
import {
    decodeRecordedV6ExactWrapper, computeHistoricalV6RecordIntegrity,
    validateHistoricalV6InducedRevision, type RecordedV6ExactCompress,
    type V6ExactCompressCommitRecord,
} from "./output-authority-historical-v6"

export type CandidateCompressionRecord = ExactCompressCommitRecordCandidate | LegacyCompressRecord | BlockRemovalRecord | RecordedV6ExactCompress

/** Transient bundle, not a saved-state version or a second live authority. */
export interface OutputAuthorityCandidateGraph {
    records: CandidateCompressionRecord[]
    outputs: OutputRepresentationState
    legacyCompressedMessageIds: string[]
    nextCompressBlockId: number
    /** Migration-only source-schema grade. Covers dormant prefixes/quarantine, never new rows.
     * The rows themselves remain the sole evidence; no duplicate proof/renderer structure. */
    historicalOutputPrefix?: "recorded-v6"
}

export function candidateIntegrity(record: CandidateCompressionRecord): string {
    if (record.kind === "recorded-v6-exact-compress") return computeHistoricalV6RecordIntegrity(record.record)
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
        requireRenderableBlockIds?: ReadonlySet<number>
    } = {},
): ReturnType<typeof replayCompressionJournal> {
    if (!graph || !Array.isArray(graph.records)) fail("candidate graph records must be an array")
    if (!Number.isSafeInteger(graph.nextCompressBlockId) || graph.nextCompressBlockId < 1) fail("invalid candidate high-water")
    if (!Array.isArray(graph.legacyCompressedMessageIds) || graph.legacyCompressedMessageIds.some((id) => !nonempty(id)) ||
        new Set(graph.legacyCompressedMessageIds).size !== graph.legacyCompressedMessageIds.length) fail("invalid legacy omission floor")
    if (raw.duplicateToolCallIds.size || raw.duplicateMessageIds.size) fail("ambiguous raw identity")
    try {
        validateOutputRepresentationCandidate(graph.outputs)
    } catch (error) {
        if (graph.historicalOutputPrefix === "recorded-v6") fail("historical output revisions/quarantine validation failed")
        throw error
    }

    const groups = new Map<string, ExactCompressCommitRecordCandidate[]>()
    const owners = new Map<string, { record: ExactCompressCommitRecordCandidate | V6ExactCompressCommitRecord; historical: boolean; disposition: string; matched: number }>()
    const newRecordAuthors = new Set<string>()
    const recordKeys = new Set<string>()
    const keyFor = (callId: string, commit: CommitBoundary): string => JSON.stringify([callId, commitIdentityKey(commit)])
    if (graph.historicalOutputPrefix !== undefined && (!Object.hasOwn(graph, "historicalOutputPrefix") || graph.historicalOutputPrefix !== "recorded-v6")) fail("invalid historical source-schema grade")
    for (const [index, outer] of graph.records.entries()) {
        const historical = outer.kind === "recorded-v6-exact-compress"
        const record = outer.kind === "recorded-v6-exact-compress"
            ? decodeRecordedV6ExactWrapper(outer).historical.record : outer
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
        if (record.recordIntegrityFingerprint !== candidateIntegrity(outer)) fail(`candidate b${record.createdBlockId} fingerprint mismatch`)
        if (record.kind !== "exact-compress") continue
        if (record.commit.kind !== "tool-call" && record.commit.kind !== "request-tail") fail("exact candidate has non-exact boundary")
        if (outer.kind === "recorded-v6-exact-compress") {
            for (const callId of outer.record.inducedOutputIds) {
                const parent = raw.toolsByCallId.get(callId)?.parentMessageId
                if (parent && !outer.record.retainedMessageIds.includes(parent)) fail("historical record induced parent is not retained")
                const key = keyFor(callId, record.commit)
                if (owners.has(key)) fail("duplicate same-commit output ownership")
                owners.set(key, { record: outer.record, historical: true, disposition: "surviving-revision", matched: 0 })
            }
            continue
        }
        if (outer.kind !== "exact-compress") fail("invalid exact arm")
        const complete = outer as ExactCompressCommitRecordCandidate
        validateExactCompressCommitRecordCandidateTopology(complete, raw, options.rawMode ?? "historical")
        const commitKey = commitIdentityKey(record.commit)!
        newRecordAuthors.add(authoredIdentity(complete.authoredKey))
        const siblings = groups.get(commitKey) ?? []
        siblings.push(complete)
        groups.set(commitKey, siblings)
        for (const effect of complete.outputEffects) {
            const key = keyFor(effect.callId, record.commit)
            if (owners.has(key)) fail("duplicate same-commit output ownership")
            owners.set(key, { record: complete, historical, disposition: effect.disposition, matched: 0 })
        }
    }
    for (const siblings of groups.values()) validateNoSiblingOutputEffectCollision(siblings)

    // Structural ownership spans history; renderFrom gates rendering, not evidence validity.
    // Strict historical validation may corroborate ALREADY recorded owners in quarantine;
    // it grants no parent/address/count/rendering eligibility. Missing owners below a genuine
    // migration floor may be old reduced-fork history, not new live orphan revisions.
    // Only an already exact compress-induced row can attest dormant ownership. Other old
    // rows keep their validated compatibility shape, without new producer-grade assertions.
    const evidence = [
        ...Object.entries(graph.outputs.revisions).map(([callId, stream]) => ({ callId, stream, quarantined: false })),
        ...graph.outputs.unresolvedLegacyOutputBaselines.map((entry) => ({ callId: entry.callId,
            stream: { revisions: entry.revisions, renderFrom: entry.revisions.length }, quarantined: true })),
    ]
    for (const { callId, stream, quarantined } of evidence) {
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
            if (!owner) {
                // Only the closed old row grammar in an inactive legacy location is admitted.
                // A complete-new record's authored operation cannot use this compatibility arm.
                // Sharing only a commit with another operation does not make it that owner.
                if (graph.historicalOutputPrefix !== "recorded-v6" || i >= stream.renderFrom ||
                    newRecordAuthors.has(authoredIdentity(revision.authoredKey!))) fail("orphan or subsumed compress-induced revision")
                validateHistoricalV6InducedRevision(row)
                continue
            }
            if (owner.disposition !== "surviving-revision" || (quarantined && !owner.historical)) fail("orphan or subsumed compress-induced revision")
            if (owner.historical) {
                if (graph.historicalOutputPrefix !== "recorded-v6" || i >= stream.renderFrom) fail("historical owned revision is not in a conserved inactive prefix")
                validateHistoricalV6InducedRevision(row)
            }
            if (row.representation.kind !== "prune" || stableCanonicalJson(revision.authoredKey) !== stableCanonicalJson(owner.record.authoredKey) ||
                stableCanonicalJson(row.commit) !== stableCanonicalJson(owner.record.commit)) {
                fail("compress-induced revision has wrong representation or authored owner")
            }
            owner.matched++
        }
    }
    for (const owner of owners.values()) {
        if (owner.matched !== (owner.disposition === "surviving-revision" ? 1 : 0)) fail("effect/revision bijection mismatch")
    }

    const journal = candidateCompressionProjection(graph.records)
    // Mixed groups use only recorded knowledge: historical retained parents and complete-new
    // surviving effect parents. Unknown old output domains stay unknown, never inferred.
    const parentGroups = new Map<string, { removed: Set<string>; held: Set<string> }>()
    for (const [index, record] of journal.entries()) {
        if (record.kind !== "exact-compress") continue
        const key = commitIdentityKey(record.commit)!
        const parents = parentGroups.get(key) ?? { removed: new Set<string>(), held: new Set<string>() }
        for (const id of record.removableMessageIds) parents.removed.add(id)
        for (const id of record.retainedMessageIds) parents.held.add(id)
        const outer = graph.records[index]
        if (outer.kind === "exact-compress") for (const effect of outer.outputEffects) {
            if (effect.disposition === "surviving-revision") parents.held.add(effect.parentMessageId)
        }
        parentGroups.set(key, parents)
    }
    for (const parents of parentGroups.values()) for (const id of parents.removed) {
        if (parents.held.has(id)) fail("same-commit removal contradicts known surviving parent")
    }
    const survives = candidateCommitSurvival(raw, computeOrderedPartIdsFingerprint)
    validateCompressionGraph(journal, {
        raw,
        nextCompressBlockId: graph.nextCompressBlockId,
        commitSurvives: survives,
        bindingCommit: options.bindingCommit,
        preCommitOmittedMessageIds: options.preCommitOmittedMessageIds,
    })
    const replay = replayCompressionJournal({ journal, legacyCompressedMessageIds: graph.legacyCompressedMessageIds, commitSurvives: survives })
    // Durable validity is independent of present anchor availability (CP-051/F-17).
    // The renderer suppresses unavailable historic blocks without rewriting their records.
    // Publication still certifies the newly authored effect, not unrelated retained history.
    const published = options.requireRenderableBlockIds ?? (options.bindingCommit
        ? new Set(journal.filter((record) => commitIdentityKey(record.commit) === commitIdentityKey(options.bindingCommit!)).map((record) => record.createdBlockId))
        : undefined)
    if (options.rawMode === "construction") assertRenderable(replay.activeBlocks, raw)
    else if (published) assertRenderable(new Map([...replay.activeBlocks].filter(([id]) => published.has(id))), raw)
    return replay
}
