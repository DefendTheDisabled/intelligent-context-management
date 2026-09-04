import { describe, it } from "node:test"
import assert from "node:assert/strict"

import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import {
    candidateTopologiesOverlap,
    deriveExactCandidateTopology,
    deriveOutputAuthorityCandidate,
} from "../lib/state/exact-candidate-topology.js"
import { createSessionState } from "../lib/state/state.js"
import {
    PreserveApplicationError,
    prepareStagedQueue,
    stageOperation,
} from "../lib/state/staged-queue.js"
import type {
    ExactCandidateTopology,
    RawMessageIndex,
    SessionState,
    StagedCompressOperation,
    StagedCompressOutputAuthorityEvidence,
    WithParts,
} from "../lib/state/types.js"
import {
    assertNoStaleQueuedCompressPreserve,
    validateNoStagedCompressOverlap,
} from "../lib/tools/queue-result.js"

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

function toolMessage(id: string, callIds: string[]): WithParts {
    return {
        info: { id, role: "assistant" },
        parts: callIds.map((callID) => ({
            type: "tool",
            tool: "read",
            callID,
            id: `p-${callID}`,
            state: { status: "completed", input: {}, output: "x", time: { start: 0, end: 1 } },
        })),
    } as unknown as WithParts
}

interface CompressOverrides {
    manageableMessageIds?: string[]
    manageableToolIds?: string[]
    preserveCallIds?: string[]
    anchorMessageId?: string
    outputAuthorityEvidence?: StagedCompressOutputAuthorityEvidence
}

function stageCompress(state: SessionState, overrides: CompressOverrides = {}) {
    return stageOperation(state, {
        tool: "compress",
        anchorMessageId: overrides.anchorMessageId ?? "m-anchor",
        expandedSummary: "summary text",
        consumedBlockIds: [],
        manageableToolIds: overrides.manageableToolIds ?? [],
        manageableMessageIds: overrides.manageableMessageIds ?? [],
        preserveCallIds: overrides.preserveCallIds ?? [],
        outputAuthorityEvidence:
            overrides.outputAuthorityEvidence ?? { messagePreserveIds: [], externalBases: [] },
        newSummaryTokens: 10,
        liveRemoved: 100,
        plannedDelta: 90,
        guardCurrentTurn: false,
        origins: new Map(),
    })
}

function topologyFor(
    raw: RawMessageIndex,
    removableMessageIds: string[],
    removableToolIds: string[] = [],
    compoundPreserveCallIds: string[] = [],
    evidence: StagedCompressOutputAuthorityEvidence = {
        messagePreserveIds: [],
        externalBases: [],
    },
): ExactCandidateTopology {
    const result = deriveExactCandidateTopology({
        raw,
        removableMessageIds,
        removableToolIds,
        compoundPreserveCallIds,
        evidence,
    })
    assert.equal(result.valid, true, "the test fixture's candidate topology must be valid")
    if (!result.valid) throw new Error("invalid candidate fixture")
    return result.topology
}

function expectV6AdmissionButCandidateConflict(input: {
    state: SessionState
    raw: RawMessageIndex
    newLiveOperation: CompressOverrides
    newCandidate: ExactCandidateTopology
}): void {
    const queued = input.state.stagedOps[0]
    assert.ok(queued?.tool === "compress", "fixture must begin with one queued compress")
    const queuedCandidate = deriveOutputAuthorityCandidate(
        input.raw,
        queued as StagedCompressOperation,
    )
    assert.equal(queuedCandidate.valid, true, "queued candidate fixture must derive")
    if (!queuedCandidate.valid) throw new Error("invalid queued candidate fixture")

    assert.equal(
        candidateTopologiesOverlap(queuedCandidate.topology, input.newCandidate),
        true,
        "future exact candidate authority must reject the shared unit",
    )

    const liveMessages = input.newLiveOperation.manageableMessageIds ?? []
    assert.doesNotThrow(
        () => validateNoStagedCompressOverlap(input.state, liveMessages),
        "incumbent v6 message-only admission must remain unchanged before cutover",
    )
    stageCompress(input.state, input.newLiveOperation)
    assert.equal(input.state.stagedOps.length, 2, "the admitted operation reaches the v6 queue")
}

describe("CP-ctx-054 P1 — incumbent v6 live admission versus inert candidate overlap", () => {
    it("shared held parent + same sibling output: v6 admits; candidate rejects by call ID", () => {
        const state = createSessionState()
        const raw = buildRawMessageIndex([toolMessage("held-parent", ["call-shared"])])
        const evidence: StagedCompressOutputAuthorityEvidence = {
            messagePreserveIds: [],
            externalBases: [
                { parentMessageId: "held-parent", parentBases: ["file-hold"] },
            ],
        }
        stageCompress(state, {
            manageableToolIds: ["call-shared"],
            outputAuthorityEvidence: evidence,
        })

        expectV6AdmissionButCandidateConflict({
            state,
            raw,
            newLiveOperation: {
                manageableToolIds: ["call-shared"],
                outputAuthorityEvidence: evidence,
            },
            newCandidate: topologyFor(raw, [], ["call-shared"], [], evidence),
        })
    })

    it("two compound preserves in one parent: v6 admits disjoint removals; candidate rejects", () => {
        const state = createSessionState()
        const raw = buildRawMessageIndex([
            toolMessage("q1", []),
            toolMessage("preserved-parent", ["call-a", "call-b"]),
            toolMessage("q2", []),
        ])
        stageCompress(state, {
            manageableMessageIds: ["q1"],
            preserveCallIds: ["call-a"],
        })

        expectV6AdmissionButCandidateConflict({
            state,
            raw,
            newLiveOperation: {
                manageableMessageIds: ["q2"],
                preserveCallIds: ["call-b"],
            },
            newCandidate: topologyFor(raw, ["q2"], [], ["call-b"]),
        })
    })

    it("removal versus external surviving effect after a hold: v6 admits; candidate rejects", () => {
        const state = createSessionState()
        const raw = buildRawMessageIndex([toolMessage("held-parent", ["call-inside"])])
        const heldEvidence: StagedCompressOutputAuthorityEvidence = {
            messagePreserveIds: [],
            externalBases: [
                { parentMessageId: "held-parent", parentBases: ["step-hold"] },
            ],
        }
        stageCompress(state, {
            manageableToolIds: ["call-inside"],
            outputAuthorityEvidence: heldEvidence,
        })

        expectV6AdmissionButCandidateConflict({
            state,
            raw,
            newLiveOperation: { manageableMessageIds: ["held-parent"] },
            newCandidate: topologyFor(raw, ["held-parent"]),
        })
    })

    it("removal versus compound-retained parent: v6 admits; candidate rejects", () => {
        const state = createSessionState()
        const raw = buildRawMessageIndex([
            toolMessage("q1", []),
            toolMessage("retained-parent", ["call-preserved"]),
        ])
        stageCompress(state, {
            manageableMessageIds: ["q1"],
            preserveCallIds: ["call-preserved"],
        })

        expectV6AdmissionButCandidateConflict({
            state,
            raw,
            newLiveOperation: { manageableMessageIds: ["retained-parent"] },
            newCandidate: topologyFor(raw, ["retained-parent"]),
        })
    })

    it("retains incumbent message-only rejection and guidance for a direct overlap", () => {
        const state = createSessionState()
        stageCompress(state, { manageableMessageIds: ["m1"] })
        assert.throws(
            () => validateNoStagedCompressOverlap(state, ["m1"]),
            /Overlaps a queued compress range/,
        )
        assert.doesNotThrow(() => validateNoStagedCompressOverlap(state, ["m2"]))
    })
})

describe("CP-ctx-054 P1 — stale authored compound-preserve remains atomic fail-closed", () => {
    it("stage preparation rejects a stale queued preserve with exact guidance and no queue mutation", () => {
        const state = createSessionState()
        state.manageableIdMap.set("stale-ref", "call-stale")
        const { operation } = stageCompress(state, { preserveCallIds: ["call-stale"] })

        assert.throws(
            () => assertNoStaleQueuedCompressPreserve(state, buildRawMessageIndex([])),
            (error: unknown) => {
                assert.ok(error instanceof Error)
                assert.equal(
                    error.message,
                    `Queued compress operation #${operation.seq} has stale preserve target stale-ref. ` +
                        "No new operation was staged. `icm-cmd queue-clear compress` clears every " +
                        "queued compress operation; run it, then re-stage from current refs.",
                )
                return true
            },
        )
        assert.deepEqual(state.stagedOps.map((op) => op.seq), [operation.seq])
    })

    it("application preparation rejects before effects, retains the whole queue, and settles retry state", () => {
        const state = createSessionState()
        state.contextAwareness.managementPhaseActive = true
        state.manageableIdMap.set("stale-ref", "call-stale")
        const { operation } = stageCompress(state, {
            manageableMessageIds: ["m1"],
            preserveCallIds: ["call-stale"],
        })

        assert.throws(
            () => prepareStagedQueue(state, [toolMessage("m1", [])], noopLogger),
            (error: unknown) => {
                assert.ok(error instanceof PreserveApplicationError)
                assert.equal(
                    error.message,
                    "Cannot apply compress: preserve target stale-ref no longer resolves to its " +
                        "containing message. Nothing applied; the queue is retained. " +
                        "`icm-cmd queue-clear compress` clears every queued compress operation; run it, " +
                        "then re-stage the compress work from current refs.",
                )
                return true
            },
        )
        assert.deepEqual(state.stagedOps.map((op) => op.seq), [operation.seq])
        assert.equal(state.lastManagementSucceeded, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, true)
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.persistPending, true)
        assert.equal(state.persistPendingReason, "staged-queue-application-failed")
    })

    it("restoring the same preserve target makes both strict checks pass", () => {
        const state = createSessionState()
        stageCompress(state, {
            manageableMessageIds: ["m1"],
            preserveCallIds: ["call-preserved"],
        })
        const rawMessages = [
            toolMessage("preserved-parent", ["call-preserved"]),
            toolMessage("m1", []),
        ]
        const raw = buildRawMessageIndex(rawMessages)

        assert.doesNotThrow(() => assertNoStaleQueuedCompressPreserve(state, raw))
        assert.doesNotThrow(() => prepareStagedQueue(state, rawMessages, noopLogger))
    })
})
