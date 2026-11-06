import { describe, it } from "node:test"
import assert from "node:assert/strict"
import type {
    CommitBoundary,
    ConsumedBlockEvidence,
    ExactCompressCommitRecord,
    WithParts,
} from "../lib/state/types.js"
import { createSessionState, restoreFromPersistence } from "../lib/state/state.js"
import { computeCandidateRecordIntegrity } from "../lib/state/fingerprints.js"
import {
    composeCompressionJournal,
    deriveCompressionSnapshot,
    legacyOmitFloor,
    validateCompressionGraph,
} from "../lib/state/compress-journal.js"
import {
    computeOrderedPartIdsFingerprint,
    computeRecordIntegrityFingerprint,
    computeStoredSummaryFingerprint,
    type CurrentRecordTopology,
} from "../lib/state/fingerprints.js"
import { buildRawMessageIndex, commitSurvives } from "../lib/messages/active-representation.js"
import { applyManagement } from "../lib/messages/apply-management.js"
import { computeJournalReconciliation } from "../lib/messages/journal-reconciliation.js"
import { deepCloneConfig, defaultConfig } from "../lib/config.js"
import { isMessageOutsideModelView } from "../lib/shared-utils.js"
import { collectMessageContents, resolveOverflowTokenCounter } from "../lib/token-utils.js"
import { rm } from "node:fs/promises"
import { getSessionFilePath } from "../lib/state/persistence.js"
import { saveSessionState } from "./v1-sidecar-save.js"

/**
 * CP-ctx-051 §5.1 / §11.1 — exact undo through the certifying kernel.
 *
 * Every expectation below names literal message IDs. The observed sets come from the real
 * `deriveCompressionSnapshot` kernel, fed by `commitSurvives` over a real raw-message index;
 * no expected set is produced by replay or by another copy of the implementation algorithm.
 */

function fakeLogger(): any {
    const logger: any = {
        debug() {},
        info() {},
        warn() {},
        error() {},
        async saveContext() {},
    }
    logger.forSession = () => logger
    return logger
}

const logger = fakeLogger()
const config = deepCloneConfig(defaultConfig)
const counter = resolveOverflowTokenCounter({ modelId: "gpt-5.6" })

function textMessage(
    id: string,
    role: "user" | "assistant",
    text: string,
    created = 2_000,
): WithParts {
    const info: any = {
        id,
        sessionID: "session-lane-h",
        role,
        time: { created },
    }
    if (role === "user") {
        info.agent = "test-agent"
        info.model = { providerID: "openai", modelID: "gpt-5.6" }
    }
    return {
        info,
        parts: [
            {
                id: `part-${id}`,
                messageID: id,
                sessionID: "session-lane-h",
                type: "text",
                text,
            } as any,
        ],
    } as WithParts
}

function commitMessage(
    messageId: string,
    partId: string,
    callId: string,
    created = 3_000,
): WithParts {
    return {
        info: {
            id: messageId,
            sessionID: "session-lane-h",
            role: "assistant",
            time: { created },
        } as any,
        parts: [
            {
                id: partId,
                messageID: messageId,
                sessionID: "session-lane-h",
                type: "tool",
                callID: callId,
                tool: "execute-management",
                state: {
                    status: "completed",
                    input: {},
                    output: "Management operations applied.",
                },
            } as any,
        ],
    } as WithParts
}

function boundary(blockId: number): CommitBoundary & { kind: "tool-call" } {
    return {
        kind: "tool-call",
        messageId: `commit-${blockId}`,
        partId: `part-commit-${blockId}`,
        callId: `apply-${blockId}`,
    }
}

function edgeTo(record: ExactCompressCommitRecord): ConsumedBlockEvidence {
    return {
        blockId: record.createdBlockId,
        producerKind: "exact-compress",
        anchorMessageId: record.anchorMessageId,
        storedSummaryFingerprint: computeStoredSummaryFingerprint(record.storedSummary),
    }
}

function exactRecord(input: {
    blockId: number
    anchorMessageId: string
    summary: string
    removableMessageIds: string[]
    omittedMessageIds?: string[]
    consumedBlocks?: ConsumedBlockEvidence[]
    commit?: CommitBoundary & { kind: "tool-call" }
}): ExactCompressCommitRecord {
    const commit = input.commit ?? boundary(input.blockId)
    const topology: CurrentRecordTopology = {
        kind: "exact-compress",
        authoredKey: {
            messageOrdinal: 100 + input.blockId,
            messageCreatedAt: 3_000 + input.blockId,
            messageId: commit.messageId,
            partIndex: 0,
            partId: commit.partId,
            callId: commit.callId,
        },
        selectedSourceMessageIds: [...input.removableMessageIds],
        removableMessageIds: [...input.removableMessageIds],
        omittedMessageIds: [...(input.omittedMessageIds ?? input.removableMessageIds)],
        retainedMessageIds: [],
        marginallyNewlyOmittedMessageIds: [
            ...(input.omittedMessageIds ?? input.removableMessageIds),
        ],
        inducedOutputIds: [],
        createdBlockId: input.blockId,
        anchorMessageId: input.anchorMessageId,
        storedSummary: input.summary,
        consumedBlocks: [...(input.consumedBlocks ?? [])],
        preserveEvidence: [],
    }
    const originProof = {
        kind: "bound-candidate" as const,
        originBoundFingerprint: `lane-h-origin-${input.blockId}`,
    }
    const forkLineage: [] = []
    return {
        ...topology,
        commit,
        originProof,
        forkLineage,
        recordIntegrityFingerprint: computeRecordIntegrityFingerprint({
            originProof,
            currentTopology: topology,
            currentCommit: commit,
            forkLineage,
        }),
    }
}

function makeState(records: ExactCompressCommitRecord[], sessionId?: string): any {
    const state: any = createSessionState()
    state.sessionId = sessionId ?? `ses_lane_h_${Date.now()}_${Math.random()}`
    state.agentName = "test-agent"
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.resolvedMode = "optimize"
    state.outputAuthority.records = records.map(({ inducedOutputIds, ...record }) => {
        assert.deepEqual(inducedOutputIds, [], "these message-algebra fixtures own no body effects")
        assert.deepEqual(record.preserveEvidence, [], "these message-algebra fixtures preserve no output")
        const current = { ...record, outputEffects: [], preserveEvidence: [] }
        current.recordIntegrityFingerprint = computeCandidateRecordIntegrity(current)
        return current
    })
    state.outputAuthority.nextCompressBlockId = Math.max(1, ...records.map((record) => record.createdBlockId + 1))
    return state
}

function certified(state: any, messages: WithParts[]): any {
    const raw = buildRawMessageIndex(messages)
    return deriveCompressionSnapshot({
        journal: composeCompressionJournal(state),
        legacyCompressedMessageIds: legacyOmitFloor(state),
        raw,
        commitSurvives: (commit) => commitSurvives(commit, raw, computeOrderedPartIdsFingerprint),
        mode: "certifying",
        alreadyWarnedBlockIds: state.unrenderableBlocksWarned,
    })
}

function sorted(values: Iterable<string | number>): Array<string | number> {
    return [...values].sort((left, right) => String(left).localeCompare(String(right)))
}

function visibleOriginalMessageIds(
    state: any,
    messages: WithParts[],
    omitted: Set<string>,
): string[] {
    return messages
        .filter((message) => !isMessageOutsideModelView(state, message, omitted))
        .map((message) => message.info.id)
        .sort()
}

function originalMessageIds(messages: WithParts[]): string[] {
    return messages
        .map((message) => message.info.id)
        .filter((id) => !id.startsWith("msg_icm_summary"))
        .sort()
}

function rendered(messages: WithParts[]): string {
    return JSON.stringify(messages)
}

describe("CP-ctx-051 lane H — exact undo matrix", () => {
    it("§11.1(1): first-level exact undo skips the summary and restores raw non-native sources", () => {
        const record = exactRecord({
            blockId: 1,
            anchorMessageId: "anchor-first",
            summary: "SUMMARY-FIRST",
            removableMessageIds: ["source-first"],
        })
        const state = makeState([record])
        const surviving = [
            textMessage("prompt-first", "user", "prompt"),
            textMessage("anchor-first", "assistant", "anchor bytes"),
            textMessage("source-first", "assistant", "raw source"),
            commitMessage("commit-1", "part-commit-1", "apply-1"),
        ]

        const beforeUndo = certified(state, surviving)
        assert.deepEqual(sorted(beforeUndo.view.activeBlocks.keys()), [1])
        assert.deepEqual(sorted(beforeUndo.view.omittedMessageIds), ["source-first"])

        const renderedBeforeUndo = structuredClone(surviving)
        const appliedBeforeUndo = applyManagement(state, logger, config, renderedBeforeUndo)
        assert.deepEqual(sorted(appliedBeforeUndo.view.activeBlocks.keys()), [1])
        assert.deepEqual(originalMessageIds(renderedBeforeUndo), [
            "anchor-first",
            "commit-1",
            "prompt-first",
        ])
        assert.match(rendered(renderedBeforeUndo), /SUMMARY-FIRST/)

        const undone = [
            textMessage("prompt-first", "user", "prompt"),
            textMessage("anchor-first", "assistant", "anchor bytes"),
            textMessage("source-first", "assistant", "raw source"),
        ]
        const afterUndo = certified(state, undone)
        assert.deepEqual(sorted(afterUndo.view.activeBlocks.keys()), [])
        assert.deepEqual(sorted(afterUndo.view.omittedMessageIds), [])
        assert.deepEqual(
            visibleOriginalMessageIds(state, undone, afterUndo.view.omittedMessageIds),
            ["anchor-first", "prompt-first", "source-first"],
        )

        const renderedAfterUndo = structuredClone(undone)
        const appliedAfterUndo = applyManagement(state, logger, config, renderedAfterUndo)
        assert.deepEqual(sorted(appliedAfterUndo.view.activeBlocks.keys()), [])
        assert.deepEqual(originalMessageIds(renderedAfterUndo), [
            "anchor-first",
            "prompt-first",
            "source-first",
        ])
        assert.doesNotMatch(rendered(renderedAfterUndo), /SUMMARY-FIRST/)
    })

    it("§11.1(1) restart: persisted exact undo restores sources without flat resurrection", async () => {
        const record = exactRecord({
            blockId: 1,
            anchorMessageId: "anchor-restart",
            summary: "SUMMARY-RESTART",
            removableMessageIds: ["source-restart"],
        })
        const sessionId = `ses_lane_h_restart_${process.pid}_${Date.now()}`
        const state = makeState([record], sessionId)
        const raw = [textMessage("anchor-restart", "user", "prompt"), textMessage("source-restart", "assistant", "raw"), commitMessage("commit-1", "part-commit-1", "apply-1")]
        assert.equal(await saveSessionState(state, logger, raw), true)

        try {
            const restored = makeState([], sessionId)
            restored.outputAuthority.records = []
            const persisted = await restoreFromPersistence(restored, sessionId, logger, raw)
            assert.ok(persisted)
            assert.equal("messageIds" in restored.manage, false)
            assert.equal(restored.outputAuthority.records.length, 1)

            const undone = [
                textMessage("anchor-restart", "user", "prompt"),
                textMessage("source-restart", "assistant", "raw after restart"),
            ]
            const snapshot = certified(restored, undone)
            assert.deepEqual(sorted(snapshot.view.activeBlocks.keys()), [])
            assert.deepEqual(sorted(snapshot.view.omittedMessageIds), [])
            assert.deepEqual(
                visibleOriginalMessageIds(restored, undone, snapshot.view.omittedMessageIds),
                ["anchor-restart", "source-restart"],
            )
        } finally {
            await rm(getSessionFilePath(sessionId), { force: true })
        }
    })

    it("§11.1(2): stacked undo reactivates the predecessor then restores both source sets", () => {
        const predecessor = exactRecord({
            blockId: 1,
            anchorMessageId: "anchor-stack-1",
            summary: "SUMMARY-STACK-1",
            removableMessageIds: ["source-stack-1"],
        })
        const successor = exactRecord({
            blockId: 2,
            anchorMessageId: "anchor-stack-2",
            summary: "SUMMARY-STACK-2",
            removableMessageIds: ["source-stack-2"],
            omittedMessageIds: ["source-stack-2", "source-stack-1"],
            consumedBlocks: [edgeTo(predecessor)],
        })
        validateCompressionGraph([predecessor, successor])
        const state = makeState([predecessor, successor])

        const successorUndone = [
            textMessage("anchor-stack-1", "user", "prompt 1"),
            textMessage("source-stack-1", "assistant", "raw 1"),
            commitMessage("commit-1", "part-commit-1", "apply-1"),
            textMessage("anchor-stack-2", "user", "prompt 2"),
            textMessage("source-stack-2", "assistant", "raw 2"),
        ]
        const predecessorView = certified(state, successorUndone)
        assert.deepEqual(sorted(predecessorView.view.activeBlocks.keys()), [1])
        assert.deepEqual(sorted(predecessorView.view.omittedMessageIds), ["source-stack-1"])
        assert.deepEqual(
            visibleOriginalMessageIds(
                state,
                successorUndone,
                predecessorView.view.omittedMessageIds,
            ),
            ["anchor-stack-1", "anchor-stack-2", "commit-1", "source-stack-2"],
        )

        const bothUndone = successorUndone.filter((message) => message.info.id !== "commit-1")
        const rawView = certified(state, bothUndone)
        assert.deepEqual(sorted(rawView.view.activeBlocks.keys()), [])
        assert.deepEqual(sorted(rawView.view.omittedMessageIds), [])
        assert.deepEqual(
            visibleOriginalMessageIds(state, bothUndone, rawView.view.omittedMessageIds),
            ["anchor-stack-1", "anchor-stack-2", "source-stack-1", "source-stack-2"],
        )
    })

    it("§11.1(3): overlapping exact owners retain omission until every owner is undone", () => {
        const first = exactRecord({
            blockId: 1,
            anchorMessageId: "anchor-owner-1",
            summary: "SUMMARY-OWNER-1",
            removableMessageIds: ["source-shared"],
        })
        const second = exactRecord({
            blockId: 2,
            anchorMessageId: "anchor-owner-2",
            summary: "SUMMARY-OWNER-2",
            removableMessageIds: ["source-shared"],
        })
        validateCompressionGraph([first, second])
        const state = makeState([first, second])
        const oneOwnerSurvives = [
            textMessage("anchor-owner-1", "user", "prompt 1"),
            textMessage("anchor-owner-2", "user", "prompt 2"),
            textMessage("source-shared", "assistant", "raw shared"),
            commitMessage("commit-2", "part-commit-2", "apply-2"),
        ]
        const oneOwnerView = certified(state, oneOwnerSurvives)
        assert.deepEqual(sorted(oneOwnerView.view.activeBlocks.keys()), [2])
        assert.deepEqual(sorted(oneOwnerView.view.omittedMessageIds), ["source-shared"])
        assert.deepEqual(
            visibleOriginalMessageIds(state, oneOwnerSurvives, oneOwnerView.view.omittedMessageIds),
            ["anchor-owner-1", "anchor-owner-2", "commit-2"],
        )

        const noOwnerSurvives = oneOwnerSurvives.filter((message) => message.info.id !== "commit-2")
        const noOwnerView = certified(state, noOwnerSurvives)
        assert.deepEqual(sorted(noOwnerView.view.activeBlocks.keys()), [])
        assert.deepEqual(sorted(noOwnerView.view.omittedMessageIds), [])
        assert.deepEqual(
            visibleOriginalMessageIds(state, noOwnerSurvives, noOwnerView.view.omittedMessageIds),
            ["anchor-owner-1", "anchor-owner-2", "source-shared"],
        )
    })

    it("§11.1(4): durable L retains overlap when its exact owner is undone", () => {
        const record = exactRecord({
            blockId: 1,
            anchorMessageId: "anchor-legacy",
            summary: "SUMMARY-LEGACY-OVERLAP",
            removableMessageIds: ["source-legacy"],
        })
        const state = makeState([record])
        state.outputAuthority.legacyCompressedMessageIds = ["source-legacy"]
        const undone = [
            textMessage("anchor-legacy", "user", "prompt"),
            textMessage("source-legacy", "assistant", "raw but legacy-hidden"),
        ]
        const snapshot = certified(state, undone)
        assert.deepEqual(sorted(snapshot.view.activeBlocks.keys()), [])
        assert.deepEqual(sorted(snapshot.view.omittedMessageIds), ["source-legacy"])
        assert.deepEqual(
            visibleOriginalMessageIds(state, undone, snapshot.view.omittedMessageIds),
            ["anchor-legacy"],
        )
    })

    it("§11.1(5): a native source remains outside the view after exact undo", () => {
        const record = exactRecord({
            blockId: 1,
            anchorMessageId: "anchor-native",
            summary: "SUMMARY-NATIVE",
            removableMessageIds: ["source-native"],
        })
        const state = makeState([record])
        state.lastCompaction = 1_000
        const undone = [
            textMessage("source-native", "assistant", "native raw", 100),
            textMessage("anchor-native", "user", "prompt", 2_000),
        ]
        const snapshot = certified(state, undone)
        assert.deepEqual(sorted(snapshot.view.activeBlocks.keys()), [])
        assert.deepEqual(sorted(snapshot.view.omittedMessageIds), [])
        assert.deepEqual(
            visibleOriginalMessageIds(state, undone, snapshot.view.omittedMessageIds),
            ["anchor-native"],
        )

        const reconciliation = computeJournalReconciliation({
            state,
            messages: undone,
            counter,
            cutoff: { messageId: "anchor-native", partId: "part-anchor-native" },
        })
        assert.equal(reconciliation.compressionUndoGrowth, 0)
    })

    it("§11.1(6): an absent raw source is not synthesized by exact undo", () => {
        const record = exactRecord({
            blockId: 1,
            anchorMessageId: "anchor-absent",
            summary: "SUMMARY-ABSENT",
            removableMessageIds: ["source-never-in-raw"],
        })
        const state = makeState([record])
        const undone = [textMessage("anchor-absent", "user", "prompt")]
        const snapshot = certified(state, undone)
        assert.deepEqual(sorted(snapshot.view.activeBlocks.keys()), [])
        assert.deepEqual(sorted(snapshot.view.omittedMessageIds), [])
        assert.deepEqual(sorted(snapshot.raw.messagesById.keys()), ["anchor-absent"])
        assert.deepEqual(
            visibleOriginalMessageIds(state, undone, snapshot.view.omittedMessageIds),
            ["anchor-absent"],
        )
    })

    it("§11.1(7): reconciliation charges only the returned non-native source", () => {
        const record = exactRecord({
            blockId: 1,
            anchorMessageId: "anchor-charge",
            summary: "SUMMARY-MUST-NOT-BECOME-A-REMOVAL-CREDIT",
            removableMessageIds: ["source-charge"],
        })
        const state = makeState([record])
        const source = textMessage(
            "source-charge",
            "assistant",
            "returned source mass 1234567890 ".repeat(40),
        )
        const undone = [textMessage("anchor-charge", "user", "prompt"), source]

        const snapshot = certified(state, undone)
        assert.deepEqual(sorted(snapshot.view.activeBlocks.keys()), [])
        assert.deepEqual(sorted(snapshot.view.omittedMessageIds), [])
        assert.deepEqual(
            visibleOriginalMessageIds(state, undone, snapshot.view.omittedMessageIds),
            ["anchor-charge", "source-charge"],
        )

        const reconciliation = computeJournalReconciliation({
            state,
            messages: undone,
            counter,
            cutoff: { messageId: "source-charge", partId: "part-source-charge" },
        })
        const literalSourceCharge = counter.countBatch(collectMessageContents(source))
        assert.ok(literalSourceCharge > 0)
        assert.equal(reconciliation.compressionUndoGrowth, literalSourceCharge)
    })

    it("§11.2: unrenderable exact suppression drops the summary and returns exact-only sources", () => {
        const record = exactRecord({
            blockId: 1,
            anchorMessageId: "anchor-not-in-raw",
            summary: "SUMMARY-UNRENDERABLE",
            removableMessageIds: ["source-unrenderable"],
        })
        const state = makeState([record])
        const messages = [
            textMessage("prompt-unrenderable", "user", "prompt"),
            textMessage("source-unrenderable", "assistant", "returned source".repeat(40)),
            commitMessage("commit-1", "part-commit-1", "apply-1"),
        ]
        const snapshot = certified(state, messages)
        assert.deepEqual(sorted(snapshot.view.activeBlocks.keys()), [])
        assert.deepEqual(sorted(snapshot.view.omittedMessageIds), [])
        assert.deepEqual(sorted(snapshot.suppressedBlockIds), [1])
        assert.deepEqual(
            visibleOriginalMessageIds(state, messages, snapshot.view.omittedMessageIds),
            ["commit-1", "prompt-unrenderable", "source-unrenderable"],
        )

        const renderedMessages = structuredClone(messages)
        const applied = applyManagement(state, logger, config, renderedMessages)
        assert.deepEqual(sorted(applied.suppressedBlockIds), [1])
        assert.deepEqual(originalMessageIds(renderedMessages), [
            "commit-1",
            "prompt-unrenderable",
            "source-unrenderable",
        ])
        assert.doesNotMatch(rendered(renderedMessages), /SUMMARY-UNRENDERABLE/)
        assert.ok(state.overflowBoundEffects.suppressionCharge > 0)
    })
})
