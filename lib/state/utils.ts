import type { SessionState, WithParts } from "./types"
import { isMessageCompacted } from "../shared-utils"

export async function isSubAgentSession(client: any, sessionID: string): Promise<boolean> {
    try {
        const result = await client.session.get({ path: { id: sessionID } })
        return !!result.data?.parentID
    } catch (error: any) {
        return false
    }
}

export function findLastCompactionTimestamp(messages: WithParts[]): number {
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (msg.info.role === "assistant" && msg.info.summary === true) {
            return msg.info.time.created
        }
    }
    return 0
}

export function countTurns(state: SessionState, messages: WithParts[]): number {
    let turnCount = 0
    for (const msg of messages) {
        if (isMessageCompacted(state, msg)) {
            continue
        }
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        for (const part of parts) {
            if (part.type === "step-start") {
                turnCount++
            }
        }
    }
    return turnCount
}

export function resetOnCompaction(state: SessionState): void {
    // Reset pruning state (messages renumbered after compaction)
    state.toolParameters.clear()
    state.prune.toolIds = new Set<string>()
    state.prune.messageIds = new Set<string>()
    state.prune.origins = new Map()
    state.compressSummaries = []
    state.toolIdList = []
    state.prunableIdMap = []
    state.messageRefs = { byRawId: new Map(), byRef: new Map(), nextRef: 0 }
    state.nudgeCounter = 0
    state.lastManagementSucceeded = false
    state.lastStepHadManagementTool = false
    state.stepsSinceManagement = 0
    state.cooldownPending = false
    state.lastUserMessageId = null
    state.turnHadSuccessfulManagement = false
    state.turnBoundaryExit = false

    // DO NOT RESET:
    // - state.contextAwareness.activated            (survives compaction — key invariant)
    // - state.contextAwareness.managementCycleCount (compaction doesn't reset refinement level)
    // - state.modelContextLimit                     (still valid)
    // - state.sessionId                             (still valid)

    // Re-arm warnings (compaction drops usage, warnings should re-fire if usage rises)
    state.contextAwareness.advisoryShown = false
    state.contextAwareness.criticalShown = false
    state.contextAwareness.criticalActive = false // Usage dropped — not in critical
    state.contextAwareness.managementPhaseActive = false // Sticky entry requires explicit reset
    state.contextAwareness.managementPhaseShown = false
    state.contextAwareness.phase3Active = false
    state.contextAwareness.performanceCapTriggered = false
    state.contextAwareness.performanceCapShown = false
}
