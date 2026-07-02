import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState, resetSessionState } from "../lib/state/state.js"
import { resetOnCompaction } from "../lib/state/utils.js"
import {
    applyStagedQueue,
    clearStagedOps,
    stageOperation,
    stagedTotals,
} from "../lib/state/staged-queue.js"
import type { ManageOrigin, StagedOperationDraft } from "../lib/state/types.js"
import { applyManagement } from "../lib/messages/apply-management.js"
import {
    addCompressedBlockHeader,
    allocateBlockId,
    upsertCompressedSummary,
} from "../lib/tools/compress-utils.js"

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
        assert.deepEqual(stagedTotals(state), { opCount: 2, plannedTotal: 30 })
        assert.equal(state.executeCompletedPendingExit, false, "new staged intent clears pending execute close")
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
})

describe("staged queue state reset paths", () => {
    it("createSessionState initializes the process-local queue fields empty", () => {
        const state = createSessionState()

        assert.equal(state.stagedOps.length, 0)
        assert.equal(state.stagedPrimaryTargets.size, 0)
        assert.equal(state.executeCompletedPendingExit, false)
    })

    it("resetSessionState clears staged fields", () => {
        const state = createSessionState()
        stageOperation(state, pruneDraft(["tool-a"]))
        state.executeCompletedPendingExit = true

        resetSessionState(state)

        assert.equal(state.stagedOps.length, 0)
        assert.equal(state.stagedPrimaryTargets.size, 0)
        assert.equal(state.executeCompletedPendingExit, false)
    })

    it("resetOnCompaction clears staged fields", () => {
        const state = createSessionState()
        stageOperation(state, pruneDraft(["tool-a"]))
        state.executeCompletedPendingExit = true

        resetOnCompaction(state, noopLogger)

        assert.equal(state.stagedOps.length, 0)
        assert.equal(state.stagedPrimaryTargets.size, 0)
        assert.equal(state.executeCompletedPendingExit, false)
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
        state.compressSummaries = [
            { blockId: 1, anchorMessageId: "m-old", summary: addCompressedBlockHeader(1, "old") },
        ]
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
        assert.equal(state.manage.toolIds.has("tool-pre"), true)
        assert.equal(state.manage.toolIds.has("tool-distill"), true)
        assert.equal(state.manage.toolIds.has("tool-compress"), true)
        assert.equal(state.manage.messageIds.has("m-compress"), true)
        assert.equal(state.extractDistillReplacements.get("tool-distill"), "DISTILLED tool-distill")
        assert.equal(state.stats.manageTokenCounter, 0)
        assert.equal(state.stats.totalManageTokens, 192, "initial 5 + folded (7 + 180)")
        assert.equal(state.phaseHadManagementTool, true)
        assert.equal(state.contextAwareness.postManagementBaseline, null, "pure commit routine does not arm baseline")
        assert.equal(state.contextAwareness.lastTokenCount, 2000, "baseline count is untouched")
        assert.equal(state.stagedOps.length, 0)
        assert.equal(state.stagedPrimaryTargets.size, 0)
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

        directState.manage.toolIds.add("tool-pre")
        directState.manage.origins.set("tool-pre", origins(["tool-pre"]).get("tool-pre")!)
        directState.extractDistillReplacements.set("tool-distill", replacement)
        directState.manage.toolIds.add("tool-distill")
        directState.manage.origins.set("tool-distill", origins(["tool-distill"], "extract-distill").get("tool-distill")!)
        const blockId = allocateBlockId(directState.compressSummaries)
        directState.compressSummaries = upsertCompressedSummary(
            directState.compressSummaries,
            blockId,
            "m-compress",
            addCompressedBlockHeader(blockId, expandedSummary),
            [],
        )
        directState.manage.toolIds.add("tool-compress")
        directState.manage.messageIds.add("m-compress")
        directState.manage.messageIds.add("m-end")
        applyManagement(directState, noopLogger, noConfig, directMessages as any)

        assert.equal(normalizedRendered(stagedMessages), normalizedRendered(directMessages))
    })
})

describe("stagedTotals", () => {
    it("returns operation count and signed planned total", () => {
        const state = createSessionState()
        stageOperation(state, pruneDraft(["tool-a"], 100))
        stageOperation(state, compressDraft({ plannedDelta: -25 }))

        assert.deepEqual(stagedTotals(state), { opCount: 2, plannedTotal: 75 })
    })
})
