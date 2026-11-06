import { describe, it, after } from "node:test"
import assert from "node:assert/strict"
import { rm } from "node:fs/promises"
import { tmpdir } from "os"
import { join } from "node:path"
import { resetSessionState } from "../lib/state/state.js"
import { createTestSessionState as createSessionState } from "./ordinary-epoch-fixture.js"
import { resetOnCompaction } from "../lib/state/utils.js"
import { replayCompressionJournal, composeCompressionJournal } from "../lib/state/compress-journal.js"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"
import { getCanonicalBody } from "../lib/messages/active-representation.js"
import {
    applyStagedQueue,
    clearStagedOps,
    compareStagedOps,
    stageOperation,
    stagedTotals,
} from "../lib/state/staged-queue.js"
import type { ManageOrigin, StagedOperationDraft } from "../lib/state/types.js"
import { seedCurrentOutputRepresentation, seedCurrentLegacyBlocks } from "./output-authority-fixtures.js"
import {
    applyManagement,
    deriveCurrentCompressionSnapshot,
} from "../lib/messages/apply-management.js"
import {
    addCompressedBlockHeader,
    allocateBlockId,
    upsertCompressedSummary,
} from "../lib/tools/compress-utils.js"
import {
    __setPhysicalWriteForTests,
    saveSessionState,
} from "../lib/state/persistence.js"
import { evaluateExitCondition } from "../lib/state/phase-transitions.js"

// STORAGE ISOLATION — this suite imports `persistence.js` and drives queue application, so a
// write must never reach the operator's live deployed corpus. Rationale and the per-call
// resolution that makes a top-level assignment sufficient: `persistence.ts`, `storageBase()`.
const TEST_XDG = join(tmpdir(), `icm-stagedq-${process.pid}-${Date.now()}`)
// DELIBERATELY NOT RESTORED in the hook — see `storageBase()`. A restore hands the live path
// back during `saveSessionState`'s await, and the fire-and-forget write lands in the real corpus
// anyway.
process.env.XDG_DATA_HOME = TEST_XDG
after(async () => {
    await rm(TEST_XDG, { recursive: true, force: true })
})

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }
const noConfig = {} as any

function origins(ids: string[], source: ManageOrigin["source"] = "prune"): Map<string, ManageOrigin> {
    return new Map(ids.map((id) => [id, { source, originMessageId: "u-origin" }]))
}

function pruneDraft(
    callIDs: string[],
    plannedDelta = 100,
): Extract<StagedOperationDraft, { tool: "prune" }> {
    return {
        tool: "prune",
        callIDs,
        plannedDelta,
        origins: origins(callIDs, "prune"),
    }
}

function distillDraft(
    callID: string,
    plannedDelta = 50,
): Extract<StagedOperationDraft, { tool: "extract-distill" }> {
    return {
        tool: "extract-distill",
        callID,
        replacementText: `DISTILLED ${callID}`,
        originalTokens: 100,
        replacementTokens: 50,
        plannedDelta,
        origins: origins([callID], "extract-distill"),
    }
}

function compressDraft(
    overrides: Partial<Extract<StagedOperationDraft, { tool: "compress" }>> = {},
): Extract<StagedOperationDraft, { tool: "compress" }> {
    return {
        tool: "compress",
        anchorMessageId: "m-compress",
        expandedSummary: "compressed summary body",
        consumedBlockIds: [],
        manageableToolIds: ["tool-compress"],
        manageableMessageIds: ["m-compress"],
        preserveCallIds: [],
        outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] },
        guardCurrentTurn: true,
        newSummaryTokens: 12,
        liveRemoved: 80,
        plannedDelta: 68,
        origins: new Map(),
        ...overrides,
    }
}

function text(value: string): any {
    return { type: "text", text: value }
}

function toolPart(callID: string, output: string): any {
    return {
        type: "tool",
        callID,
        tool: "read",
        state: { status: "completed", input: { filePath: `${callID}.txt` }, output },
    }
}

function userMsg(id: string, created: number): any {
    return {
        info: {
            id,
            sessionID: "ses_test",
            role: "user",
            agent: "test-agent",
            model: { providerID: "test", modelID: "test-model" },
            time: { created },
            variant: "test",
        },
        parts: [text(`user ${id}`)],
    }
}

function assistantMsg(id: string, created: number, parts: any[], totalTokens?: number): any {
    return {
        info: {
            id,
            role: "assistant",
            time: { created },
            ...(totalTokens === undefined
                ? {}
                : {
                      tokens: {
                          input: Math.max(0, totalTokens - 10),
                          output: 10,
                          reasoning: 0,
                          cache: { read: 0, write: 0 },
                      },
                  }),
        },
        parts,
    }
}

function fixtureMessages(): any[] {
    return [
        userMsg("u-origin", 50),
        assistantMsg("m-old", 60, [text("prior block anchor")]),
        userMsg("u1", 100),
        assistantMsg("m-pre", 200, [toolPart("tool-pre", "pre output body")], 1000),
        assistantMsg("m-distill", 300, [toolPart("tool-distill", "original distill output body")]),
        assistantMsg("m-compress", 400, [text("compress me"), toolPart("tool-compress", "compress tool output")]),
        assistantMsg("m-end", 500, [text("also compressed")]),
    ]
}

function cloneMessages(messages: any[]): any[] {
    return structuredClone(messages)
}

function normalizedRendered(messages: any[]): string {
    const cloned = cloneMessages(messages)
    for (const msg of cloned) {
        if (msg.info?.time) {
            msg.info.time.created = 0
        }
    }
    return JSON.stringify(cloned)
}

describe("stageOperation", () => {
    it("appends operations, assigns monotonic seq values, and tracks primary targets", () => {
        const state = createSessionState()
        state.executeCompletedPendingExit = true
        const first = stageOperation(state, pruneDraft(["tool-a"], 10))
        const second = stageOperation(state, distillDraft("tool-b", 20))

        assert.equal(first.operation.seq, 1)
        assert.equal(second.operation.seq, 2)
        assert.deepEqual(state.stagedOps.map((op) => op.seq), [1, 2])
        assert.deepEqual([...state.stagedPrimaryTargets].sort(), ["tool-a", "tool-b"])
        // CP-ctx-058 L6b — 30 → 60, and the change is in PRODUCTION arithmetic, not in this
        // fixture's bookkeeping. Recorded in full here; the other two sites in this file refer
        // back to it.
        //
        // `stageOperation` has ALWAYS restated `plannedDelta` from `stagedDeltasOf` — it read
        // `plannedDelta: valued.ordinary` before the twin left and reads `plannedDelta: valued`
        // now — so the override itself is not new. What changed is the GATE. Each branch of
        // `stagedDeltasOf` was conditioned on the LEGACY term's presence (`op.legacyTokens`,
        // `target.legacyTokens`), even though the ordinary terms beside them are REQUIRED
        // fields. A draft omitting `legacyTokens` fell past every branch to
        // `hasLegacyOrdinaryArithmetic(epoch) ? op.plannedDelta : throw`, and these fixtures
        // stage under a legacy-arithmetic epoch, so the DECLARED number was honoured verbatim.
        // On a modern epoch the identical draft THREW ("Modern ordinary operation lacks paired
        // per-target legacy valuation"), so production never reached that fallback at all.
        //
        // With the twin gone the extract-distill and compress branches are unconditional and
        // derive from their own required fields. Here: 10 from the prune (still conditional, on
        // the OPTIONAL `targetDeltas`, so still the declared value) + 50 from the distill
        // (`originalTokens 100 − replacementTokens 50`) = 60. The declared 20 was never the
        // distill's real delta; it survived only because the legacy gate short-circuited the
        // derivation. This assertion is therefore STRONGER than before: it now observes the
        // production derivation instead of echoing a fixture constant back.
        assert.deepEqual(stagedTotals(state), { opCount: 2, plannedTotal: 60 })
        assert.equal(state.executeCompletedPendingExit, false, "new staged intent clears pending execute close")
        assert.equal(state.managementActivityGeneration, 2)
    })

    it("single-target supersession replaces the earlier operation for that target", () => {
        const state = createSessionState()
        stageOperation(state, distillDraft("tool-a", 10))
        const result = stageOperation(state, pruneDraft(["tool-a"], 20))

        assert.equal(result.superseded.length, 1)
        assert.deepEqual(result.superseded[0], {
            callID: "tool-a",
            tool: "extract-distill",
            seq: 1,
            removedOperation: true,
        })
        assert.equal(state.stagedOps.length, 1)
        assert.equal(state.stagedOps[0].tool, "prune")
        assert.equal(state.stagedOps[0].seq, 2, "replacement keeps monotonic queue order")
    })

    it("multi-id prune supersession edits only the superseded target", () => {
        const state = createSessionState()
        stageOperation(state, pruneDraft(["tool-a", "tool-b"], 30))
        const result = stageOperation(state, distillDraft("tool-a", 10))

        assert.deepEqual(result.superseded, [
            { callID: "tool-a", tool: "prune", seq: 1, removedOperation: false },
        ])
        assert.equal(state.stagedOps.length, 2)
        assert.equal(state.stagedOps[0].tool, "prune")
        assert.deepEqual((state.stagedOps[0] as any).callIDs, ["tool-b"])
        assert.deepEqual([...state.stagedPrimaryTargets].sort(), ["tool-a", "tool-b"])
    })

    it("multi-id prune supersession drops the operation only when emptied", () => {
        const state = createSessionState()
        stageOperation(state, pruneDraft(["tool-a"], 30))
        const result = stageOperation(state, distillDraft("tool-a", 10))

        assert.deepEqual(result.superseded, [
            { callID: "tool-a", tool: "prune", seq: 1, removedOperation: true },
        ])
        assert.equal(state.stagedOps.length, 1)
        assert.equal(state.stagedOps[0].tool, "extract-distill")
    })

    it("compress never supersedes and its range members are not primary targets", () => {
        const state = createSessionState()
        stageOperation(state, compressDraft({ manageableToolIds: ["tool-a"], manageableMessageIds: ["m-a"] }))
        const result = stageOperation(state, pruneDraft(["tool-a"], 10))

        assert.equal(result.superseded.length, 0)
        assert.equal(state.stagedOps.length, 2)
        assert.deepEqual([...state.stagedPrimaryTargets], ["tool-a"])
    })

    it("failed normalization does not advance management generation", () => {
        const state = createSessionState()
        assert.throws(() => stageOperation(state, pruneDraft([])))
        assert.equal(state.managementActivityGeneration, 0)
        assert.equal(state.stagedOps.length, 0)
    })
})

describe("staged queue state reset paths", () => {
    it("createSessionState initializes the process-local queue fields empty", () => {
        const state = createSessionState()

        assert.equal(state.stagedOps.length, 0)
        assert.equal(state.stagedPrimaryTargets.size, 0)
        assert.equal(state.executeCompletedPendingExit, false)
        assert.equal(state.managementActivityGeneration, 0)
        assert.equal(state.turnBoundaryGeneration, null)
        assert.equal(state.turnBoundaryVoluntary, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
        assert.equal(state.lastObservedTerminalAssistantId, null)
    })

    it("resetSessionState clears staged fields", () => {
        const state = createSessionState()
        stageOperation(state, pruneDraft(["tool-a"]))
        state.executeCompletedPendingExit = true
        state.turnBoundaryExit = true
        state.turnBoundaryGeneration = state.managementActivityGeneration
        state.turnBoundaryVoluntary = true
        state.turnHasUnresolvedManagementRetry = true
        state.lastObservedTerminalAssistantId = "a-observed"

        resetSessionState(state)

        assert.equal(state.stagedOps.length, 0)
        assert.equal(state.stagedPrimaryTargets.size, 0)
        assert.equal(state.executeCompletedPendingExit, false)
        assert.equal(state.managementActivityGeneration, 0)
        assert.equal(state.turnBoundaryExit, false)
        assert.equal(state.turnBoundaryGeneration, null)
        assert.equal(state.turnBoundaryVoluntary, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
        assert.equal(state.lastObservedTerminalAssistantId, null)
    })

    it("resetOnCompaction clears staged fields", () => {
        const state = createSessionState()
        stageOperation(state, pruneDraft(["tool-a"]))
        state.executeCompletedPendingExit = true
        state.turnBoundaryExit = true
        state.turnBoundaryGeneration = state.managementActivityGeneration
        state.turnBoundaryVoluntary = true
        state.turnHasUnresolvedManagementRetry = true
        state.lastObservedTerminalAssistantId = "a-observed"

        resetOnCompaction(state, noopLogger)

        assert.equal(state.stagedOps.length, 0)
        assert.equal(state.stagedPrimaryTargets.size, 0)
        assert.equal(state.executeCompletedPendingExit, false)
        assert.equal(state.managementActivityGeneration, 0)
        assert.equal(state.turnBoundaryExit, false)
        assert.equal(state.turnBoundaryGeneration, null)
        assert.equal(state.turnBoundaryVoluntary, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
        assert.equal(state.lastObservedTerminalAssistantId, null)
    })

    /**
     * F-19 — §4.13/CJ-10: compaction retires the JOURNALS, not only the flat caches.
     *
     * The flat caches were already cleared here; the journals were the half that outlived the
     * history they describe. A surviving exact record whose commit still survives is replayed
     * against the REBUILT conversation and re-introduces its block and its omissions into a
     * history that no longer contains their source.
     *
     * The assertion is on REPLAY rather than on the field, because the field being empty is
     * only interesting for what it stops replay doing.
     */
    it("compaction retires the journals, so replay re-introduces nothing", () => {
        const state = createSessionState()
        state.outputAuthority.records = [
            {
                kind: "exact-compress",
                authoredKey: {
                    messageOrdinal: 1,
                    messageCreatedAt: 100,
                    messageId: "m1",
                    partIndex: 0,
                    partId: "p1",
                    callId: "c1",
                },
                selectedSourceMessageIds: ["m2"],
                removableMessageIds: ["m2"],
                omittedMessageIds: ["m2"],
                retainedMessageIds: [],
                marginallyNewlyOmittedMessageIds: ["m2"],
                outputEffects: [],
                createdBlockId: 1,
                anchorMessageId: "m1",
                storedSummary: "[Compressed conversation b1]",
                consumedBlocks: [],
                preserveEvidence: [],
                commit: { kind: "legacy-unanchored" },
                originProof: { kind: "bound-candidate", originBoundFingerprint: "f" },
                forkLineage: [],
                recordIntegrityFingerprint: "r",
            },
        ] as any
        seedCurrentOutputRepresentation(state, { callId: "c9" })
        state.outputAuthority.legacyCompressedMessageIds = ["m5"]
        state.outputAuthority.nextCompressBlockId = 7

        // PRECONDITION: before compaction this journal really does produce a live block and a
        // live omission — otherwise the post-compaction assertions below prove nothing.
        const before = replayCompressionJournal({
            journal: composeCompressionJournal(state),
            legacyCompressedMessageIds: state.outputAuthority.legacyCompressedMessageIds,
            commitSurvives: () => true,
        })
        assert.equal(before.activeBlocks.size, 1, "precondition: the record was live")
        assert.equal(before.omittedMessageIds.has("m2"), true, "precondition: it omitted m2")

        resetOnCompaction(state, noopLogger)

        assert.deepEqual(state.outputAuthority.records, [], "the compression journal is retired")
        assert.deepEqual(state.outputAuthority.outputs.revisions, {}, "the output-revision journal is retired")
        assert.deepEqual(state.outputAuthority.legacyCompressedMessageIds, [], "the legacy floor is retired")

        const after = replayCompressionJournal({
            journal: composeCompressionJournal(state),
            legacyCompressedMessageIds: state.outputAuthority.legacyCompressedMessageIds,
            commitSurvives: () => true,
        })
        assert.equal(after.activeBlocks.size, 0, "no block survives into the rebuilt history")
        assert.equal(after.omittedMessageIds.size, 0, "and no message is still suppressed")

        // CJ-2's counter is an ALLOCATION guarantee, not history: §4.13 preserves it across
        // the same compaction that retires the records above. Resetting it would hand a
        // retired block's ID back for reuse.
        assert.equal(state.outputAuthority.nextCompressBlockId, 7, "the high-water is preserved")
    })
})

/**
 * F-11 — `compareStagedOps` must TOTAL-ORDER the mixed keyed/keyless case.
 *
 * Its own doc-comment claims exactly that, and the fallback is real rather than defensive:
 * `authoredKey` is OPTIONAL at the intent (Strain-1), so a keyless op can sit in a queue
 * being prepared. It compared by authored key only when BOTH operands carried one, and
 * otherwise fell through to `seq` — across the classes — which is intransitive.
 *
 * `Array.prototype.sort` with an inconsistent comparator is implementation-defined and may
 * return an arbitrary permutation. A keyless counted/record-producing op makes `compileQueue`
 * invalid, while a keyless subsumed op is valid because it emits no record. The comparator
 * must total-order both: a degraded batch still performs flat-store application and BLOCK-ID
 * ALLOCATION, and allocation is persistent and required by CJ-2 to follow authored order.
 */
describe("compareStagedOps is a total order", () => {
    const keyed = (seq: number, partIndex: number): any => ({
        seq,
        tool: "prune",
        authoredKey: {
            messageOrdinal: 1,
            messageCreatedAt: 100,
            messageId: "m1",
            partIndex,
            partId: `p${partIndex}`,
            callId: `c${partIndex}`,
        },
    })
    const keyless = (seq: number): any => ({ seq, tool: "prune" })

    // The audit's constructed cycle, verbatim: A(key K1, seq 5), C(key K2, seq 1) with
    // K1 < K2, and B(keyless, seq 3). Under the old comparator A < C by key, B < A by seq
    // (3-5), and C < B by seq (1-3) — a three-cycle.
    const A = keyed(5, 0)
    const C = keyed(1, 1)
    const B = keyless(3)

    it("has no cycle in the case that used to have one", () => {
        assert.ok(compareStagedOps(A, C) < 0, "A < C by authored key")
        assert.ok(compareStagedOps(A, B) < 0, "A < B — keyed sorts ahead of keyless")
        assert.ok(compareStagedOps(C, B) < 0, "C < B — and so does C, which closed the cycle")
    })

    it("is antisymmetric and transitive across every ordering of the mixed set", () => {
        const ops = [A, B, C, keyed(9, 2), keyless(2), keyless(7)]
        for (const x of ops) {
            for (const y of ops) {
                // Stated as a sum rather than an equality: for the reflexive pair both signs
                // are 0, and `-Math.sign(0)` is `-0`, which strict equality distinguishes
                // from `0`. The sum form says the same thing without the signed-zero trap.
                assert.equal(
                    Math.sign(compareStagedOps(x, y)) + Math.sign(compareStagedOps(y, x)),
                    0,
                    "antisymmetry",
                )
                for (const z of ops) {
                    if (compareStagedOps(x, y) < 0 && compareStagedOps(y, z) < 0) {
                        assert.ok(compareStagedOps(x, z) < 0, "transitivity")
                    }
                }
            }
        }
    })

    it("sorts every input permutation to the SAME order", () => {
        // The property that actually matters: allocation order must not depend on the order
        // the ops happened to arrive in.
        const ops = [A, B, C]
        const orderOf = (input: any[]): number[] =>
            [...input].sort(compareStagedOps).map((op) => op.seq)
        const expected = orderOf(ops)
        for (const permutation of [
            [A, B, C],
            [A, C, B],
            [B, A, C],
            [B, C, A],
            [C, A, B],
            [C, B, A],
        ]) {
            assert.deepEqual(orderOf(permutation), expected)
        }
        // Keyed by authored order first (C's partIndex 1 follows A's 0), keyless last.
        assert.deepEqual(expected, [5, 1, 3])
    })
})

describe("clearStagedOps", () => {
    it("clears all operations and primary targets", () => {
        const state = createSessionState()
        stageOperation(state, pruneDraft(["tool-a"]))
        stageOperation(state, distillDraft("tool-b"))

        clearStagedOps(state)

        assert.equal(state.stagedOps.length, 0)
        assert.equal(state.stagedPrimaryTargets.size, 0)
    })

    it("clears by tool and rebuilds primary targets from remaining operations", () => {
        const state = createSessionState()
        stageOperation(state, pruneDraft(["tool-a"]))
        stageOperation(state, distillDraft("tool-b"))
        stageOperation(state, compressDraft({ manageableToolIds: ["tool-c"], manageableMessageIds: ["m-c"] }))

        clearStagedOps(state, "prune")

        assert.deepEqual(state.stagedOps.map((op) => op.tool), ["extract-distill", "compress"])
        assert.deepEqual([...state.stagedPrimaryTargets], ["tool-b"])
    })
})

describe("applyStagedQueue", () => {
    it("replays staged records in seq order, allocates block IDs at execution, folds stats, and clears the queue", () => {
        const state = createSessionState()
        state.contextAwareness.lastTokenCount = 2000
        state.stats.manageTokenCounter = 7
        state.stats.totalManageTokens = 5
        seedCurrentLegacyBlocks(state, [
            { blockId: 1, anchorMessageId: "m-old", summary: addCompressedBlockHeader(1, "old") },
        ])
        const messages = fixtureMessages()

        stageOperation(state, pruneDraft(["tool-pre"], 100))
        stageOperation(state, distillDraft("tool-distill", 50))
        stageOperation(
            state,
            compressDraft({
                anchorMessageId: "m-compress",
                expandedSummary: "new compressed summary",
                consumedBlockIds: [1],
                manageableToolIds: ["tool-compress"],
                manageableMessageIds: ["m-compress", "m-end"],
                newSummaryTokens: 20,
                liveRemoved: 50,
                plannedDelta: 30,
            }),
        )

        const result = applyStagedQueue(state, messages as any, noopLogger)

        assert.equal(result.opCount, 3)
        assert.equal(result.totalDelta, 180)
        assert.equal(result.preAnchorDelta, 100, "tool-pre is on the tokenized assistant anchor")
        assert.equal(result.postAnchorDelta, 80, "later distill + compress are post-anchor")
        assert.equal(result.perOpSummaries[2].blockId, 2, "block ID allocated against execution-time summaries")
        assert.equal(state.compressSummaries.length, 1, "consumed b1 removed by upsert")
        assert.equal(state.compressSummaries[0].blockId, 2)
        assert.match(state.compressSummaries[0].summary, /<icm-id>b2<\/icm-id>/)
        const active = buildManagementActiveView(state, messages, ["tool-pre", "tool-distill", "tool-compress"])
        assert.equal(active.get("tool-pre")?.kind, "journal-prune")
        assert.equal(active.get("tool-distill")?.kind, "journal-body")
        assert.equal(active.get("tool-compress")?.kind, "external-bodyless")
        assert.equal(Object.hasOwn(state.manage, "messageIds"), false, "A2 removes the flat field")
        assert.equal(
            deriveCurrentCompressionSnapshot(state, messages as any).view.omittedMessageIds.has(
                "m-compress",
            ),
            true,
            "the committed journal/floor view still omits the message",
        )
        assert.equal(getCanonicalBody(active.get("tool-distill")!), "DISTILLED tool-distill")
        assert.equal(state.stats.manageTokenCounter, 0)
        assert.equal(state.stats.totalManageTokens, 192, "initial 5 + folded (7 + 180)")
        assert.equal(state.phaseHadManagementTool, true)
        assert.equal(
            state.lastManagementSucceeded,
            false,
            "common application does not widen explicit tool-success evidence",
        )
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
        assert.equal(state.managementActivityGeneration, 4, "three stages plus one application attempt")
        assert.equal(state.contextAwareness.postManagementBaseline, null, "pure commit routine does not arm baseline")
        assert.equal(state.contextAwareness.lastTokenCount, 2000, "baseline count is untouched")
        assert.equal(state.stagedOps.length, 0)
        assert.equal(state.stagedPrimaryTargets.size, 0)
    })

    // SUPERSEDED 2026-08-24 (CP-038 §4.7 obligation 3, 1d). This test previously pinned
    // CP-042's per-operation failure model: completed prefix stays applied, ambiguous
    // current op dropped, untouched suffix retained, statistics folded, and a synchronous
    // throw-time snapshot persisted. `applyStagedQueue` is now transactional — the whole
    // application is computed before any live mutation — so none of those states can
    // arise: there is no prefix, no ambiguous operation, and no suffix. CP-042's own P-5
    // names CP-038 as its successor; this is that supersession made visible. What the CP
    // requires to SURVIVE is asserted below and is the substance of this test now: retry
    // marked, prior `phaseHadManagementTool` preserved, the shared stay-open transition
    // taken rather than a hand-coded subset, and the original error rethrown unchanged.
    it("applies nothing on failure, retains the queue whole, and rethrows the exact error", () => {
        const state = createSessionState()
        state.sessionId = `ses_cp042_partial_${Date.now()}`
        state.contextAwareness.managementPhaseActive = true
        state.phaseHadManagementTool = true
        state.cooldownPending = true
        state.lastExitTier = 2
        state.stepsSinceManagement = 4
        state.turnBoundaryExit = true
        state.turnBoundaryGeneration = 3
        state.turnBoundaryVoluntary = true
        state.stats.manageTokenCounter = 7
        state.stats.totalManageTokens = 5

        stageOperation(state, pruneDraft(["tool-prefix"], 10))
        stageOperation(state, compressDraft({ anchorMessageId: "m-compress" }))
        stageOperation(state, distillDraft("tool-suffix", 20))

        const sentinel = new Error("operation-local sentinel")
        let firstIterator = true
        seedCurrentLegacyBlocks(state, [{ blockId: 1, anchorMessageId: "m-old", summary: "old" }])
        state.outputAuthority.records = new Proxy(
            state.outputAuthority.records,
            {
                get(target, property, receiver) {
                    if (property === "map" && firstIterator) {
                        firstIterator = false
                        throw sentinel
                    }
                    return Reflect.get(target, property, receiver)
                },
            },
        )

        {
            let caught: unknown
            try {
                applyStagedQueue(state, fixtureMessages() as any, noopLogger)
            } catch (error) {
                caught = error
            }

            assert.equal(caught, sentinel, "original Error identity is preserved")

            // Transactional: NOTHING applied. The candidate is computed off live state, so
            // the throw (raised on the first `compressSummaries` iteration) leaves every
            // live store untouched — including the prune that CP-042 would have committed.
            assert.equal(
                Object.hasOwn(state.outputAuthority.outputs.revisions, "tool-prefix"),
                false,
                "no completed prefix exists — computation aborted before any live mutation",
            )
            assert.deepEqual(
                state.stagedOps.map((op) => op.seq),
                [1, 2, 3],
                "the queue is unchanged and retryable whole; nothing was dropped as ambiguous",
            )
            assert.deepEqual([...state.stagedPrimaryTargets].sort(), ["tool-prefix", "tool-suffix"])
            assert.equal(state.stats.totalManageTokens, 5, "no settlement event, so nothing folded")
            assert.equal(state.stats.manageTokenCounter, 7, "pre-existing counter left intact")

            // Obligation 3 — what CP-042 required that MUST survive the replacement.
            assert.equal(state.lastManagementSucceeded, false)
            assert.equal(state.turnHasUnresolvedManagementRetry, true, "retry still marked")
            assert.equal(state.phaseHadManagementTool, true, "prior evidence preserved")
            assert.equal(state.managementActivityGeneration, 4, "three stages plus one application attempt")
            // Routed through the shared stay-open transition, not a hand-coded subset.
            assert.equal(state.cooldownPending, false)
            assert.equal(state.lastExitTier, null)
            assert.equal(state.stepsSinceManagement, 0)
            assert.equal(state.turnBoundaryExit, false)
            assert.equal(state.turnBoundaryGeneration, null)
            assert.equal(state.turnBoundaryVoluntary, false)
            assert.equal(state.contextAwareness.managementCycleCount, 0)
            assert.equal(state.capacityManagementOccurred, false)
            assert.equal(state.executeCompletedPendingExit, false)

            for (const expectedStep of [1, 2]) {
                const later = evaluateExitCondition({
                    thresholdPct: 70,
                    managementPhaseThreshold: 90,
                    turnBoundaryExit: state.turnBoundaryExit,
                    turnBoundaryGeneration: state.turnBoundaryGeneration,
                    turnBoundaryVoluntary: state.turnBoundaryVoluntary,
                    managementActivityGeneration: state.managementActivityGeneration,
                    lastStepHadManagementTool: false,
                    lastManagementSucceeded: state.lastManagementSucceeded,
                    stepsSinceManagement: state.stepsSinceManagement,
                    sunsetTurns: 6,
                    cliManagementOccurred: false,
                    executeCompleted: state.executeCompletedPendingExit,
                    stagedOpsEmpty: state.stagedOps.length === 0,
                })
                assert.equal(later.shouldExit, false)
                state.stepsSinceManagement = later.newStepsSinceManagement
                assert.equal(state.stepsSinceManagement, expectedStep)
            }

            // The failure path no longer writes the sidecar at all. CP-042 needed a
            // synchronous throw-time snapshot because live state HAD diverged from disk;
            // with nothing applied there is no divergence to capture. What remains is the
            // stay-open transition, which touches persisted fields, so the flush is armed
            // and the coalesced end-of-step flush carries it.
            assert.equal(state.persistPending, true)
            assert.equal(state.persistPendingReason, "staged-queue-application-failed")
        }
    })

    // SUPERSEDED 2026-08-24 (CP-038 §4.7 obligation 3, 1d). Previously this pinned recovery
    // of a *partial-failure snapshot* whose own write had been rejected. Under the
    // transactional model there is no partial state to snapshot, and the failure path
    // performs no sidecar write to reject. The durable obligation that remains — and is
    // what this test now pins — is that the stay-open transition mutates persisted fields,
    // so the failure arms pending persistence and the saved state carries it. (v1's coalesced
    // flush, `flushPendingPersistence`, was removed from the 3.x line; the state is saved here
    // through the writer it wrapped, `saveSessionState`.)
    it("arms pending persistence on failure so the stay-open transition reaches the saved state", async () => {
        const state = createSessionState()
        state.sessionId = `ses_cp042_partial_retry_${Date.now()}`
        state.contextAwareness.managementPhaseActive = true
        stageOperation(state, pruneDraft(["tool-prefix"], 10))
        stageOperation(state, compressDraft({ anchorMessageId: "m-compress" }))
        stageOperation(state, distillDraft("tool-suffix", 20))

        const sentinel = new Error("operation-local sentinel")
        let firstIterator = true
        seedCurrentLegacyBlocks(state, [{ blockId: 1, anchorMessageId: "m-old", summary: "old" }])
        state.outputAuthority.records = new Proxy(
            state.outputAuthority.records,
            {
                get(target, property, receiver) {
                    if (property === "map" && firstIterator) {
                        firstIterator = false
                        throw sentinel
                    }
                    return Reflect.get(target, property, receiver)
                },
            },
        )

        try {
            assert.throws(
                () => applyStagedQueue(state, fixtureMessages() as any, noopLogger),
                (error) => error === sentinel,
            )

            assert.equal(state.persistPending, true)
            assert.equal(state.persistPendingReason, "staged-queue-application-failed")
            assert.equal(
                Object.hasOwn(state.outputAuthority.outputs.revisions, "tool-prefix"),
                false,
                "nothing applied, so there is no partial state to recover",
            )
            assert.deepEqual(state.stagedOps.map((op) => op.seq), [1, 2, 3])

            let recoveredContent = ""
            __setPhysicalWriteForTests(async (_tmp, _file, content) => {
                recoveredContent = content
            })
            // The one-shot fault is over; discard the test proxy, not its canonical records.
            state.outputAuthority.records = [...state.outputAuthority.records]
            assert.equal(await saveSessionState(state, noopLogger, fixtureMessages()), true)

            const recovered = JSON.parse(recoveredContent)
            assert.deepEqual(recovered.graph.outputs.revisions, {}, "no operation reached live state")
            assert.equal(recovered.session.stats.totalManageTokens, 0, "no statistics were folded")
            assert.equal("stagedOps" in recovered.session, false, "the queue is never serialized")
        } finally {
            __setPhysicalWriteForTests(null)
        }
    })

    // SUPERSEDED 2026-08-24 (CP-038 §4.7 obligation 3, 1d). Previously: an op-4 throw
    // dropped seq 1..4 and retained 5..10, so a retry applied only the suffix and the
    // ambiguous compress was lost silently. Transactionally the whole queue survives and a
    // retry applies all ten exactly once — which is the point of the replacement: a failed
    // application costs the agent nothing and loses no staged intent.
    it("retains all ten operations after an op-4 throw, then applies them exactly once on retry", () => {
        const state = createSessionState()
        state.contextAwareness.managementPhaseActive = true
        stageOperation(state, pruneDraft(["prefix-1"], 10))
        stageOperation(state, distillDraft("prefix-2", 20))
        stageOperation(state, pruneDraft(["prefix-3"], 30))
        stageOperation(
            state,
            compressDraft({
                anchorMessageId: "ambiguous-4",
                manageableMessageIds: ["ambiguous-4"],
                manageableToolIds: ["ambiguous-tool-4"],
                plannedDelta: 40,
            }),
        )
        for (let seq = 5; seq <= 10; seq++) {
            stageOperation(state, distillDraft(`suffix-${seq}`, seq))
        }

        const sentinel = new Error("op 4")
        let firstIterator = true
        seedCurrentLegacyBlocks(state, [{ blockId: 1, anchorMessageId: "m-old", summary: "old" }])
        state.outputAuthority.records = new Proxy(
            state.outputAuthority.records,
            {
                get(target, property, receiver) {
                    if (property === "map" && firstIterator) {
                        firstIterator = false
                        throw sentinel
                    }
                    return Reflect.get(target, property, receiver)
                },
            },
        )

        assert.throws(
            () => applyStagedQueue(state, fixtureMessages() as any, noopLogger),
            (error) => error === sentinel,
        )
        assert.deepEqual(
            state.stagedOps.map((op) => op.seq),
            [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
            "no prefix committed and no operation dropped as ambiguous",
        )
        assert.deepEqual(
            [...state.stagedPrimaryTargets].sort(),
            [
                "prefix-1",
                "prefix-2",
                "prefix-3",
                "suffix-10",
                "suffix-5",
                "suffix-6",
                "suffix-7",
                "suffix-8",
                "suffix-9",
            ],
            "compress contributes no primary targets; every other target survives",
        )
        assert.equal(state.stats.totalManageTokens, 0, "no settlement event, so nothing folded")
        assert.equal(state.phaseHadManagementTool, false)
        assert.equal(state.compressSummaries.length, 1, "the compress was never replayed")

        const retryRaw = [...fixtureMessages(),
            assistantMsg("prefixes", 600, [toolPart("prefix-1", "raw"), toolPart("prefix-2", "raw"), toolPart("prefix-3", "raw")]),
            assistantMsg("ambiguous-4", 700, [toolPart("ambiguous-tool-4", "raw")]),
            assistantMsg("suffixes", 800, Array.from({ length: 6 }, (_, index) => toolPart(`suffix-${index + 5}`, "raw"))),
        ]
        state.outputAuthority.records = [...state.outputAuthority.records]
        const retry = applyStagedQueue(state, retryRaw, noopLogger)
        assert.equal(retry.opCount, 10, "the whole queue re-applies, not just a suffix")
        assert.equal(state.stagedOps.length, 0)
        // CP-ctx-058 L6b — 145 → 458 for the reason recorded at the top of `stageOperation`:
        // the declared deltas were honoured only through the retired legacy-epoch fallback, and
        // each operation now carries its own derived delta.
        //
        // THE DUTY OF THIS LEAF IS "COUNTED EXACTLY ONCE", NOT THE LITERAL TOTAL, so the new
        // number is itemised rather than pasted from the failure — that itemisation is what
        // shows the invariant still holds across the throw and the retry:
        //     prune-1        10   (conditional branch, optional `targetDeltas` absent → declared)
        //     distill-2      50   (derived: originalTokens 100 − replacementTokens 50)
        //     prune-3        30   (declared, as above)
        //     compress-4     68   (derived: liveRemoved 80 − newSummaryTokens 12; declared 40 is
        //                          now inert, which is the whole point of the widening)
        //     distill-5..10 300   (six at 50)
        //                  ----
        //                   458
        // Every op appears once. Anything double-counted across the sentinel throw and the retry
        // would push the total ABOVE 458, so this figure discriminates the regression the leaf
        // exists to catch exactly as the old one did.
        assert.equal(
            state.stats.totalManageTokens,
            458,
            "each operation's derived delta, folded exactly once across throw and retry",
        )
        assert.equal(state.managementActivityGeneration, 12, "ten stages plus two attempts")
        assert.equal(state.phaseHadManagementTool, true)
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
        for (let seq = 5; seq <= 10; seq++) {
            assert.equal(
                getCanonicalBody(buildManagementActiveView(state, retryRaw, [`suffix-${seq}`]).get(`suffix-${seq}`)!),
                `DISTILLED suffix-${seq}`,
            )
        }
        assert.equal(
            buildManagementActiveView(state, retryRaw, ["ambiguous-tool-4"]).get("ambiguous-tool-4")?.kind,
            "external-bodyless",
            "the previously-lost compress is applied by the retry, not silently dropped",
        )
        assert.equal(state.compressSummaries.length, 2, "its block was allocated on the retry")

        const emptyRetry = applyStagedQueue(state, retryRaw, noopLogger)
        assert.equal(emptyRetry.opCount, 0)
        assert.equal(state.managementActivityGeneration, 12, "empty apply is not activity")
        // CP-ctx-058 L6b — 145 → 458, and it MUST equal the figure asserted after the retry
        // above: that the two are the same number is precisely this leaf's duty. The empty apply
        // folds nothing, so the total stands where the retry left it. Same derivation cause as
        // the note at the top of `stageOperation`.
        assert.equal(state.stats.totalManageTokens, 458, "no double count on an empty apply")
    })

    it("preserves render equivalence for disjoint prune + distill + compress decisions", () => {
        const stagedState = createSessionState()
        const directState = createSessionState()
        const stagedMessages = fixtureMessages()
        const directMessages = cloneMessages(stagedMessages)
        const replacement = "[extract-distill output]\n\nDistilled replacement"
        const expandedSummary = "summary replacing a disjoint range"

        stageOperation(stagedState, pruneDraft(["tool-pre"], 100))
        stageOperation(stagedState, {
            ...distillDraft("tool-distill", 50),
            replacementText: replacement,
        })
        stageOperation(
            stagedState,
            compressDraft({
                anchorMessageId: "m-compress",
                expandedSummary,
                manageableToolIds: ["tool-compress"],
                manageableMessageIds: ["m-compress", "m-end"],
                plannedDelta: 70,
            }),
        )
        applyStagedQueue(stagedState, stagedMessages as any, noopLogger)
        applyManagement(stagedState, noopLogger, noConfig, stagedMessages as any)

        seedCurrentOutputRepresentation(directState, {
            callId: "tool-pre",
            origin: origins(["tool-pre"]).get("tool-pre")!,
        })
        seedCurrentOutputRepresentation(directState, {
            callId: "tool-distill",
            replacement,
            origin: origins(["tool-distill"], "extract-distill").get("tool-distill")!,
        })
        const blockId = allocateBlockId(directState.compressSummaries)
        seedCurrentLegacyBlocks(directState, upsertCompressedSummary(
            directState.compressSummaries,
            blockId,
            "m-compress",
            addCompressedBlockHeader(blockId, expandedSummary),
            [],
        ), ["m-compress", "m-end"])
        applyManagement(directState, noopLogger, noConfig, directMessages as any)

        assert.equal(normalizedRendered(stagedMessages), normalizedRendered(directMessages))
    })
})

describe("stagedTotals", () => {
    it("returns operation count and signed planned total", () => {
        const state = createSessionState()
        stageOperation(state, pruneDraft(["tool-a"], 100))
        // CP-ctx-058 L6b — ADAPTED AT THE FIXTURE rather than at the expectation, to keep this
        // leaf's actual duty. `plannedDelta: -25` is now inert on a compress (see the note at
        // the top of `stageOperation`): the branch derives unconditionally, so the declared
        // negative was being replaced by the default draft's POSITIVE 68 (liveRemoved 80 −
        // newSummaryTokens 12) and the total came back 168. Re-pinning to 168 would have kept
        // the leaf green while quietly deleting the word "signed" from what it tests — both
        // operands would then be positive and a summation that ignored sign would pass.
        // Instead the negative is produced the way production produces one, through the real
        // terms: liveRemoved 10 − newSummaryTokens 35 = −25, so 100 + (−25) = 75 stands and the
        // signed path is genuinely exercised.
        stageOperation(state, compressDraft({ liveRemoved: 10, newSummaryTokens: 35 }))

        assert.deepEqual(stagedTotals(state), { opCount: 2, plannedTotal: 75 })
    })
})
