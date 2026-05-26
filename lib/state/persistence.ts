/**
 * State persistence module for ICM plugin.
 * Persists pruned tool IDs across sessions so they survive OpenCode restarts.
 * Storage location: ~/.local/share/opencode/storage/plugin/icm/{sessionId}.json
 * Migration: falls back to legacy dcp/ directory for existing sessions.
 */

import * as fs from "fs/promises"
import { existsSync } from "fs"
import { homedir } from "os"
import { join } from "path"
import type { SessionState, SessionStats, CompressSummary } from "./types"
import type { Logger } from "../logger"

/** Prune state as stored on disk (arrays for JSON compatibility) */
export interface PersistedPrune {
    toolIds: string[]
    messageIds: string[]
    origins?: Record<string, { source: string; originMessageId: string }>
}

export interface PersistedContextAwareness {
    usableCapacity: number | null
    activated: boolean
    criticalActive: boolean
    managementPhaseActive: boolean
    managementCycleCount?: number
    lastManagementTimestamp?: number | null
}

export interface PersistedSessionState {
    sessionName?: string
    prune: PersistedPrune
    compressSummaries: CompressSummary[]
    stats: SessionStats
    contextAwareness?: PersistedContextAwareness
    messageRefs?: {
        byRawId: Record<string, string>
        byRef: Record<string, string>
        nextRef: number
    }
    /** Whether this session is a subagent session (has parentID) */
    isSubAgent?: boolean
    /** Cached agent name for enablement checks on compaction-restart recovery */
    agentName?: string
    // === ICM v2.0 persisted fields ===
    /** Monotonic checkpoint counter (session lifetime, survives compaction) */
    checkpointEpoch?: number
    /** Session-lifetime reset counter (survives compaction) */
    resetCount?: number
    /** Tokens accumulated since last checkpoint/capacity-management */
    accumulationCounter?: number
    /** True after first capacity-triggered management in mode-optimize */
    capacityManagementOccurred?: boolean
    lastUpdated: string
}

const STORAGE_BASE = join(
    process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
    "opencode",
    "storage",
    "plugin",
)
const STORAGE_DIR = join(STORAGE_BASE, "icm")
// Migration fallback: legacy DCP storage directory for existing sessions
const LEGACY_STORAGE_DIR = join(STORAGE_BASE, "dcp")

async function ensureStorageDir(): Promise<void> {
    if (!existsSync(STORAGE_DIR)) {
        await fs.mkdir(STORAGE_DIR, { recursive: true })
    }
}

function getSessionFilePath(sessionId: string): string {
    return join(STORAGE_DIR, `${sessionId}.json`)
}

function getLegacySessionFilePath(sessionId: string): string {
    return join(LEGACY_STORAGE_DIR, `${sessionId}.json`)
}

export async function saveSessionState(
    sessionState: SessionState,
    logger: Logger,
    sessionName?: string,
): Promise<void> {
    try {
        if (!sessionState.sessionId) {
            return
        }

        await ensureStorageDir()

        const state: PersistedSessionState = {
            sessionName: sessionName,
            isSubAgent: sessionState.isSubAgent,
            agentName: sessionState.agentName,
            prune: {
                toolIds: [...sessionState.prune.toolIds],
                messageIds: [...sessionState.prune.messageIds],
                origins: Object.fromEntries(sessionState.prune.origins),
            },
            compressSummaries: sessionState.compressSummaries,
            stats: sessionState.stats,
            contextAwareness: {
                usableCapacity: sessionState.contextAwareness.usableCapacity,
                activated: sessionState.contextAwareness.activated,
                criticalActive: sessionState.contextAwareness.criticalActive,
                managementPhaseActive: sessionState.contextAwareness.managementPhaseActive, // Written but NOT restored — see state.ts for rationale
                managementCycleCount: sessionState.contextAwareness.managementCycleCount,
                lastManagementTimestamp: sessionState.contextAwareness.lastManagementTimestamp,
            },
            messageRefs: {
                byRawId: Object.fromEntries(sessionState.messageRefs.byRawId),
                byRef: Object.fromEntries(sessionState.messageRefs.byRef),
                nextRef: sessionState.messageRefs.nextRef,
            },
            // ICM v2.0 persisted fields
            checkpointEpoch: sessionState.checkpointEpoch,
            resetCount: sessionState.resetCount,
            accumulationCounter: sessionState.accumulationCounter,
            capacityManagementOccurred: sessionState.capacityManagementOccurred,
            lastUpdated: new Date().toISOString(),
        }

        const filePath = getSessionFilePath(sessionState.sessionId)
        const content = JSON.stringify(state, null, 2)
        await fs.writeFile(filePath, content, "utf-8")

        logger.info("Saved session state to disk", {
            sessionId: sessionState.sessionId,
            totalTokensSaved: state.stats.totalPruneTokens,
        })
    } catch (error: any) {
        logger.error("Failed to save session state", {
            sessionId: sessionState.sessionId,
            error: error?.message,
        })
    }
}

export async function loadSessionState(
    sessionId: string,
    logger: Logger,
): Promise<PersistedSessionState | null> {
    try {
        let filePath = getSessionFilePath(sessionId)

        // Migration fallback: check legacy dcp/ directory if not found in icm/
        if (!existsSync(filePath)) {
            const legacyPath = getLegacySessionFilePath(sessionId)
            if (existsSync(legacyPath)) {
                filePath = legacyPath
            } else {
                return null
            }
        }

        const content = await fs.readFile(filePath, "utf-8")
        const state = JSON.parse(content) as PersistedSessionState

        if (!state || !state.prune || !Array.isArray(state.prune.toolIds) || !state.stats) {
            logger.warn("Invalid session state file, ignoring", {
                sessionId: sessionId,
            })
            return null
        }

        if (Array.isArray(state.compressSummaries)) {
            const validSummaries = state.compressSummaries.filter(
                (s): s is CompressSummary =>
                    s !== null &&
                    typeof s === "object" &&
                    typeof s.anchorMessageId === "string" &&
                    typeof s.summary === "string",
            )
            if (validSummaries.length !== state.compressSummaries.length) {
                logger.warn("Filtered out malformed compressSummaries entries", {
                    sessionId: sessionId,
                    original: state.compressSummaries.length,
                    valid: validSummaries.length,
                })
            }
            state.compressSummaries = validSummaries
        } else {
            state.compressSummaries = []
        }

        // Backward-compat: auto-assign blockIds to legacy summaries
        let nextBlockId = 1
        for (const summary of state.compressSummaries) {
            if (typeof (summary as any).blockId !== "number") {
                ;(summary as any).blockId = nextBlockId
            }
            if ((summary as any).blockId >= nextBlockId) {
                nextBlockId = (summary as any).blockId + 1
            }
        }

        logger.info("Loaded session state from disk", {
            sessionId: sessionId,
        })

        return state
    } catch (error: any) {
        logger.warn("Failed to load session state", {
            sessionId: sessionId,
            error: error?.message,
        })
        return null
    }
}

export interface AggregatedStats {
    totalTokens: number
    totalTools: number
    totalMessages: number
    sessionCount: number
}

export async function loadAllSessionStats(logger: Logger): Promise<AggregatedStats> {
    const result: AggregatedStats = {
        totalTokens: 0,
        totalTools: 0,
        totalMessages: 0,
        sessionCount: 0,
    }

    // Scan both ICM and legacy DCP storage directories
    const dirsToScan = [STORAGE_DIR, LEGACY_STORAGE_DIR]
    const seenFiles = new Set<string>()

    try {
        for (const dir of dirsToScan) {
            if (!existsSync(dir)) {
                continue
            }

            const files = await fs.readdir(dir)
            const jsonFiles = files.filter((f) => f.endsWith(".json"))

            for (const file of jsonFiles) {
                if (seenFiles.has(file)) continue // Avoid double-counting migrated sessions
                seenFiles.add(file)

                try {
                    const filePath = join(dir, file)
                    const content = await fs.readFile(filePath, "utf-8")
                    const state = JSON.parse(content) as PersistedSessionState

                    if (state?.stats?.totalPruneTokens && state?.prune?.toolIds) {
                        result.totalTokens += state.stats.totalPruneTokens
                        result.totalTools += state.prune.toolIds.length
                        result.totalMessages += state.prune.messageIds?.length || 0
                        result.sessionCount++
                    }
                } catch {
                    // Skip invalid files
                }
            }
        }

        logger.debug("Loaded all-time stats", result)
    } catch (error: any) {
        logger.warn("Failed to load all-time stats", { error: error?.message })
    }

    return result
}
