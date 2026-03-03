import type { SessionState, ToolParameterEntry, WithParts, PruneOrigin } from "./types"
import type { Logger } from "../logger"
import { loadSessionState, saveSessionState } from "./persistence"
import {
    isSubAgentSession,
    findLastCompactionTimestamp,
    countTurns,
    resetOnCompaction,
} from "./utils"
import { getLastUserMessage } from "../shared-utils"

export const checkSession = async (
    client: any,
    state: SessionState,
    logger: Logger,
    messages: WithParts[],
): Promise<void> => {
    const lastUserMessage = getLastUserMessage(messages)
    if (!lastUserMessage) {
        return
    }

    const lastSessionId = lastUserMessage.info.sessionID

    if (state.sessionId === null || state.sessionId !== lastSessionId) {
        logger.info(`Session changed: ${state.sessionId} -> ${lastSessionId}`)
        try {
            await ensureSessionInitialized(client, state, lastSessionId, logger, messages)
        } catch (err: any) {
            logger.error("Failed to initialize session state", { error: err.message })
        }
    }

    const lastCompactionTimestamp = findLastCompactionTimestamp(messages)
    if (lastCompactionTimestamp > state.lastCompaction) {
        state.lastCompaction = lastCompactionTimestamp
        resetOnCompaction(state)
        logger.info("Detected compaction - reset stale state", {
            timestamp: lastCompactionTimestamp,
        })
        // Persist the reset state to prevent stale pre-compaction state from loading on restart
        saveSessionState(state, logger).catch((err) =>
            logger.error("Failed to persist reset state", { error: err.message }),
        )
    }

    state.currentTurn = countTurns(state, messages)
}

export function createSessionState(): SessionState {
    return {
        sessionId: null,
        isSubAgent: false,
        prune: {
            toolIds: new Set<string>(),
            messageIds: new Set<string>(),
            origins: new Map(),
        },
        compressSummaries: [],
        stats: {
            pruneTokenCounter: 0,
            totalPruneTokens: 0,
        },
        toolParameters: new Map<string, ToolParameterEntry>(),
        toolIdList: [],
        prunableIdMap: [],
        messageRefs: { byRawId: new Map(), byRef: new Map(), nextRef: 0 },
        nudgeCounter: 0,
        lastManagementSucceeded: false,
        lastStepHadManagementTool: false,
        stepsSinceManagement: 0,
        cooldownPending: false,
        lastUserMessageId: null,
        turnHadSuccessfulManagement: false,
        turnBoundaryExit: false,
        lastCompaction: 0,
        currentTurn: 0,
        variant: undefined,
        modelContextLimit: undefined,
        contextAwareness: {
            lastTokenCount: null,
            lastUsagePct: null,
            activated: false,
            criticalActive: false,
            managementPhaseActive: false,
            advisoryShown: false,
            managementPhaseShown: false,
            criticalShown: false,
            performanceCapTriggered: false,
            performanceCapShown: false,
            usableCapacity: null,
            managementCycleCount: 0,
            phase3Active: false,
        },
    }
}

export function resetSessionState(state: SessionState): void {
    state.sessionId = null
    state.isSubAgent = false
    state.prune = {
        toolIds: new Set<string>(),
        messageIds: new Set<string>(),
        origins: new Map(),
    }
    state.compressSummaries = []
    state.stats = {
        pruneTokenCounter: 0,
        totalPruneTokens: 0,
    }
    state.toolParameters.clear()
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
    state.lastCompaction = 0
    state.currentTurn = 0
    state.variant = undefined
    state.modelContextLimit = undefined
    state.contextAwareness = {
        lastTokenCount: null,
        lastUsagePct: null,
        activated: false,
        criticalActive: false,
        managementPhaseActive: false,
        advisoryShown: false,
        managementPhaseShown: false,
        criticalShown: false,
        performanceCapTriggered: false,
        performanceCapShown: false,
        usableCapacity: null,
        managementCycleCount: 0,
        phase3Active: false,
    }
}

export async function ensureSessionInitialized(
    client: any,
    state: SessionState,
    sessionId: string,
    logger: Logger,
    messages: WithParts[],
): Promise<void> {
    if (state.sessionId === sessionId) {
        return
    }

    logger.info("session ID = " + sessionId)
    logger.info("Initializing session state", { sessionId: sessionId })

    resetSessionState(state)
    state.sessionId = sessionId

    const isSubAgent = await isSubAgentSession(client, sessionId)
    state.isSubAgent = isSubAgent
    logger.info("isSubAgent = " + isSubAgent)

    state.lastCompaction = findLastCompactionTimestamp(messages)
    state.currentTurn = countTurns(state, messages)

    const persisted = await loadSessionState(sessionId, logger)
    if (persisted === null) {
        return
    }

    state.prune = {
        toolIds: new Set(persisted.prune.toolIds || []),
        messageIds: new Set(persisted.prune.messageIds || []),
        origins: new Map(Object.entries(persisted.prune?.origins ?? {})) as Map<string, PruneOrigin>,
    }
    state.compressSummaries = persisted.compressSummaries || []
    state.stats = {
        pruneTokenCounter: persisted.stats?.pruneTokenCounter || 0,
        totalPruneTokens: persisted.stats?.totalPruneTokens || 0,
    }
    if (persisted.contextAwareness?.usableCapacity != null) {
        state.contextAwareness.usableCapacity = persisted.contextAwareness.usableCapacity
    }
    if (persisted.contextAwareness?.activated === true) {
        state.contextAwareness.activated = true
    }
    if (persisted.contextAwareness?.criticalActive === true) {
        state.contextAwareness.criticalActive = true
    }
    // managementPhaseActive intentionally NOT restored from persistence.
    // Its companion fields (stepsSinceManagement, cooldownPending, lastStepHadManagementTool)
    // are not persisted, so restoring only the active flag creates an inconsistent state machine.
    // The phase will correctly re-enter via updateContextUsage() when thresholdPct >= 90%.
    if (persisted.contextAwareness?.managementCycleCount != null) {
        state.contextAwareness.managementCycleCount = persisted.contextAwareness.managementCycleCount
    }
    if (persisted.contextAwareness?.performanceCapTriggered === true) {
        state.contextAwareness.performanceCapTriggered = true
    }

    if (persisted.messageRefs) {
        state.messageRefs = {
            byRawId: new Map(Object.entries(persisted.messageRefs.byRawId || {})),
            byRef: new Map(Object.entries(persisted.messageRefs.byRef || {})),
            nextRef: persisted.messageRefs.nextRef ?? 0,
        }
    }
}
