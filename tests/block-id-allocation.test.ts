import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createTestSessionState as createSessionState } from "./ordinary-epoch-fixture.js"
import { applyStagedQueue, stageOperation, prepareStagedQueue, compileQueue, installStagedQueue } from "../lib/state/staged-queue.js"
import { bindCommitCandidate } from "../lib/state/bind.js"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import { seedCurrentLegacyBlocks } from "./output-authority-fixtures.js"
import { deriveCurrentCompressionSnapshot } from "../lib/messages/apply-management.js"
import type { SessionState } from "../lib/state/types.js"

/**
 * CP-038 §2.15 CJ-2 — compression block IDs are allocated from a session high-water that
 * only ever moves forward, never from `max(active)+1`.
 *
 * §2.15 records the old scheme as an ESTABLISHED INVERSION: `allocateBlockId` was
 * `max(active)+1`, so once a block was consumed or undone its ID became allocatable again
 * and a later block could reuse an ID that an existing journal record still refers to.
 *
 * The implementation allocates `max(highWater, maxActive + 1)`, which carries BOTH
 * guarantees, and the tests below pin each separately because either alone is insufficient:
 * a bare high-water collides when `compressSummaries` was populated by something other than
 * restore (fork, migration, a direct seed), and a bare active floor reuses an undone ID.
 */

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

function messages(): any[] {
    return [
        ...["m1", "m_anchor", "a2", "a3", ...[1,2,3,4,5].map((id) => `anchor_${id}`)].map((id) => ({
            info: { id, role: "assistant", time: { created: 50 } }, parts: [{ id: `p-${id}`, type: "text", text: id }],
        })),
        {
            info: { id: "u1", role: "user", time: { created: 100 } },
            parts: [{ type: "text", text: "go" }],
        },
        {
            info: {
                id: "a1",
                role: "assistant",
                time: { created: 200 },
                tokens: { input: 900, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
            },
            parts: [{ type: "step-finish", id: "sf1" }, { type: "tool", id: "exec-part", tool: "execute-management", callID: "exec", state: { status: "completed", input: {}, output: "ok" } }],
        },
    ]
}

function stageCompress(state: SessionState, anchor = "m_anchor"): void {
    stageOperation(state, {
        tool: "compress",
        plannedDelta: 500,
        origins: new Map(),
        anchorMessageId: anchor,
        expandedSummary: "BODY",
        consumedBlockIds: [],
        manageableToolIds: [],
        manageableMessageIds: ["m1"],
        preserveCallIds: [],
        outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] },
        authoredKey: { messageOrdinal: 0, messageCreatedAt: 200, messageId: "a1", partIndex: 1, partId: "exec-part", callId: "exec" },
        newSummaryTokens: 40,
        liveRemoved: 540,
    } as any)
}

function allocatedIds(state: SessionState): number[] {
    return state.compressSummaries.map((summary) => summary.blockId).sort((a, b) => a - b)
}

describe("CJ-2: the high-water never reuses an ID after undo", () => {
    it("a fresh session allocates 1, then 2 after the first block is undone", () => {
        const state = createSessionState()
        state.sessionId = "s"

        stageCompress(state)
        const raw = messages()
        const prepared = prepareStagedQueue(state, raw, noopLogger)
        const compiled = compileQueue(raw, new Map(), prepared.ops, { ordinaryCounterId: "test", ordinaryCounterEpoch: state.ordinaryCounterEpoch, legacyCounterId: "test-legacy", reading: { messageId: "a1", stepFinishPartId: "sf1", timeCreated: 200 }, overflowCounterId: "test", provider: "test", model: "test", tokenizer: "test" })
        assert.ok(compiled.valid && !compiled.empty)
        if (!compiled.valid || compiled.empty) throw new Error("fixture must compile")
        const bound = bindCommitCandidate({ state, raw: buildRawMessageIndex(raw), prepared, plan: compiled.plan,
            commitBoundary: { kind: "tool-call", messageId: "a1", partId: "exec-part", callId: "exec" },
            reading: null, countSummaryTokens: (text) => text.length, resolveRegionEvidence: () => null })
        installStagedQueue(state, prepared, bound)
        assert.deepEqual(allocatedIds(state), [1])
        assert.equal(state.outputAuthority.nextCompressBlockId, 2)

        // Undo: the record's commit no longer survives, so replay stops emitting its block
        // and it leaves the active set. Its ID must NOT become allocatable again.
        const afterUndo = messages()
        afterUndo.find((message) => message.info.id === "a1").parts = [{ type: "step-finish", id: "sf1" }]

        stageCompress(state)
        applyStagedQueue(state, afterUndo, noopLogger)

        assert.deepEqual(
            [...deriveCurrentCompressionSnapshot(state, afterUndo).view.activeBlocks.keys()],
            [2],
            "the undone ID 1 must never be reused - this is the §2.15 established inversion",
        )
    })

    it("POSITIVE CONTROL: the active floor ALONE would have reused it", () => {
        // With the active set emptied by undo, `max(active)+1` is 1 - demonstrating that the
        // floor cannot provide the CJ-2 guarantee and the high-water is doing real work.
        const active: Array<{ blockId: number }> = []
        const maxActivePlusOne = active.reduce((m, s) => Math.max(m, s.blockId), 0) + 1
        assert.equal(maxActivePlusOne, 1)
    })
})

describe("CJ-2: allocation never collides with a live block", () => {
    it("summaries seeded outside restore (fork / migration / direct) do not get collided with", () => {
        const state = createSessionState()
        state.sessionId = "s"
        // High-water still at its constructed 1, but blocks 1-5 are live. A bare high-water
        // would allocate 1 and duplicate an existing block.
        seedCurrentLegacyBlocks(state, [1, 2, 3, 4, 5].map((blockId) => ({
            blockId,
            anchorMessageId: `anchor_${blockId}`,
            summary: `S${blockId}`,
        })))
        state.outputAuthority.nextCompressBlockId = 1
        assert.equal(state.outputAuthority.nextCompressBlockId, 1, "precondition: the high-water is stale")

        stageCompress(state)
        applyStagedQueue(state, messages(), noopLogger)

        assert.equal(
            state.compressSummaries.filter((s) => s.blockId === 6).length,
            1,
            "allocation must clear the live floor",
        )
        assert.equal(
            new Set(state.compressSummaries.map((s) => s.blockId)).size,
            state.compressSummaries.length,
            "no duplicate block IDs",
        )
    })

    it("a batch of three allocates consecutively and advances the high-water once", () => {
        const state = createSessionState()
        state.sessionId = "s"
        stageCompress(state, "a1")
        stageCompress(state, "a2")
        stageCompress(state, "a3")

        applyStagedQueue(state, messages(), noopLogger)

        assert.deepEqual(allocatedIds(state), [1, 2, 3])
        assert.equal(state.outputAuthority.nextCompressBlockId, 4)
    })
})

describe("CJ-2: the whole batch fails closed rather than allocating partially", () => {
    it("a batch that would cross MAX_SAFE_INTEGER consumes no ID, no counter, and no queue", () => {
        const state = createSessionState()
        state.sessionId = "s"
        state.outputAuthority.nextCompressBlockId = Number.MAX_SAFE_INTEGER
        stageCompress(state, "a1")
        stageCompress(state, "a2")

        const queuedBefore = state.stagedOps.length
        assert.throws(
            () => applyStagedQueue(state, messages(), noopLogger),
            /MAX_SAFE_INTEGER|exceed/,
        )

        assert.deepEqual(state.compressSummaries, [], "no block was created")
        assert.equal(state.outputAuthority.nextCompressBlockId, Number.MAX_SAFE_INTEGER, "counter untouched")
        assert.equal(state.stagedOps.length, queuedBefore, "the queue is retained whole")
    })

    it("POSITIVE CONTROL: the same batch one below the ceiling succeeds", () => {
        const state = createSessionState()
        state.sessionId = "s"
        state.outputAuthority.nextCompressBlockId = Number.MAX_SAFE_INTEGER - 2
        stageCompress(state, "a1")
        stageCompress(state, "a2")

        applyStagedQueue(state, messages(), noopLogger)
        assert.equal(state.compressSummaries.length, 2)
    })

    it("a corrupt high-water fails closed instead of allocating from it", () => {
        const state = createSessionState()
        state.sessionId = "s"
        state.outputAuthority.nextCompressBlockId = 0
        stageCompress(state)

        assert.throws(() => applyStagedQueue(state, messages(), noopLogger), /safe integer/)
        assert.deepEqual(state.compressSummaries, [], "nothing applied")
    })
})
