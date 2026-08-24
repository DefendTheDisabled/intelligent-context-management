import type {
    AuthoredMutationKey,
    ManageOrigin,
    SessionState,
    StagedManagementTool,
    StagedOperation,
    StagedOperationDraft,
    WithParts,
} from "./types"
import type { Logger } from "../logger"
import { markPersistPending, saveSessionState } from "./persistence"
import { stayOpenManagementPhase } from "./phase-lifecycle"
import {
    addCompressedBlockHeader,
    allocateBlockId,
    upsertCompressedSummary,
} from "../tools/compress-utils"
import { findLastTokenizedAssistantIndex } from "../messages/overflow-protection"

export interface SupersededTarget {
    callID: string
    tool: "prune" | "extract-distill"
    seq: number
    removedOperation: boolean
}

export interface StageOperationResult {
    operation: StagedOperation
    superseded: SupersededTarget[]
    opCount: number
    plannedTotal: number
}

export interface AppliedStagedOperationSummary {
    seq: number
    tool: StagedManagementTool
    plannedDelta: number
    targetCount: number
    beforeTokens: number | null
    afterTokens: number
    blockId?: number
}

export interface ApplyStagedQueueResult {
    opCount: number
    totalDelta: number
    preAnchorDelta: number
    postAnchorDelta: number
    perOpSummaries: AppliedStagedOperationSummary[]
}

/**
 * Bind refused a staged intent that carries no §2.14 authored key.
 *
 * The Strain-1 ruling makes the key optional at the intent and required here, so this is
 * the fail-closed half of that split. It is not a defensive nicety: §4.7 sorts the bound
 * candidate by authored key and CJ-1 uses the key as replay position and record identity,
 * so committing a member without one would produce an unordered, unidentifiable record.
 */
export class MissingAuthoredKeyError extends Error {
    constructor(readonly seq: number, readonly tool: StagedManagementTool) {
        super(
            `Staged ${tool} operation (seq ${seq}) has no authored key; ` +
                `bind requires one to order and identify the committed record (§2.14, §4.7).`,
        )
        this.name = "MissingAuthoredKeyError"
    }
}

/**
 * Resolve a mutating tool's own §2.14 authored position from authoritative raw part order.
 *
 * ML-1: "Plugin tools resolve the unique expected part within `toolCtx.messageID`." That
 * indirection is forced, not chosen — the plugin `ToolContext`
 * (`@opencode-ai/plugin/dist/tool.d.ts`) carries `sessionID` and `messageID` but NO
 * `callID`, so a tool cannot name its own call directly and must locate its part.
 *
 * Fails closed (returns null) on an absent authoring message, or on 0/≥2 matching parts —
 * §4.2's CB-3 rule. Two same-tool parts in one message (parallel calls) are genuinely
 * ambiguous: picking either would attribute the mutation to a call that may not be ours.
 */
export function resolveAuthoredKey(
    messages: readonly WithParts[],
    messageId: string,
    tool: StagedManagementTool,
): AuthoredMutationKey | null {
    if (!messageId) {
        return null
    }
    const messageOrdinal = messages.findIndex((msg) => msg?.info?.id === messageId)
    if (messageOrdinal < 0) {
        return null
    }
    const message = messages[messageOrdinal]
    const parts = Array.isArray(message.parts) ? message.parts : []

    let found: { partIndex: number; partId: string; callId: string } | null = null
    for (let partIndex = 0; partIndex < parts.length; partIndex++) {
        const part = parts[partIndex] as any
        if (part?.type !== "tool" || part.tool !== tool) {
            continue
        }
        const callId = part.callID
        const partId = part.id
        if (typeof callId !== "string" || !callId || typeof partId !== "string" || !partId) {
            continue
        }
        if (found !== null) {
            return null // ≥2 candidates — ambiguous, fail closed (CB-3)
        }
        found = { partIndex, partId, callId }
    }
    if (found === null) {
        return null // 0 candidates — fail closed (CB-3)
    }

    return {
        messageOrdinal,
        // Validates the ordinal rather than ordering it (§2.14); 0 when the host omits it.
        messageCreatedAt: (message.info as any)?.time?.created ?? 0,
        messageId,
        partIndex: found.partIndex,
        partId: found.partId,
        callId: found.callId,
    }
}

/** Bind-time gate for the Strain-1 split: required here, optional on the staged intent. */
export function requireAuthoredKey(op: StagedOperation): AuthoredMutationKey {
    if (!op.authoredKey) {
        throw new MissingAuthoredKeyError(op.seq, op.tool)
    }
    return op.authoredKey
}

/**
 * Stage a validated management operation. Prune/extract-distill primary targets obey
 * per-target last-write-wins; staged compress ranges are deliberately not primary targets.
 */
export function stageOperation(
    state: SessionState,
    draft: StagedOperationDraft,
): StageOperationResult {
    const normalized = normalizeDraft(draft)
    const superseded: SupersededTarget[] = []
    const seq = nextSeq(state)

    for (const callID of primaryTargetsFor(normalized)) {
        superseded.push(...removeSupersededTarget(state, callID))
    }

    rebuildStagedPrimaryTargets(state)
    const operation = { ...normalized, seq } as StagedOperation
    state.stagedOps.push(operation)
    for (const callID of primaryTargetsFor(operation)) {
        state.stagedPrimaryTargets.add(callID)
    }
    state.executeCompletedPendingExit = false
    state.managementActivityGeneration++

    return {
        operation,
        superseded,
        ...stagedTotals(state),
    }
}

/** Clear the whole staged queue, or only one tool's staged operations, then rebuild target gates. */
export function clearStagedOps(state: SessionState, tool?: StagedManagementTool): void {
    if (tool === undefined) {
        state.stagedOps = []
    } else {
        state.stagedOps = state.stagedOps.filter((op) => op.tool !== tool)
    }
    rebuildStagedPrimaryTargets(state)
}

/**
 * Commit the staged queue to the existing management record stores. The messages array is used
 * only to compute the overflow preflight's pre/post-anchor split via
 * findLastTokenizedAssistantIndex; baseline arming is intentionally NOT performed here.
 */
export function applyStagedQueue(
    state: SessionState,
    messages: WithParts[],
    logger: Logger,
): ApplyStagedQueueResult {
    const ops = [...state.stagedOps].sort((a, b) => a.seq - b.seq)
    if (ops.length > 0) {
        state.managementActivityGeneration++
    }
    const anchorIndex = findLastTokenizedAssistantIndex(messages)
    const perOpSummaries: AppliedStagedOperationSummary[] = []
    let totalDelta = 0
    let preAnchorDelta = 0
    let postAnchorDelta = 0
    const priorPhaseHadManagementTool = state.phaseHadManagementTool

    for (let index = 0; index < ops.length; index++) {
        const op = ops[index]
        try {
            totalDelta += op.plannedDelta
            if (isPreAnchorOperation(op, messages, anchorIndex)) {
                preAnchorDelta += op.plannedDelta
            } else {
                postAnchorDelta += op.plannedDelta
            }

            if (op.tool === "prune") {
                for (const callID of op.callIDs) {
                    state.manage.toolIds.add(callID)
                    applyOrigin(state, callID, op.origins.get(callID))
                }
                perOpSummaries.push({
                    seq: op.seq,
                    tool: op.tool,
                    plannedDelta: op.plannedDelta,
                    targetCount: op.callIDs.length,
                    beforeTokens: Math.max(0, op.plannedDelta),
                    afterTokens: 0,
                })
            } else if (op.tool === "extract-distill") {
                state.extractDistillReplacements.set(op.callID, op.replacementText)
                state.manage.toolIds.add(op.callID)
                applyOrigin(state, op.callID, op.origins.get(op.callID))
                perOpSummaries.push({
                    seq: op.seq,
                    tool: op.tool,
                    plannedDelta: op.plannedDelta,
                    targetCount: 1,
                    beforeTokens: op.originalTokens,
                    afterTokens: op.replacementTokens,
                })
            } else {
                const blockId = allocateBlockId(state.compressSummaries)
                const storedSummary = addCompressedBlockHeader(blockId, op.expandedSummary)
                state.compressSummaries = upsertCompressedSummary(
                    state.compressSummaries,
                    blockId,
                    op.anchorMessageId,
                    storedSummary,
                    op.consumedBlockIds,
                )
                for (const callID of op.manageableToolIds) {
                    state.manage.toolIds.add(callID)
                }
                for (const messageId of op.manageableMessageIds) {
                    state.manage.messageIds.add(messageId)
                }
                perOpSummaries.push({
                    seq: op.seq,
                    tool: op.tool,
                    plannedDelta: op.plannedDelta,
                    targetCount: op.manageableMessageIds.length,
                    beforeTokens: op.liveRemoved,
                    afterTokens: op.newSummaryTokens,
                    blockId,
                })
            }

            state.stats.manageTokenCounter += Math.max(0, op.plannedDelta)
        } catch (error) {
            state.stats.totalManageTokens += state.stats.manageTokenCounter
            state.stats.manageTokenCounter = 0
            state.stagedOps = ops.slice(index + 1)
            rebuildStagedPrimaryTargets(state)
            state.lastManagementSucceeded = false
            state.turnHasUnresolvedManagementRetry = true
            state.phaseHadManagementTool = priorPhaseHadManagementTool
            stayOpenManagementPhase(state)
            markPersistPending(state, "staged-queue-partial-failure")

            logger.error("Queue execution failed — partial effects settled", {
                completedPrefix: ops.slice(0, index).map((entry) => entry.seq),
                ambiguousCurrent: op.seq,
                retainedSuffix: state.stagedOps.map((entry) => entry.seq),
                generation: state.managementActivityGeneration,
                persistenceSubmitted: true,
                error,
            })

            void saveSessionState(state, logger).then((saved) => {
                logger.debug("Queue failure snapshot completed", {
                    saved,
                    completedPrefixCount: index,
                    ambiguousCurrent: op.seq,
                    retainedSuffixCount: state.stagedOps.length,
                })
            })

            throw error
        }
    }

    if (ops.length > 0) {
        state.stats.totalManageTokens += state.stats.manageTokenCounter
        state.stats.manageTokenCounter = 0
        state.phaseHadManagementTool = true
        state.turnHasUnresolvedManagementRetry = false
    }

    clearStagedOps(state)
    logger.debug("Queue executed", {
        count: ops.length,
        plannedTokens: totalDelta,
        preAnchorDelta,
        postAnchorDelta,
    })

    return {
        opCount: ops.length,
        totalDelta,
        preAnchorDelta,
        postAnchorDelta,
        perOpSummaries,
    }
}

export function stagedTotals(state: SessionState): { opCount: number; plannedTotal: number } {
    return {
        opCount: state.stagedOps.length,
        plannedTotal: state.stagedOps.reduce((sum, op) => sum + op.plannedDelta, 0),
    }
}

function normalizeDraft(draft: StagedOperationDraft): StagedOperationDraft {
    if (draft.tool !== "prune") {
        return draft
    }
    const callIDs = [...new Set(draft.callIDs)]
    if (callIDs.length === 0) {
        throw new Error("Cannot stage a prune operation with no call IDs")
    }
    return { ...draft, callIDs }
}

function nextSeq(state: SessionState): number {
    return state.stagedOps.reduce((max, op) => Math.max(max, op.seq), 0) + 1
}

function primaryTargetsFor(op: StagedOperation | StagedOperationDraft): string[] {
    if (op.tool === "prune") {
        return op.callIDs
    }
    if (op.tool === "extract-distill") {
        return [op.callID]
    }
    return []
}

function removeSupersededTarget(state: SessionState, callID: string): SupersededTarget[] {
    const superseded: SupersededTarget[] = []
    const remaining: StagedOperation[] = []

    for (const op of state.stagedOps) {
        if (op.tool === "prune" && op.callIDs.includes(callID)) {
            const nextCallIDs = op.callIDs.filter((id) => id !== callID)
            const removedOperation = nextCallIDs.length === 0
            superseded.push({ callID, tool: op.tool, seq: op.seq, removedOperation })
            if (!removedOperation) {
                remaining.push({ ...op, callIDs: nextCallIDs })
            }
            continue
        }

        if (op.tool === "extract-distill" && op.callID === callID) {
            superseded.push({ callID, tool: op.tool, seq: op.seq, removedOperation: true })
            continue
        }

        remaining.push(op)
    }

    state.stagedOps = remaining
    return superseded
}

function rebuildStagedPrimaryTargets(state: SessionState): void {
    state.stagedPrimaryTargets.clear()
    for (const op of state.stagedOps) {
        for (const callID of primaryTargetsFor(op)) {
            state.stagedPrimaryTargets.add(callID)
        }
    }
}

function applyOrigin(state: SessionState, callID: string, origin: ManageOrigin | undefined): void {
    if (origin) {
        state.manage.origins.set(callID, origin)
    }
}

function isPreAnchorOperation(
    op: StagedOperation,
    messages: WithParts[],
    anchorIndex: number,
): boolean {
    if (anchorIndex < 0) {
        return false
    }
    const indexes = targetMessageIndexes(op, messages)
    return indexes.length > 0 && indexes.every((index) => index <= anchorIndex)
}

function targetMessageIndexes(op: StagedOperation, messages: WithParts[]): number[] {
    if (op.tool === "prune") {
        return toolMessageIndexes(op.callIDs, messages)
    }
    if (op.tool === "extract-distill") {
        return toolMessageIndexes([op.callID], messages)
    }

    const messageIds = op.manageableMessageIds.length > 0
        ? op.manageableMessageIds
        : [op.anchorMessageId]
    const indexes = messageIndexes(messageIds, messages)
    if (indexes.length > 0) {
        return indexes
    }
    return toolMessageIndexes(op.manageableToolIds, messages)
}

function toolMessageIndexes(callIDs: string[], messages: WithParts[]): number[] {
    const targets = new Set(callIDs)
    const indexes: number[] = []
    for (let index = 0; index < messages.length; index++) {
        const parts = messages[index]?.parts ?? []
        if (parts.some((part: any) => part.type === "tool" && targets.has(part.callID))) {
            indexes.push(index)
        }
    }
    return indexes
}

function messageIndexes(messageIds: string[], messages: WithParts[]): number[] {
    const targets = new Set(messageIds)
    const indexes: number[] = []
    for (let index = 0; index < messages.length; index++) {
        if (targets.has(messages[index]?.info.id)) {
            indexes.push(index)
        }
    }
    return indexes
}
