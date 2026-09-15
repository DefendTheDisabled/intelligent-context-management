import { describe, it } from "node:test"
import assert from "node:assert/strict"

import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import {
    candidateTopologiesOverlap,
    deriveExactCandidateTopology,
    deriveOutputAuthorityCandidate,
} from "../lib/state/exact-candidate-topology.js"
import { createTestSessionState as createSessionState } from "./ordinary-epoch-fixture.js"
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

/**
 * CP-ctx-061 — `time.created` is a FIXTURE PREMISE, not decoration. The stale-preserve gates now
 * ask a current-view question, and `isNativelyCompacted` reads `info.time.created`; a message
 * without it makes the guard throw a TypeError that reads exactly like a product defect.
 * `MESSAGE_CREATED` sits above the default `lastCompaction` so these messages are IN view unless
 * a test deliberately raises that clock.
 */
const MESSAGE_CREATED = 1_000

function toolMessage(id: string, callIds: string[]): WithParts {
    return {
        info: { id, role: "assistant", time: { created: MESSAGE_CREATED } },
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
    /** CP-ctx-061 §3.4 — optional, exactly as production leaves it for a hand-built fixture. */
    preserveRefLabels?: Array<{ ref: string; callID: string }>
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
        ...(overrides.preserveRefLabels ? { preserveRefLabels: overrides.preserveRefLabels } : {}),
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

function expectSourceAndCandidateConflict(input: {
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

    // Lane 6 retires v6 admission. Distinct anchors ensure this tests the shared effect,
    // not the pre-existing same-anchor refusal masking an unwired topology check.
    const proposed = stageCompress(createSessionState(), { ...input.newLiveOperation, anchorMessageId: "new-anchor" }).operation
    assert.ok(proposed.tool === "compress")
    const before = structuredClone(input.state.stagedOps)
    assert.throws(() => validateNoStagedCompressOverlap(input.state, input.raw, proposed), /Overlaps a queued compress range/)
    assert.deepEqual(input.state.stagedOps, before, "the source gate refuses before staging or mutation")
}

describe("CP-ctx-054 Lane 6 — source admission enforces the complete shared-unit authority", () => {
    it("shared held parent + same sibling output: source and candidate reject by call ID", () => {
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

        expectSourceAndCandidateConflict({
            state,
            raw,
            newLiveOperation: {
                manageableToolIds: ["call-shared"],
                outputAuthorityEvidence: evidence,
            },
            newCandidate: topologyFor(raw, [], ["call-shared"], [], evidence),
        })
    })

    it("two compound preserves in one parent: source and candidate reject despite disjoint removals", () => {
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

        expectSourceAndCandidateConflict({
            state,
            raw,
            newLiveOperation: {
                manageableMessageIds: ["q2"],
                preserveCallIds: ["call-b"],
            },
            newCandidate: topologyFor(raw, ["q2"], [], ["call-b"]),
        })
    })

    it("removal versus external surviving effect after a hold: source and candidate reject", () => {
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

        expectSourceAndCandidateConflict({
            state,
            raw,
            newLiveOperation: { manageableMessageIds: ["held-parent"] },
            newCandidate: topologyFor(raw, ["held-parent"]),
        })
    })

    it("removal versus compound-retained parent: source and candidate reject", () => {
        const state = createSessionState()
        const raw = buildRawMessageIndex([
            toolMessage("q1", []),
            toolMessage("retained-parent", ["call-preserved"]),
        ])
        stageCompress(state, {
            manageableMessageIds: ["q1"],
            preserveCallIds: ["call-preserved"],
        })

        expectSourceAndCandidateConflict({
            state,
            raw,
            newLiveOperation: { manageableMessageIds: ["retained-parent"] },
            newCandidate: topologyFor(raw, ["retained-parent"]),
        })
    })

    it("retains incumbent message-only rejection and guidance for a direct overlap", () => {
        const state = createSessionState()
        stageCompress(state, { manageableMessageIds: ["m1"] })
        const raw = buildRawMessageIndex([toolMessage("m1", []), toolMessage("m2", [])])
        const proposed = (id: string) => {
            const op = stageCompress(createSessionState(), { manageableMessageIds: [id], anchorMessageId: "different-anchor" }).operation
            assert.ok(op.tool === "compress")
            return op
        }
        assert.throws(
            () => validateNoStagedCompressOverlap(state, raw, proposed("m1")),
            /Overlaps a queued compress range/,
        )
        assert.doesNotThrow(() => validateNoStagedCompressOverlap(state, raw, proposed("m2")))
    })
})

describe("CP-ctx-054 P1 — stale authored compound-preserve remains atomic fail-closed", () => {
    it("stage preparation rejects a stale queued preserve with exact guidance and no queue mutation", () => {
        const state = createSessionState()
        state.manageableIdMap.set("stale-ref", "call-stale")
        const { operation } = stageCompress(state, { preserveCallIds: ["call-stale"] })

        assert.throws(
            () =>
                assertNoStaleQueuedCompressPreserve(
                    state,
                    buildRawMessageIndex([]),
                    [],
                    new Set<string>(),
                ),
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

        assert.doesNotThrow(() =>
            assertNoStaleQueuedCompressPreserve(state, raw, rawMessages, new Set<string>()),
        )
        assert.doesNotThrow(() => prepareStagedQueue(state, rawMessages, noopLogger))
    })
})

describe("CP-ctx-061 §3.3/§3.4 — current-view staleness, both populations, and the submitted ref", () => {
    const staleGuard = (state: SessionState) =>
        assertNoStaleQueuedCompressPreserve(state, buildRawMessageIndex([]), [], new Set<string>())

    it("the SUBMITTED REF names the target, with no body-map entry anywhere", () => {
        const state = createSessionState()
        // The population this CP makes preservable has NO map entry to reverse-scan: it was kept
        // out of `manageableIdMap` by body protection. The label is the only truthful source.
        const { operation } = stageCompress(state, {
            preserveCallIds: ["call-stale"],
            preserveRefLabels: [{ ref: "msg0007-skill0", callID: "call-stale" }],
        })
        assert.equal(state.manageableIdMap.size, 0, "premise: nothing in the body map")

        assert.throws(staleGuard.bind(null, state), (error: unknown) => {
            assert.ok(error instanceof Error)
            assert.equal(
                error.message,
                `Queued compress operation #${operation.seq} has stale preserve target msg0007-skill0. ` +
                    "No new operation was staged. `icm-cmd queue-clear compress` clears every " +
                    "queued compress operation; run it, then re-stage from current refs.",
            )
            return true
        })
    })

    it("CONTROL: with no label and no map entry the raw CallID is reported, still truthfully", () => {
        const state = createSessionState()
        const { operation } = stageCompress(state, { preserveCallIds: ["call-stale"] })
        assert.throws(staleGuard.bind(null, state), (error: unknown) => {
            assert.ok(error instanceof Error)
            assert.match(
                (error as Error).message,
                new RegExp(`operation #${operation.seq} has stale preserve target call-stale\\.`),
                "the fallback names the CallID rather than inventing an address",
            )
            return true
        })
    })

    it("a parent still in RAW HISTORY but outside the model's view is stale for both populations", () => {
        // §3.3's whole point: raw membership is not current presence. `resolvePreserveParents`
        // finds this parent — only the current-view predicate rejects it.
        for (const population of ["compound", "message"] as const) {
            const state = createSessionState()
            stageCompress(
                state,
                population === "compound"
                    ? { preserveCallIds: ["call-preserved"] }
                    : {
                          outputAuthorityEvidence: {
                              messagePreserveIds: ["preserved-parent"],
                              externalBases: [],
                          },
                      },
            )
            const rawMessages = [toolMessage("preserved-parent", ["call-preserved"])]
            const raw = buildRawMessageIndex(rawMessages)

            // POSITIVE CONTROL first: in view, both populations pass. Without this the refusal
            // below could mean the fixture never resolved at all.
            assert.doesNotThrow(
                () => assertNoStaleQueuedCompressPreserve(state, raw, rawMessages, new Set()),
                `${population}: the in-view parent must pass`,
            )

            // Now the ONLY change is the omission set — the parent is untouched in raw history.
            assert.throws(
                () =>
                    assertNoStaleQueuedCompressPreserve(
                        state,
                        raw,
                        rawMessages,
                        new Set(["preserved-parent"]),
                    ),
                /has stale preserve target/,
                `${population}: an ICM-omitted parent must be stale`,
            )
        }
    })
})
