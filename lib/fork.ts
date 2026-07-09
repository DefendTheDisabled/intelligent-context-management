import type { Logger } from "./logger"
import type { PersistedSessionState } from "./state/persistence"
import {
    loadSessionState,
    PERSISTED_VERSION,
    savePersistedSessionState,
    snapshotPersistedSessionState,
} from "./state/persistence"
import type { SessionState, WithParts } from "./state/types"

export interface SessionForkInfo {
    sourceSessionID: string
    targetSessionID: string
    forkPoint?: string
    messageIDMap: Record<string, string>
    partIDMap: Record<string, string>
    copiedCallIDs: string[]
}

export interface ForkVerificationResult {
    hard: string[]
    soft: string[]
}

export function createSessionForkedHandler(
    client: any,
    sessions: Map<string, SessionState>,
    logger: Logger,
) {
    return async (input: SessionForkInfo): Promise<void> => {
        const slog = logger.forSession(input.targetSessionID)
        const source = await snapshotSourceState(input.sourceSessionID, sessions, logger.forSession(input.sourceSessionID))
        if (!source) {
            slog.info("Skipping ICM fork migration; source state not found", {
                sourceSessionID: input.sourceSessionID,
                targetSessionID: input.targetSessionID,
            })
            return
        }

        const targetMessages = await loadTargetMessages(client, input.targetSessionID, slog)
        if (!targetMessages) {
            slog.warn("Skipping ICM fork migration; target messages unavailable for verification", {
                sourceSessionID: input.sourceSessionID,
                targetSessionID: input.targetSessionID,
            })
            return
        }

        const remapped = remapForkedState(source, input, targetMessages)
        const verification = verifyRemappedState(remapped, input, targetMessages)
        if (verification.hard.length > 0) {
            slog.warn("Skipping ICM fork migration; remapped state failed verification", {
                sourceSessionID: input.sourceSessionID,
                targetSessionID: input.targetSessionID,
                errors: verification.hard,
            })
            return
        }
        if (verification.soft.length > 0) {
            slog.warn("ICM fork migration soft verification warnings", {
                sourceSessionID: input.sourceSessionID,
                targetSessionID: input.targetSessionID,
                warnings: verification.soft,
            })
        }

        const ok = await savePersistedSessionState(input.targetSessionID, remapped, slog, {
            backupExisting: true,
        })
        if (!ok) return
        slog.info("Migrated ICM state for forked session", {
            sourceSessionID: input.sourceSessionID,
            targetSessionID: input.targetSessionID,
            messageCount: Object.keys(input.messageIDMap).length,
            copiedCallCount: input.copiedCallIDs.length,
        })
    }
}

export async function snapshotSourceState(
    sourceSessionID: string,
    sessions: Map<string, SessionState>,
    logger: Logger,
): Promise<PersistedSessionState | null> {
    const live = sessions.get(sourceSessionID)
    if (live) return snapshotPersistedSessionState(live)
    return loadSessionState(sourceSessionID, logger)
}

export function remapForkedState(
    source: PersistedSessionState,
    input: SessionForkInfo,
    targetMessages: WithParts[],
): PersistedSessionState {
    const copiedCallIDs = new Set(input.copiedCallIDs)
    const targetCreatedAt = new Map(targetMessages.map((msg) => [msg.info.id, msg.info.time?.created]))
    const postManagementBaseline = source.contextAwareness?.postManagementBaseline?.active
        ? remapPostManagementBaseline(source.contextAwareness.postManagementBaseline, input, targetCreatedAt)
        : undefined

    return {
        manage: {
            toolIds: unique((source.manage.toolIds ?? []).filter((id) => copiedCallIDs.has(id))),
            messageIds: uniqueMap(source.manage.messageIds ?? [], input.messageIDMap),
            origins: remapOrigins(source.manage.origins ?? {}, input, copiedCallIDs),
        },
        compressSummaries: (source.compressSummaries ?? [])
            .map((summary) => {
                const anchorMessageId = input.messageIDMap[summary.anchorMessageId]
                if (!anchorMessageId) return undefined
                return { ...summary, anchorMessageId }
            })
            .filter((summary): summary is NonNullable<typeof summary> => summary !== undefined),
        extractDistillReplacements: filterRecordByKeys(source.extractDistillReplacements ?? {}, copiedCallIDs),
        overflowWithheldCallIds: unique((source.overflowWithheldCallIds ?? []).filter((id) => copiedCallIDs.has(id))),
        overflowWithheldOutputs: filterRecordByKeys(source.overflowWithheldOutputs ?? {}, copiedCallIDs),
        stats: { ...source.stats },
        contextAwareness: source.contextAwareness
            ? {
                  usableCapacity: source.contextAwareness.usableCapacity,
                  activated: source.contextAwareness.activated,
                  criticalActive: source.contextAwareness.criticalActive,
                  managementPhaseActive: false,
                  managementCycleCount: source.contextAwareness.managementCycleCount,
                  lastManagementTimestamp: source.contextAwareness.lastManagementTimestamp,
                  ...(postManagementBaseline ? { postManagementBaseline } : {}),
              }
            : undefined,
        isSubAgent: false,
        checkpointEpoch: source.checkpointEpoch,
        resetCount: source.resetCount,
        capacityManagementOccurred: source.capacityManagementOccurred,
        initManagementUsedThisEpoch: source.initManagementUsedThisEpoch,
        resetNoticeShown: source.resetNoticeShown,
        persistedVersion: PERSISTED_VERSION,
        lastUpdated: new Date().toISOString(),
    }
}

export function verifyRemappedState(
    state: PersistedSessionState,
    input: SessionForkInfo,
    targetMessages: WithParts[],
): ForkVerificationResult {
    const hard: string[] = []
    const soft: string[] = []
    const targetMessageIDs = new Set(targetMessages.map((msg) => msg.info.id))
    const targetCreatedAt = new Map(targetMessages.map((msg) => [msg.info.id, msg.info.time?.created]))
    const targetCallIDs = collectCallIDs(targetMessages)
    const sourceMessageIDs = new Set(Object.keys(input.messageIDMap))
    const copiedCallIDs = new Set(input.copiedCallIDs)

    checkUnique("manage.messageIds", state.manage.messageIds, hard)
    checkUnique("manage.toolIds", state.manage.toolIds, hard)
    checkUnique("overflowWithheldCallIds", state.overflowWithheldCallIds ?? [], hard)
    checkMessageIDs("manage.messageIds", state.manage.messageIds, targetMessageIDs, sourceMessageIDs, hard)
    checkMessageIDs(
        "compressSummaries.anchorMessageId",
        state.compressSummaries.map((summary) => summary.anchorMessageId),
        targetMessageIDs,
        sourceMessageIDs,
        hard,
    )
    checkMessageIDs(
        "manage.origins.originMessageId",
        Object.values(state.manage.origins ?? {}).map((origin) => origin.originMessageId),
        targetMessageIDs,
        sourceMessageIDs,
        hard,
    )
    if (state.contextAwareness?.postManagementBaseline?.active) {
        const baseline = state.contextAwareness.postManagementBaseline
        checkMessageIDs(
            "contextAwareness.postManagementBaseline.anchorMessageId",
            [baseline.anchorMessageId],
            targetMessageIDs,
            sourceMessageIDs,
            hard,
        )
        if (targetCreatedAt.get(baseline.anchorMessageId) !== baseline.anchorCreatedAt) {
            hard.push("contextAwareness.postManagementBaseline.anchorCreatedAt does not match target message")
        }
    }

    checkCallIDs("manage.toolIds", state.manage.toolIds, copiedCallIDs, targetCallIDs, hard)
    checkCallIDs("manage.origins", Object.keys(state.manage.origins ?? {}), copiedCallIDs, targetCallIDs, hard)
    checkCallIDs(
        "extractDistillReplacements",
        Object.keys(state.extractDistillReplacements ?? {}),
        copiedCallIDs,
        targetCallIDs,
        hard,
    )
    checkCallIDs("overflowWithheldCallIds", state.overflowWithheldCallIds ?? [], copiedCallIDs, targetCallIDs, hard)
    checkCallIDs(
        "overflowWithheldOutputs",
        Object.keys(state.overflowWithheldOutputs ?? {}),
        copiedCallIDs,
        targetCallIDs,
        hard,
    )

    for (const summary of state.compressSummaries) {
        for (const sourceID of sourceMessageIDs) {
            if (summary.summary.includes(sourceID)) soft.push("source message ID appears in compress summary prose")
        }
    }
    for (const text of Object.values(state.extractDistillReplacements ?? {})) {
        for (const sourceID of sourceMessageIDs) {
            if (text.includes(sourceID)) soft.push("source message ID appears in extract/distill replacement text")
        }
    }

    return { hard, soft: unique(soft) }
}

async function loadTargetMessages(client: any, sessionID: string, logger: Logger): Promise<WithParts[] | null> {
    try {
        const response = await client.session.messages({ path: { id: sessionID } })
        return (response.data || response) as WithParts[]
    } catch (error: any) {
        logger.warn("Failed to load target fork messages", { sessionID, error: error?.message })
        return null
    }
}

function remapOrigins(
    origins: PersistedSessionState["manage"]["origins"],
    input: SessionForkInfo,
    copiedCallIDs: Set<string>,
) {
    const result: PersistedSessionState["manage"]["origins"] = {}
    for (const entry of Object.entries(origins ?? {})) {
        const callID = entry[0]
        const origin = entry[1]
        const originMessageId = input.messageIDMap[origin.originMessageId]
        if (!copiedCallIDs.has(callID) || !originMessageId) continue
        result[callID] = { ...origin, originMessageId }
    }
    return result
}

function remapPostManagementBaseline(
    baseline: NonNullable<NonNullable<PersistedSessionState["contextAwareness"]>["postManagementBaseline"]>,
    input: SessionForkInfo,
    targetCreatedAt: Map<string, number | undefined>,
) {
    const anchorMessageId = input.messageIDMap[baseline.anchorMessageId]
    if (!anchorMessageId) return
    const anchorCreatedAt = targetCreatedAt.get(anchorMessageId)
    if (anchorCreatedAt === undefined) return
    return { ...baseline, anchorMessageId, anchorCreatedAt }
}

function filterRecordByKeys<T>(record: Record<string, T>, keep: Set<string>): Record<string, T> {
    return Object.fromEntries(Object.entries(record).filter((entry) => keep.has(entry[0])))
}

function unique<T>(items: T[]): T[] {
    return [...new Set(items)]
}

function uniqueMap(items: string[], map: Record<string, string>): string[] {
    return unique(items.map((item) => map[item]).filter((item): item is string => typeof item === "string"))
}

function collectCallIDs(messages: WithParts[]): Set<string> {
    const result = new Set<string>()
    for (const msg of messages) {
        for (const part of msg.parts ?? []) {
            if ("callID" in part && typeof part.callID === "string") result.add(part.callID)
        }
    }
    return result
}

function checkUnique(field: string, values: string[], hard: string[]): void {
    if (new Set(values).size !== values.length) hard.push(`${field} contains duplicate IDs`)
}

function checkMessageIDs(
    field: string,
    values: string[],
    targetMessageIDs: Set<string>,
    sourceMessageIDs: Set<string>,
    hard: string[],
): void {
    for (const value of values) {
        if (sourceMessageIDs.has(value)) hard.push(`${field} contains source message ID ${value}`)
        if (!targetMessageIDs.has(value)) hard.push(`${field} contains non-target message ID ${value}`)
    }
}

function checkCallIDs(
    field: string,
    values: string[],
    copiedCallIDs: Set<string>,
    targetCallIDs: Set<string>,
    hard: string[],
): void {
    for (const value of values) {
        if (!copiedCallIDs.has(value)) hard.push(`${field} contains non-copied callID ${value}`)
        if (!targetCallIDs.has(value)) hard.push(`${field} contains callID absent from target fork ${value}`)
    }
}
