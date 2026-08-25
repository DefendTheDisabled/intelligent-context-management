import type { Logger } from "./logger"
import type { PersistedSessionState } from "./state/persistence"
import {
    loadSessionState,
    PERSISTED_VERSION,
    savePersistedSessionState,
    snapshotPersistedSessionState,
} from "./state/persistence"
import { sealLegacyRecord } from "./state/compress-journal"
import { computeForkMappingFingerprint } from "./state/fingerprints"
import type {
    CompressJournal,
    ForkLineageHop,
    LegacyCompressRecord,
    SessionState,
    ToolRevisionJournal,
    WithParts,
} from "./state/types"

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
        const verification = verifyRemappedState(remapped, input, targetMessages, source)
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

    const compressSummaries = (source.compressSummaries ?? [])
        .map((summary) => {
            const anchorMessageId = input.messageIDMap[summary.anchorMessageId]
            if (!anchorMessageId) return undefined
            return { ...summary, anchorMessageId }
        })
        .filter((summary): summary is NonNullable<typeof summary> => summary !== undefined)

    // v4 (§4.11/§4.12). These four fields are the reason a fork cannot simply stamp the
    // current PERSISTED_VERSION over a v3-shaped literal: §4.12 reads a v4 file carrying an
    // empty journal AND an empty floor as authoritatively empty and NEVER remigrates it from
    // the flat fields, so a target written without them loses every block and the whole omit
    // floor permanently, and silently. Legacy records fork here; an exact record does not —
    // `verifyRemappedState` fails the whole fork closed on one (see `forkedCompressJournal`).
    const legacyCompressedMessageIds = uniqueMap(source.legacyCompressedMessageIds ?? [], input.messageIDMap)
    const compressJournal = forkedCompressJournal(source.compressJournal ?? [], input, legacyCompressedMessageIds)

    return {
        manage: {
            toolIds: unique((source.manage.toolIds ?? []).filter((id) => copiedCallIDs.has(id))),
            messageIds: uniqueMap(source.manage.messageIds ?? [], input.messageIDMap),
            origins: remapOrigins(source.manage.origins ?? {}, input, copiedCallIDs),
            ...(source.manage.revisions
                ? { revisions: filterRevisionsByCallIDs(source.manage.revisions, copiedCallIDs) }
                : {}),
        },
        compressSummaries,
        compressJournal,
        legacyCompressedMessageIds,
        // CJ-2 is a FLOOR, and both terms are load-bearing exactly as they are on the restart
        // bridge: the source high-water alone is wrong if a block outlives a stale counter,
        // and max-active+1 alone re-issues the ID of a consumed or undone block. A fork copies
        // its source high-water (§4.13) and may only ever raise it.
        nextCompressBlockId: Math.max(
            source.nextCompressBlockId ?? 1,
            ...compressSummaries.map((summary) => summary.blockId + 1),
            ...compressJournal.map((record) => record.createdBlockId + 1),
        ),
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

/**
 * `source` is REQUIRED, not optional. The v4 checks below are the only thing standing
 * between a forked session and silent permanent loss of its compression history, and an
 * optional parameter is exactly how a caller skips a safety check it did not know it owed
 * (the CQ-10 lesson from `handleQueueClear`). Making it required turns any future call site
 * that forgets it into a compile error.
 */
export function verifyRemappedState(
    state: PersistedSessionState,
    input: SessionForkInfo,
    targetMessages: WithParts[],
    source: PersistedSessionState,
): ForkVerificationResult {
    const hard: string[] = []
    const soft: string[] = []

    // v4 fork completeness (§4.11). A dropped record must never reach disk under a v4 stamp:
    // §4.12 reads an empty journal + empty floor as authoritative and never remigrates, so
    // the loss would be silent AND permanent. Failing the whole fork closed leaves the target
    // with no sidecar, which is recoverable; a half-forked v4 file is not.
    const sourceJournal = source.compressJournal ?? []
    const exactCount = sourceJournal.filter((record) => record.kind === "exact-compress").length
    if (exactCount > 0) {
        hard.push(
            `source carries ${exactCount} exact-compress record(s); forking an exact topology ` +
                `is the unbuilt half of §4.11, so no v4 target is written`,
        )
    }
    const forkableLegacy = sourceJournal.filter(
        (record) => record.kind === "legacy-compress" && Boolean(input.messageIDMap[record.anchorMessageId]),
    ).length
    if (forkableLegacy > 0 && !input.forkPoint) {
        hard.push(
            `source carries ${forkableLegacy} forkable legacy record(s) but the fork boundary is ` +
                `absent, so no lineage hop can be authenticated (§4.11 missing map evidence)`,
        )
    }
    if ((state.compressJournal ?? []).length !== forkableLegacy) {
        hard.push(
            `forked journal holds ${(state.compressJournal ?? []).length} record(s) where ` +
                `${forkableLegacy} were forkable; refusing to write an incomplete v4 journal`,
        )
    }
    // The floor is authority under v4 and is never re-derived, so an entry lost here silently
    // resurrects a message the source had compressed away.
    const forkableFloor = uniqueMap(source.legacyCompressedMessageIds ?? [], input.messageIDMap)
    if ((state.legacyCompressedMessageIds ?? []).length !== forkableFloor.length) {
        hard.push("forked legacy compression floor does not match the remappable source floor")
    }
    if (state.persistedVersion === PERSISTED_VERSION && state.nextCompressBlockId === undefined) {
        hard.push("v4 target is missing nextCompressBlockId; forking must copy the source high-water")
    }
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

/**
 * Forks the compression journal (§4.11 content contract, legacy half).
 *
 * Only `legacy-compress` records fork here. An `exact-compress` record carries a full
 * topology — five message-ID arrays, `inducedOutputIds`, `preserveEvidence`, a real
 * `commit` and an `authoredKey` — and remapping it is the unbuilt half of §4.11; dropping
 * one silently would be the very data loss this function exists to stop, so
 * `verifyRemappedState` fails the entire fork closed when the source holds one and the
 * handler writes no sidecar at all.
 *
 * A legacy record whose anchor was not copied is a LEGITIMATE drop — the same rule
 * `compressSummaries` already applies, and §5.2's "target callID not copied → journal
 * dropped" row. A mapped anchor with no fork boundary is NOT: that is §4.11's "missing map
 * evidence", and it is reported rather than papered over.
 */
function forkedCompressJournal(
    journal: CompressJournal,
    input: SessionForkInfo,
    legacyFloorEvidence: readonly string[],
): CompressJournal {
    const legacy = journal.filter((record): record is LegacyCompressRecord => record.kind === "legacy-compress")
    if (legacy.length === 0) return []
    // Without a fork boundary no hop can be authenticated, so nothing is forked and the
    // count mismatch makes verification fail closed rather than emitting unauthenticated
    // lineage.
    if (!input.forkPoint) return []

    const mappingFingerprint = computeForkMappingFingerprint({
        sourceSessionId: input.sourceSessionID,
        targetSessionId: input.targetSessionID,
        sourceForkBoundary: { lastCopiedMessageId: input.forkPoint },
        messageIDMap: input.messageIDMap,
        partIDMap: input.partIDMap,
        copiedCallIDs: input.copiedCallIDs,
    })

    const forked: CompressJournal = []
    for (const record of legacy) {
        const anchorMessageId = input.messageIDMap[record.anchorMessageId]
        if (!anchorMessageId) continue
        const hop: ForkLineageHop = {
            sourceSessionId: input.sourceSessionID,
            targetSessionId: input.targetSessionID,
            sourceRecordIntegrityFingerprint: record.recordIntegrityFingerprint,
            sourceForkBoundary: { lastCopiedMessageId: input.forkPoint, mappingFingerprint },
        }
        // Numeric graph, stored summary bytes and the immutable origin proof are preserved
        // verbatim (§4.11); `sealLegacyRecord` leaves an already-sealed origin alone and
        // recomputes ONLY the current-integrity fingerprint, now over the appended hop.
        forked.push(
            sealLegacyRecord(
                { ...record, anchorMessageId, forkLineage: [...record.forkLineage, hop] },
                legacyFloorEvidence,
            ),
        )
    }
    return forked
}

function filterRevisionsByCallIDs(revisions: ToolRevisionJournal, keep: Set<string>): ToolRevisionJournal {
    return Object.fromEntries(
        Object.entries(revisions).filter((entry) => keep.has(entry[0])),
    ) as ToolRevisionJournal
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
