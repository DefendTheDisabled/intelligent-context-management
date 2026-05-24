import { Message, Part } from "@opencode-ai/sdk/v2"

export interface WithParts {
    info: Message
    parts: Part[]
}

export type ToolStatus = "pending" | "running" | "completed" | "error"

export type ManagementMode =
    | "cyclic"
    | "active"

export interface ToolParameterEntry {
    tool: string
    parameters: any
    status?: ToolStatus
    error?: string
    turn: number
    tokenCount?: number
}

export interface SessionStats {
    pruneTokenCounter: number
    totalPruneTokens: number
}

export interface CompressSummary {
    blockId: number
    anchorMessageId: string
    summary: string
}

export interface MessageIdState {
    byRawId: Map<string, string>
    byRef: Map<string, string>
    nextRef: number
}

export type PruneOriginSource = "prune" | "distill" | "sweep" | "deduplication" | "supersedeWrites" | "purgeErrors"

export interface PruneOrigin {
    source: PruneOriginSource
    originMessageId: string
}

export interface Prune {
    toolIds: Set<string>
    messageIds: Set<string>
    origins: Map<string, PruneOrigin>
}

export interface ContextAwareness {
    lastTokenCount: number | null
    lastUsagePct: number | null
    activated: boolean
    criticalActive: boolean
    managementPhaseActive: boolean
    advisoryShown: boolean
    managementPhaseShown: boolean
    criticalShown: boolean
    performanceCapTriggered: boolean
    performanceCapShown: boolean
    usableCapacity: number | null
    managementCycleCount: number
    phase3Active: boolean
}

export interface SessionState {
    sessionId: string | null
    isSubAgent: boolean
    /** Cached agent name from chat.message hook — used for enablement checks */
    agentName: string | undefined
    prune: Prune
    compressSummaries: CompressSummary[]
    stats: SessionStats
    toolParameters: Map<string, ToolParameterEntry>
    toolIdList: string[]
    /** Maps dense display IDs (1-indexed) to callIDs. prunableIdMap[0] = callID for display ID 1. */
    prunableIdMap: string[]
    messageRefs: MessageIdState
    nudgeCounter: number
    lastManagementSucceeded: boolean
    lastStepHadManagementTool: boolean
    stepsSinceManagement: number
    cooldownPending: boolean
    /** ID of last user message seen — for turn boundary detection */
    lastUserMessageId: string | null
    /** Whether current turn has had at least one successful ICM tool operation */
    turnHadSuccessfulManagement: boolean
    /** Transient signal: turn boundary detected with successful management — consumed by hysteresis */
    turnBoundaryExit: boolean
    lastCompaction: number
    currentTurn: number
    variant: string | undefined
    modelContextLimit: number | undefined
    contextAwareness: ContextAwareness
}
