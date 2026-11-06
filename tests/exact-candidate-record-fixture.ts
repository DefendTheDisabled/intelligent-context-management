/**
 * Test fixture: build an exact compress record candidate from a derived topology.
 *
 * `buildValidatedExactCandidateRecord` was a test-only export of
 * `lib/state/exact-candidate-topology.ts` (Addendum 9.3 Lane 3: "a pure/differential export
 * used by tests"); no production path called it, so it left `lib` (CP-ctx-074 necessity recheck
 * N4) and lives here unchanged. It merges a derived topology with a test-supplied record shell
 * and runs the result through the real Lane-2 validator before returning it. Never installed,
 * persisted or fingerprinted.
 */
import { validateExactCompressCommitRecordCandidateTopology } from "../lib/state/output-authority-candidate-validators"
import type {
    CommitBoundary,
    CompressionRecordIntegrity,
    ConsumedBlockEvidence,
    ExactCandidateTopology,
    ExactCompressCommitRecordCandidate,
    RawMessageIndex,
} from "../lib/state/types"

/** The additional record-shell fields a real bind allocates - supplied directly by a test. */
export interface ExactCandidateRecordShell {
    authoredKey: ExactCompressCommitRecordCandidate["authoredKey"]
    createdBlockId: number
    anchorMessageId: string
    storedSummary: string
    consumedBlocks: ConsumedBlockEvidence[]
    commit: CommitBoundary
    integrity: CompressionRecordIntegrity
    marginallyNewlyOmittedMessageIds?: readonly string[]
}

export function buildValidatedExactCandidateRecord(
    topology: ExactCandidateTopology,
    shell: ExactCandidateRecordShell,
    raw?: RawMessageIndex,
): ExactCompressCommitRecordCandidate {
    const candidate: ExactCompressCommitRecordCandidate = {
        kind: "exact-compress",
        authoredKey: shell.authoredKey,
        selectedSourceMessageIds: topology.selectedSourceMessageIds,
        removableMessageIds: topology.removableMessageIds,
        omittedMessageIds: topology.omittedMessageIds,
        retainedMessageIds: topology.retainedMessageIds,
        marginallyNewlyOmittedMessageIds: [...(shell.marginallyNewlyOmittedMessageIds ?? topology.omittedMessageIds)],
        outputEffects: topology.outputEffects,
        createdBlockId: shell.createdBlockId,
        anchorMessageId: shell.anchorMessageId,
        storedSummary: shell.storedSummary,
        consumedBlocks: shell.consumedBlocks,
        preserveEvidence: topology.preserveEvidence,
        commit: shell.commit,
        ...shell.integrity,
    }
    validateExactCompressCommitRecordCandidateTopology(candidate, raw)
    return candidate
}
