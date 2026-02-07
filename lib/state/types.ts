import { Message, Part } from "@opencode-ai/sdk/v2"

export interface WithParts {
    info: Message
    parts: Part[]
}

export type ToolStatus = "pending" | "running" | "completed" | "error"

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
    anchorMessageId: string
    summary: string
}

export interface Prune {
    toolIds: Set<string>
    messageIds: Set<string>
}

export interface ContextAwareness {
    lastTokenCount: number | null
    lastUsagePct: number | null
    advisoryShown: boolean
    usableCapacity: number | null
}

export interface SessionState {
    sessionId: string | null
    isSubAgent: boolean
    prune: Prune
    compressSummaries: CompressSummary[]
    stats: SessionStats
    toolParameters: Map<string, ToolParameterEntry>
    toolIdList: string[]
    nudgeCounter: number
    lastToolPrune: boolean
    lastCompaction: number
    currentTurn: number
    variant: string | undefined
    modelContextLimit: number | undefined
    contextAwareness: ContextAwareness
}
