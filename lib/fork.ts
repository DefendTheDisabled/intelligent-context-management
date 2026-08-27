import type { Logger } from "./logger"
import type { PersistedSessionState } from "./state/persistence"
import {
    loadSessionState,
    PERSISTED_VERSION,
    savePersistedSessionState,
    snapshotPersistedSessionState,
} from "./state/persistence"
import { sealLegacyRecord } from "./state/compress-journal"
import {
    asyncRegionKey,
    asyncRegionTargetFor,
    classifyAsyncCallbacks,
    isClassifiedAsyncCallback,
} from "./messages/async-task-return"
import type {
    AsyncRegionJournal,
    AsyncRegionRevision,
    AsyncRegionTargetEvidenceStore,
} from "./messages/async-task-return"
import { inheritedReadingCutoffFor } from "./token-utils"
import { computeForkMappingFingerprint, computeOrderedPartIdsFingerprint } from "./state/fingerprints"
import type {
    AuthoredMutationKey,
    CommitBoundary,
    CompressJournal,
    ForkLineageHop,
    InitControlRecord,
    LegacyCompressRecord,
    OverflowWithheldRegionEntry,
    SessionState,
    ToolRevision,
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
    /**
     * The remap itself is unsound — a duplicate ID, a source ID that survived translation, a
     * callID absent from the target. Nothing may be written: the defect is in the evidence,
     * not in what the fork can carry.
     */
    hard: string[]
    soft: string[]
    /**
     * §4.11's unbuilt half. The remap is sound; the source simply holds compression history
     * this fork cannot express in the target. Distinct from `hard` because the response is
     * different: carry everything else and leave compression behind, loudly.
     */
    compressionCarry: string[]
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
            // Still a total refusal, and still correct: a `hard` failure says the REMAP is
            // unsound, so there is no subset that is safe to keep. What changes is that it can
            // no longer pass for a fresh session — the target's absent sidecar now has a stated
            // cause on a surface a user actually sees.
            await announceForkOutcome(
                client,
                slog,
                "error",
                "ICM: forked session did not inherit context management",
                "ICM did not migrate context-management state into this forked session: " +
                    `${verification.hard.join("; ")}. This session starts with no ICM state. ` +
                    "The original session's state is untouched.",
                {
                    sourceSessionID: input.sourceSessionID,
                    targetSessionID: input.targetSessionID,
                    errors: verification.hard,
                },
            )
            return
        }
        if (verification.soft.length > 0) {
            slog.warn("ICM fork migration soft verification warnings", {
                sourceSessionID: input.sourceSessionID,
                targetSessionID: input.targetSessionID,
                warnings: verification.soft,
            })
        }

        const compressionCarried = verification.compressionCarry.length === 0
        const toWrite = compressionCarried
            ? remapped
            : withoutCompressionHistory(remapped, targetMessages)

        const ok = await savePersistedSessionState(input.targetSessionID, toWrite, slog, {
            backupExisting: true,
        })
        if (!ok) return

        // ANNOUNCED AFTER THE PERSIST SUCCEEDS, and the ordering is the substance (F2-2). This
        // message tells the user what the target session now HAS — that output revisions,
        // withholding metadata and statistics were carried, and only compression was not.
        // Emitted before the write, a failed save left that claim standing over a target with
        // no sidecar at all: the reassuring half reported, the outcome it described absent.
        //
        // The hard-refusal announcement above is deliberately NOT moved. Refusal writes
        // nothing by design, so there is no persist for it to be true-after; reporting before
        // the early return is the only truthful placement there. Same function, opposite
        // ordering, because the two announcements make opposite claims.
        if (!compressionCarried) {
            await announceForkOutcome(
                client,
                slog,
                "warning",
                "ICM: forked session did not inherit compression history",
                "ICM migrated this forked session's context-management state but could not carry " +
                    `its compression history: ${verification.compressionCarry.join("; ")}. ` +
                    "Conversation that was compressed in the original session appears here in full, " +
                    "so this session may be substantially larger than the one it was forked from. " +
                    "Output revisions, withholding metadata and statistics were carried.",
                {
                    sourceSessionID: input.sourceSessionID,
                    targetSessionID: input.targetSessionID,
                    reasons: verification.compressionCarry,
                },
            )
        }
        slog.info("Migrated ICM state for forked session", {
            sourceSessionID: input.sourceSessionID,
            targetSessionID: input.targetSessionID,
            messageCount: Object.keys(input.messageIDMap).length,
            copiedCallCount: input.copiedCallIDs.length,
            compressionCarried,
            revisionCallCount: Object.keys(toWrite.manage.revisions ?? {}).length,
        })
    }
}

/**
 * F-2. A fork outcome the user will feel must be visible on a surface the user actually reads.
 * The structured log stays authoritative if TUI delivery is unavailable — the same contract
 * `createDisabledAgentCompactionDiagnostic` uses, and the reason the toast is best-effort while
 * the log is not.
 */
async function announceForkOutcome(
    client: any,
    logger: Logger,
    variant: "error" | "warning",
    title: string,
    message: string,
    detail: Record<string, unknown>,
): Promise<void> {
    if (variant === "error") logger.error(message, detail)
    else logger.warn(message, detail)
    if (typeof client?.tui?.showToast !== "function") return
    try {
        await client.tui.showToast({ body: { title, message, variant, duration: 12000 } })
    } catch {
        // Best-effort by design; the structured log above already carries the whole outcome.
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
    const target = buildForkTargetIndex(targetMessages)
    const postManagementBaseline = source.contextAwareness?.postManagementBaseline?.active
        ? remapPostManagementBaseline(source.contextAwareness.postManagementBaseline, input, target.createdById)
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
    const initControlRecord = forkedInitControlRecord(source.initControlRecord, input, target)
    // CP-040 §5.5 (v6). Computed as a PAIR because the journal is keyed by the evidence's key:
    // carrying one without the other would leave a revision history addressed to a target the
    // child never evidenced.
    const { regionEvidence, regionRevisions, overflowWithheldRegionKeys, overflowWithheldRegions } =
        forkedRegionState(
            source.manage.regionEvidence ?? {},
            source.manage.regionRevisions ?? {},
            source.overflowWithheldRegionKeys ?? [],
            source.overflowWithheldRegions ?? {},
            input,
            target,
            targetMessages,
            copiedCallIDs,
        )

    return {
        manage: {
            toolIds: unique((source.manage.toolIds ?? []).filter((id) => copiedCallIDs.has(id))),
            messageIds: uniqueMap(source.manage.messageIds ?? [], input.messageIDMap),
            origins: remapOrigins(source.manage.origins ?? {}, input, copiedCallIDs),
            ...(source.manage.revisions
                ? { revisions: remapForkedRevisions(source.manage.revisions, input, target, copiedCallIDs) }
                : {}),
            regionRevisions,
            regionEvidence,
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
        // CP-040 §4.7 — the region sibling. Filtered by classification in the CHILD rather than by
        // `copiedCallIDs`, because a region has no CallID to filter on; `forkedRegionState` owns
        // the remap so one classification pass serves evidence, revisions and withholding alike.
        overflowWithheldRegionKeys,
        overflowWithheldRegions,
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
                  // §9.4 F2-FIRST-PROJECTION — persisted-literal constructor 2 of 2.
                  //
                  // PROVENANCE COPIES VERBATIM, and the descendant's own prefix answers for
                  // itself. The cutoff names an INSTANT, and a fork copies its messages with
                  // `time.created` untouched — opencode's copy loop spreads `...msg.info` and
                  // overrides only sessionID/id/parentID — so an ancestor's instant and a
                  // descendant's timestamps are the same clock, not two. Carrying the number
                  // unchanged therefore compares like with like, and the stateless predicate
                  // resolves all three prefixes without a mapping question anywhere:
                  //
                  //   - prefix RETAINS a reading created after the cutoff → honest anchor, and
                  //     the correction stands down. NOT because the target will send the same
                  //     BYTES: a fork mints new message and part IDs, so it will not, and
                  //     request-local presentation may regenerate identifiers of its own. The
                  //     warranted claim is narrower and sufficient — the inherited content that
                  //     reading measured carries over TOKEN-EQUIVALENTLY, because an ordinary
                  //     fork carries compression remapped and `verifyRemappedState` fails the
                  //     whole fork CLOSED on an exact record that cannot map, so a half-remapped
                  //     view never ships. The identity and overhead deltas that do remain are
                  //     request-local, and the projection's growth and message-ID-tag components
                  //     already cover them conservatively;
                  //   - prefix retains only readings at or before it → still inherited, still
                  //     corrected;
                  //   - prefix retains NO reading → there is no base to anchor on either way,
                  //     and the target's first own reading is created later than every copied
                  //     instant, so the correction stands itself down when one arrives.
                  //
                  // RE-ARMING on the descendant's own prefix was the identity era's answer, and
                  // permanence is what retired it. It read cutoff PRESENCE as "this source is
                  // currently armed" — true only while the cutoff was DELETED on first evidence.
                  // A permanent cutoff outlives the correction it records, so a source standing
                  // down on an earned reading at 900 forked into a descendant re-armed AT 900:
                  // the one honest reading in the prefix reclassified as inherited, full-
                  // projecting an unchanged view at 79,135 against an honest 44,130.
                  ...(source.contextAwareness.inheritedReadingCutoff !== undefined
                      ? { inheritedReadingCutoff: source.contextAwareness.inheritedReadingCutoff }
                      : {}),
              }
            : undefined,
        isSubAgent: false,
        checkpointEpoch: source.checkpointEpoch,
        // CP-036 §8.3 / R-11 — `resetCount` copies as a MIXED, NON-AUTHORIZING diagnostic
        // only. It must never be presented as applied-reset history: pre-CP-042 values can
        // include unapplied and passive exits, and the current seam can count applied-empty
        // exits made before CP-036's capacity qualification existed.
        resetCount: source.resetCount,
        // Evidence does NOT cross a fork. It attests that capacity-conditioned management
        // applied in THIS session; a fork target has applied none, so inheriting it would let
        // a brand-new session enter reset as its first management act — the exact thing the
        // prerequisite exists to prevent (DD-4).
        capacityManagementOccurred: false,
        // The latch travels WITH its repair record, or not at all — they are one fact in two
        // fields, and separating them is what made this a defect rather than a disposition.
        // `initManagementUsedThisEpoch=true` IS the effect of the `init-management` command;
        // `record.preCommandInitManagementUsedThisEpoch` is the only thing that can undo it,
        // and QF-4 is the only consumer. Dropping the record while copying the true latch
        // therefore left the target remembering a command its own timeline says never
        // happened, with the repair evidence gone and no transition able to reach it — the
        // agent's one `init-management` per epoch spent before the session began. So when
        // the record is dropped, the latch drops back to its pre-command value in the same
        // breath. A source that never held a record carries its latch unchanged: there is no
        // command to un-happen.
        initManagementUsedThisEpoch:
            !initControlRecord && source.initControlRecord
                ? source.initControlRecord.preCommandInitManagementUsedThisEpoch
                : source.initManagementUsedThisEpoch,
        // §4.12 QF-3 — persisted-literal constructor 2 of 2. Same rule and same reason as
        // `remapRevision` above: carrying the record byte-unchanged would embed SOURCE host
        // identities, so QF-4 would test a boundary that cannot exist in the target and
        // would restore the pre-command latch on the fork's very first transform. Remap
        // when the invoker was copied, DROP when it was not — a command authored after the
        // fork point did not happen in this timeline, and a record that outlives its
        // invoker is precisely what QF-4 treats as evidence of cleanup.
        ...(initControlRecord ? { initControlRecord } : {}),
        // CP-036 §8.3 / R-11 — notice history does not cross a fork either. The target has
        // shown no notice, and with evidence forced false above, a copied latch would be
        // orphaned on arrival (the R-16 shape, created by the fork itself).
        resetNoticeShown: false,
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
    const compressionCarry: string[] = []

    // v4 fork completeness (§4.11). A dropped record must never reach disk under a v4 stamp:
    // §4.12 reads an empty journal + empty floor as authoritative and never remigrates, so
    // the loss would be silent AND permanent.
    //
    // These four are `compressionCarry`, not `hard`, and the distinction is the whole of F-2's
    // remedy. Each says the same thing: the remap is SOUND, and the source simply holds
    // compression history this fork cannot express. The old all-or-nothing response threw away
    // `manage.toolIds`, revisions, `extractDistillReplacements`, overflow metadata, stats and
    // the baseline as collateral — none of which has anything to do with compression, and all
    // of which the target could have carried. The compression outcome is IDENTICAL either way
    // (an absent sidecar and a compression-free one both render the full uncompressed history),
    // so refusing everything bought nothing and cost the rest. What the old rationale was
    // actually protecting against — a HALF-forked journal read as authoritative — is preserved
    // by carrying no compression state at all rather than some of it.
    const sourceJournal = source.compressJournal ?? []
    // CP-033 §4.5 — counted as "NOT forkable-legacy" rather than as a list of kinds, and the
    // direction is the point. `forkedCompressJournal` can express exactly one thing: a
    // `legacy-compress` record whose anchor maps. It filters to that kind and drops everything
    // else silently. Naming the complement makes any NEW record kind un-forkable by default —
    // the safe direction — where an enumeration would let one through the first time someone
    // forgot to extend it.
    //
    // Concretely for this CP: dropping a `block-removal` record while carrying the legacy record
    // it removed would RESURRECT a block the agent had pruned, which is the silent-resurrection
    // class the fork carry-forward fix closed in the other direction. Any carry note here makes
    // the caller strip the whole compression history (`withoutCompressionHistory`), so the
    // forked session renders full uncompressed history and nothing can come back wrongly.
    const unforkable = sourceJournal.filter((record) => record.kind !== "legacy-compress")
    if (unforkable.length > 0) {
        const kinds = [...new Set(unforkable.map((record) => record.kind))].sort().join(", ")
        compressionCarry.push(
            `source carries ${unforkable.length} record(s) this fork cannot express (${kinds}); ` +
                `forking a non-legacy topology is the unbuilt half of §4.11, so no compression ` +
                `history is carried`,
        )
    }
    const forkableLegacy = sourceJournal.filter(
        (record) => record.kind === "legacy-compress" && Boolean(input.messageIDMap[record.anchorMessageId]),
    ).length
    if (forkableLegacy > 0 && !input.forkPoint) {
        compressionCarry.push(
            `source carries ${forkableLegacy} forkable legacy record(s) but the fork boundary is ` +
                `absent, so no lineage hop can be authenticated (§4.11 missing map evidence)`,
        )
    }
    if ((state.compressJournal ?? []).length !== forkableLegacy) {
        compressionCarry.push(
            `forked journal holds ${(state.compressJournal ?? []).length} record(s) where ` +
                `${forkableLegacy} were forkable; refusing to write an incomplete v4 journal`,
        )
    }
    // The floor is authority under v4 and is never re-derived, so an entry lost here silently
    // resurrects a message the source had compressed away.
    const forkableFloor = uniqueMap(source.legacyCompressedMessageIds ?? [], input.messageIDMap)
    if ((state.legacyCompressedMessageIds ?? []).length !== forkableFloor.length) {
        compressionCarry.push("forked legacy compression floor does not match the remappable source floor")
    }
    // The version test is invariant-TRUE by construction and deliberately left in place: this
    // inspects the literal `remapForkedState` just stamped, so it always carries the current
    // constant and the guard reduces to its high-water check. It costs nothing and it moves
    // with the constant. The MESSAGE is version-agnostic on purpose — it named "v4" until
    // CP-036 §8.1 bumped the constant to 5, which is precisely the class of staleness a
    // version-naming string acquires silently at every future bump.
    if (state.persistedVersion === PERSISTED_VERSION && state.nextCompressBlockId === undefined) {
        hard.push(
            "current-version target is missing nextCompressBlockId; forking must copy the source high-water",
        )
    }
    const targetMessageIDs = new Set(targetMessages.map((msg) => msg.info.id))
    const targetCreatedAt = new Map(targetMessages.map((msg) => [msg.info.id, msg.info.time?.created]))
    const targetCallIDs = collectCallIDs(targetMessages)
    const sourceMessageIDs = new Set(Object.keys(input.messageIDMap))
    const copiedCallIDs = new Set(input.copiedCallIDs)

    checkUnique("manage.messageIds", state.manage.messageIds, hard)
    checkUnique("manage.toolIds", state.manage.toolIds, hard)
    checkUnique("overflowWithheldCallIds", state.overflowWithheldCallIds ?? [], hard)
    checkUnique("overflowWithheldRegionKeys", state.overflowWithheldRegionKeys ?? [], hard)
    // CP-040 §4.7 — the F-1 discriminating check, for the region class. A region carries no
    // CallID, so `checkCallIDs` below cannot see it at all; what a carried-but-un-remapped
    // withholding record WOULD look like is a set of SOURCE message IDs sitting in a target
    // sidecar, which is exactly what `checkMessageIDs` exists to catch. Without this the defect
    // is invisible to verification: the notice would name a message the child does not have, and
    // the reapply walk would silently clear the record instead of failing the fork.
    checkMessageIDs(
        "overflowWithheldRegions.parentMessageId",
        Object.values(state.overflowWithheldRegions ?? {}).map((entry) => entry.parentMessageId),
        targetMessageIDs,
        sourceMessageIDs,
        hard,
    )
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

    // F-1's discriminating check. A revision embeds host identities in `commit` and
    // `authoredKey`, so a carried-but-un-remapped journal is exactly a set of SOURCE message
    // IDs sitting in a target sidecar — which is what `checkMessageIDs` already exists to
    // catch everywhere else. Without this the defect is invisible to verification, and the
    // suite could only have caught it with a fixture shaped like a real `ToolRevision[]`.
    const revisionMessageIds: string[] = []
    for (const entries of Object.values(state.manage.revisions ?? {})) {
        for (const revision of entries) {
            const commitMessageId = messageIdOfCommit(revision.commit)
            if (commitMessageId) revisionMessageIds.push(commitMessageId)
            if (revision.authoredKey) revisionMessageIds.push(revision.authoredKey.messageId)
        }
    }
    checkMessageIDs("manage.revisions", revisionMessageIds, targetMessageIDs, sourceMessageIDs, hard)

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

    return { hard, soft: unique(soft), compressionCarry }
}

/** The host message a commit is anchored to, or null for the unanchored legacy variant. */
function messageIdOfCommit(commit: CommitBoundary): string | null {
    return commit.kind === "legacy-unanchored" ? null : commit.messageId
}

/**
 * F-2's reduced carry. Everything that is not compression history survives; compression is
 * dropped WHOLE.
 *
 * Whole is the load-bearing word. Carrying the remappable legacy records while the
 * unremappable exact ones vanish would leave the target a PARTIAL topology — consumed-block
 * edges pointing at producers that no longer exist — which is the half-forked v4 file the
 * original all-or-nothing rule was written to prevent. Dropping the set entirely leaves the
 * target honestly compression-free, which is what it will render either way, and §4.12 reading
 * that as authoritatively empty is then TRUE rather than a silent lie.
 *
 * `nextCompressBlockId` is deliberately retained: CJ-2's high-water may only ever rise across a
 * lineage, and a target that starts above every ID its source issued can never collide with one
 * if that source's history is ever consulted.
 *
 * **`manage.messageIds` is cleared here, and that is not a fourth field so much as the second
 * half of the third.** The omit floor rendering consults is `legacyOmitFloor` — the UNION of
 * `legacyCompressedMessageIds` and `manage.messageIds` — because the commit paths still write
 * compress omissions to the flat set (its demotion to a process-local cache is §15 step 9,
 * unlanded). Clearing only the named field therefore left the union populated: `remapForkedState`
 * had already remapped the source's compress omissions onto live target IDs, so
 * `filterCompressedRanges` dropped every one of those messages from the model view while
 * `summaryByAnchor` was empty — history with holes and no summary standing in, under a warning
 * announcing the opposite. That is strictly worse than the total refusal this path replaced, on
 * the very axis the split was made to improve. Clearing it whole is what "drop compression WHOLE"
 * already meant; the field is compress-omission-only on this path (`installQueueApplication`
 * populates it exclusively from the compress branch), so nothing else travels with it.
 *
 * **The baseline goes with them, for the same reason and in the same direction.** A carried
 * `postManagementBaseline` holds a count measured against the COMPRESSED source view. Dropping
 * compression makes strictly more content render, so reusing that count on the target's first
 * request would denominate a projection against a view that no longer exists — and stale-LOW is
 * the one direction transport safety cannot absorb. The source's own baseline is untouched.
 *
 * **Dropping the baseline is necessary and NOT sufficient**, which is the whole of
 * F2-FIRST-PROJECTION. The baseline only governs whether a CARRIED estimate is held; it has no
 * say over a reading the backward scan finds for itself. So the target also records the
 * identity of the reading it INHERITED, and projections cover the full current view until the
 * session observes a reading of its own.
 */
function withoutCompressionHistory(
    state: PersistedSessionState,
    targetMessages: WithParts[],
): PersistedSessionState {
    // Record WHEN the inherited readings end, rather than a bare "be conservative once".
    //
    // The copied prefix contains a tokenized assistant whose usage was measured against the
    // COMPRESSED source view. That reading stays a valid same-currency BASE — it is an honest
    // measured total of what the provider last saw — but it must not ANCHOR growth for the
    // wider view this target will send, because restored source PRECEDES it and an anchored
    // projection cannot see anything earlier. Measured: projection 4,030 against 40,001 tokens
    // of restored source alone, overflow silent.
    //
    // A CUTOFF is what makes the correction answerable. It is written once and never cleared:
    // each step asks freshly whether any reading created strictly after everything this session
    // inherited currently survives in view. Weaker keys all failed in production-reachable
    // ways — a transform count discards the correction on a retry that measured nothing; a
    // message IDENTITY is satisfied by host revert cleanup exposing an OLDER inherited reading;
    // and DELETING the cutoff on first evidence makes it irreversible while host history is
    // reversible, so a later revert re-exposes the inherited reading with nothing left to
    // recognize it.
    //
    // No tokenized assistant in the prefix means there is nothing stale to distrust: the target
    // will take its first reading against its own view, so nothing is armed.
    const cutoff = inheritedReadingCutoffFor(targetMessages)
    const armed = cutoff === undefined ? {} : { inheritedReadingCutoff: cutoff }
    const contextAwareness = state.contextAwareness
        ? (({ postManagementBaseline, ...rest }) => {
              void postManagementBaseline
              return { ...rest, ...armed }
          })(state.contextAwareness)
        : // A source with no context-awareness block still forks a message prefix carrying a
          // stale-view reading, so arming cannot be conditional on the block existing. The
          // remaining values are `createSessionState`'s own initial ones, and each is skipped
          // by restore's presence guards — so this is a carrier and changes nothing else.
          {
              usableCapacity: null,
              activated: false,
              criticalActive: false,
              managementPhaseActive: false,
              ...armed,
          }
    return {
        ...state,
        manage: { ...state.manage, messageIds: [] },
        compressSummaries: [],
        compressJournal: [],
        legacyCompressedMessageIds: [],
        contextAwareness,
    }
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

/**
 * The target raw prefix, indexed once. Every remap below resolves against THIS rather than
 * against the ID maps alone, because §2.14's ordinal/index evidence and CB-4's part-sequence
 * fingerprint are positions in the target's own history — ML-8's "recomputes target
 * `messageOrdinal`/`partIndex` evidence from the target raw prefix". The maps translate
 * addresses; the target decides what those addresses now mean.
 */
interface ForkTargetIndex {
    ordinalById: Map<string, number>
    createdById: Map<string, number | undefined>
    partsById: Map<string, readonly any[]>
}

function buildForkTargetIndex(targetMessages: WithParts[]): ForkTargetIndex {
    const ordinalById = new Map<string, number>()
    const createdById = new Map<string, number | undefined>()
    const partsById = new Map<string, readonly any[]>()
    for (let ordinal = 0; ordinal < targetMessages.length; ordinal++) {
        const msg = targetMessages[ordinal]
        const id = msg?.info?.id
        if (typeof id !== "string" || !id) continue
        ordinalById.set(id, ordinal)
        createdById.set(id, msg.info.time?.created)
        partsById.set(id, Array.isArray(msg.parts) ? msg.parts : [])
    }
    return { ordinalById, createdById, partsById }
}

/**
 * F-1. Carrying a `ToolRevision` byte-unchanged is not carrying it: the object embeds SOURCE
 * host identities — `commit` holds `messageId`/`partId` on every anchored variant, and
 * `authoredKey` holds `messageOrdinal`/`messageCreatedAt`/`messageId`/`partIndex`/`partId`.
 * `commitSurvives` resolves those against TARGET raw, so an un-remapped revision fails
 * survival, `selectSurvivingRevision` returns null, and the output materializes `raw-terminal`
 * — i.e. forking silently reverts every prune and extract-distill. `fork.ts` already knew it
 * owed this everywhere else (`compressSummaries.anchorMessageId`, `origins.originMessageId`,
 * `postManagementBaseline.anchorMessageId`, `legacyCompressedMessageIds`); revisions were the
 * omission.
 *
 * A revision that cannot be expressed in the target is DROPPED, and that is a correct fork
 * boundary rather than a loss: a mutation authored after the fork point did not happen in the
 * target's timeline, so its commit message is legitimately uncopied. The direction is also the
 * safe one — dropping over-renders (the raw body shows, exactly as today), where a mis-remap
 * that resolved onto some surviving target part would UNDER-render and hide content the fork
 * should show.
 */
/**
 * §4.12 QF-3 — the `InitControlRecord`'s fork disposition.
 *
 * Reuses `remapCommitBoundary`'s `tool-call` case rather than re-deriving it, so the invoker
 * boundary and every revision commit agree about what "expressible in the target" means.
 * Absent in → absent out; unmappable in → absent out (DROP, per the note at the call site).
 */
function forkedInitControlRecord(
    record: InitControlRecord | null | undefined,
    input: SessionForkInfo,
    target: ForkTargetIndex,
): InitControlRecord | undefined {
    if (!record) return undefined
    const invoker = remapCommitBoundary(record.invoker, input, target)
    if (!invoker || invoker.kind !== "tool-call") return undefined
    return { ...record, invoker }
}

function remapForkedRevisions(
    revisions: ToolRevisionJournal,
    input: SessionForkInfo,
    target: ForkTargetIndex,
    keep: Set<string>,
): ToolRevisionJournal {
    const result: ToolRevisionJournal = {}
    for (const [callID, entries] of Object.entries(revisions)) {
        if (!keep.has(callID)) continue
        const carried: ToolRevision[] = []
        for (const revision of Array.isArray(entries) ? entries : []) {
            const remapped = remapRevision(revision, input, target)
            if (remapped) carried.push(remapped)
        }
        // Append-only ORDER is preserved; only unexpressible entries vanish. An empty result is
        // omitted rather than stored as `[]`, so the journal never carries a key asserting a
        // revision history the target does not have.
        if (carried.length > 0) result[callID] = carried
    }
    return result
}

/**
 * CP-040 §5.5 — carry the sibling region graph across a fork.
 *
 * THE WITNESS IS RE-DERIVED IN THE CHILD, NEVER REMAPPED, and that is the whole design. A
 * `CooperativePluginWitness` binds a specific parent session, MessageID, PartID and canonical
 * text; every one of those changes across a fork, so a remapped witness would assert a
 * correlation nobody checked. Re-derivation here is literal rather than reimplemented: the
 * child's own `classifyAsyncCallbacks` runs over the child's own messages, and its verdict is
 * the only thing consulted. That single call discharges four of §5.5's checks at once — the
 * mapped part belongs to the mapped parent and session, it is still the FIRST callback part,
 * the envelope still parses, and the episode still correlates — because those are exactly the
 * conditions `admitStructuralCandidate` plus `deriveAsyncTaskEpisodePairings` impose to emit a
 * `classified` outcome at all. Re-checking them here by hand would be a second, divergent copy
 * of the classifier, which is how the two answers eventually disagree.
 *
 * A DROP IS A CORRECT OUTCOME, NOT MIGRATION LOSS. §5.5: "a fork can legitimately drop a target
 * the source still holds, if the copied message set no longer contains the correlating Task
 * start." A dropped target becomes inactive in the child and its revisions do not travel; the
 * raw callback body is whatever the host copied, which is the pre-management text. That is the
 * conservative direction — the child shows MORE than the parent, never a body the parent
 * removed presented as though management never happened.
 *
 * `sourceTaskCallId` membership in `copiedCallIDs` is required ON TOP of classification, per
 * §5.5's "callID membership alone is insufficient" — here inverted: classification alone is
 * insufficient too. The child could re-derive a witness naming a Task start that the fork did
 * not copy as a tool call, in which case the recovery provenance the evidence carries would
 * point outside the child's own transcript.
 *
 * WHY `regionEvidenceMatches` IS NOT CALLED HERE, though its docblock names fork among B4's
 * three call sites. That comparison asserts stored-equals-fresh on five fields, two of which —
 * `parentMessageId` and `partId` — are REMAPPED across a fork and so must differ. It is the
 * right instrument on apply and resume, where the target is expected to be byte-identical, and
 * the wrong one here, where it would fail every fork by construction. The child's freshly
 * derived witness is not compared to the parent's; it REPLACES it, which is stronger than a
 * hash equality check would be: it is correct for the child's own bytes by derivation rather
 * than by an assumption about what the host copied verbatim.
 */
function forkedRegionState(
    evidenceStore: AsyncRegionTargetEvidenceStore,
    journal: AsyncRegionJournal,
    withheldRegionKeys: string[],
    withheldRegions: Record<string, OverflowWithheldRegionEntry>,
    input: SessionForkInfo,
    target: ForkTargetIndex,
    targetMessages: WithParts[],
    copiedCallIDs: Set<string>,
): {
    regionEvidence: AsyncRegionTargetEvidenceStore
    regionRevisions: AsyncRegionJournal
    overflowWithheldRegionKeys: string[]
    overflowWithheldRegions: Record<string, OverflowWithheldRegionEntry>
} {
    const regionEvidence: AsyncRegionTargetEvidenceStore = {}
    const regionRevisions: AsyncRegionJournal = {}
    const overflowWithheldRegionKeys: string[] = []
    const overflowWithheldRegions: Record<string, OverflowWithheldRegionEntry> = {}
    const sourceKeys = Object.keys(evidenceStore ?? {})
    // No region state: return the empty set WITHOUT classifying. The classifier walks every
    // message and derives every episode pairing, so paying it on the ordinary fork — which is
    // every fork until a region revision can be authored or a region withheld at all — would be
    // pure cost. CP-040 §4.7 widened the condition: withholding is INDEPENDENT of evidence (a
    // region is withheld with no journal and no evidence — that is the ordinary case, since
    // candidacy skips a region that already carries revisions), so evidence alone no longer
    // decides whether there is region state to carry.
    if (sourceKeys.length === 0 && withheldRegionKeys.length === 0) {
        return { regionEvidence, regionRevisions, overflowWithheldRegionKeys, overflowWithheldRegions }
    }

    const outcomes = classifyAsyncCallbacks(targetMessages)

    for (const sourceKey of sourceKeys) {
        const evidence = evidenceStore[sourceKey as keyof typeof evidenceStore]
        if (!evidence?.target) continue

        // Expected prefix absence: the callback message or its part was not copied. Filtered
        // BEFORE verification (§5.5), because "not carried" is not a mismatch.
        const parentMessageId = input.messageIDMap[evidence.target.parentMessageId]
        const partId = input.partIDMap[evidence.target.partId]
        if (!parentMessageId || !partId) continue

        const outcome = outcomes.get(parentMessageId)
        if (!isClassifiedAsyncCallback(outcome)) continue
        // The child's own admission decides which part is the callback; requiring it to equal
        // the remapped PartID is what ties the re-derived witness back to the target we are
        // carrying rather than to whatever part now sits at index 0.
        if (outcome.witness.partId !== partId) continue
        if (outcome.value.regionTag !== evidence.target.region) continue
        if (!copiedCallIDs.has(outcome.witness.sourceTaskCallId)) continue

        const carriedTarget = asyncRegionTargetFor({
            parentMessageId,
            partId,
            region: outcome.value.regionTag,
        })
        if (!carriedTarget) continue

        // Recomputed from the remapped structural target — never copied from the source, whose
        // key encodes the parent's raw IDs (§5.5: "recomputes them from remapped structural
        // targets").
        const childKey = asyncRegionKey(carriedTarget)
        regionEvidence[childKey] = {
            target: carriedTarget,
            witness: outcome.witness,
            sourceDescription: evidence.sourceDescription,
        }

        const carried: AsyncRegionRevision[] = []
        for (const revision of Array.isArray(journal?.[sourceKey as keyof typeof journal])
            ? (journal[sourceKey as keyof typeof journal] as AsyncRegionRevision[])
            : []) {
            const remapped = remapRegionRevision(revision, input, target)
            if (remapped) carried.push(remapped)
        }
        // Same rule as `remapForkedRevisions`: append-only order preserved, an empty result
        // omitted rather than stored as `[]`. An evidenced-but-unrevised target is a legitimate
        // state (§3.5.1), so the evidence above stands on its own.
        if (carried.length > 0) regionRevisions[childKey] = carried
    }

    // CP-040 §4.7 — the withholding sibling, remapped on its own keys.
    //
    // IT CANNOT RIDE THE LOOP ABOVE. That one iterates the EVIDENCE store, and a withheld region
    // ordinarily has no evidence at all: candidacy skips any region carrying revisions, so the
    // normal withheld region is precisely one that has never been managed. The two key sets
    // overlap only by coincidence.
    //
    // IT REMAPS FROM THE ENTRY, NOT FROM THE KEY. `AsyncRegionKey` is a canonical JSON encoding
    // whose docblock records that nothing reads it back, and decoding it here would be the first
    // thing that did. `OverflowWithheldRegionEntry` already carries `parentMessageId`, `partId`
    // and `region` as fields, so the child key is recomputed from remapped structural values the
    // same way `asyncRegionKey` produced the parent's — never string-edited.
    //
    // CARRIED RATHER THAN DROPPED, matching `overflowWithheldCallIds`. Dropping would be simpler
    // and is tempting because the overlay is re-derived every transform — but a fork happens when
    // context is large, and re-inflating the child by the withheld bytes on its very first
    // request is the wrong direction at exactly the wrong moment. The child's own preflight would
    // re-withhold, at the cost of a projection cycle and possibly a prevention-failure first.
    //
    // `parentSessionId` COMES FROM THE CHILD'S OWN WITNESS, not the parent's stored value: it
    // names the session the recovery instruction sends the agent to, and after a fork that is the
    // child. `childSessionId` is carried unchanged — the subagent's session is not forked.
    for (const sourceKey of withheldRegionKeys) {
        const entry = withheldRegions?.[sourceKey]
        if (!entry) continue

        const parentMessageId = input.messageIDMap[entry.parentMessageId]
        const partId = input.partIDMap[entry.partId]
        if (!parentMessageId || !partId) continue

        const outcome = outcomes.get(parentMessageId)
        if (!isClassifiedAsyncCallback(outcome)) continue
        if (outcome.witness.partId !== partId) continue
        if (outcome.value.regionTag !== entry.region) continue
        // Same conjunct the evidence path applies, for the same reason: a re-derived witness
        // naming a Task start the fork did not copy points outside the child's own transcript.
        if (!copiedCallIDs.has(outcome.witness.sourceTaskCallId)) continue

        const carriedTarget = asyncRegionTargetFor({ parentMessageId, partId, region: entry.region })
        if (!carriedTarget) continue

        const childKey = asyncRegionKey(carriedTarget)
        overflowWithheldRegionKeys.push(childKey)
        overflowWithheldRegions[childKey] = {
            ...entry,
            parentSessionId: outcome.witness.parentSessionId,
            parentMessageId,
            partId,
        }
    }

    return { regionEvidence, regionRevisions, overflowWithheldRegionKeys, overflowWithheldRegions }
}

/**
 * `AsyncRegionRevision`'s `authoredKey` is REQUIRED where `ToolRevision`'s is optional, so this
 * is `remapRevision` minus the migrated-legacy branch — there is no legacy region baseline, and
 * a region revision without an authored key cannot be constructed. An unmappable key therefore
 * drops the revision outright rather than choosing between forging and stripping.
 */
function remapRegionRevision(
    revision: AsyncRegionRevision,
    input: SessionForkInfo,
    target: ForkTargetIndex,
): AsyncRegionRevision | null {
    const commit = remapCommitBoundary(revision.commit, input, target)
    if (!commit) return null
    const authoredKey = remapAuthoredKey(revision.authoredKey, input, target)
    if (!authoredKey) return null
    return { ...revision, commit, authoredKey }
}

function remapRevision(
    revision: ToolRevision,
    input: SessionForkInfo,
    target: ForkTargetIndex,
): ToolRevision | null {
    const commit = remapCommitBoundary(revision.commit, input, target)
    if (!commit) return null
    if (!revision.authoredKey) return { ...revision, commit }
    const authoredKey = remapAuthoredKey(revision.authoredKey, input, target)
    // Stripping an unmappable key instead of dropping the revision would FORGE the one thing
    // the optional marks: `authoredKey` is "REQUIRED on any post-v4 commit; absent only on a
    // migrated legacy baseline" (§2.3). A post-v4 revision without one would read as migrated.
    if (!authoredKey) return null
    return { ...revision, commit, authoredKey }
}

function remapCommitBoundary(
    commit: CommitBoundary,
    input: SessionForkInfo,
    target: ForkTargetIndex,
): CommitBoundary | null {
    switch (commit.kind) {
        // D-D: no host identity to remap, and always-surviving by construction.
        case "legacy-unanchored":
            return commit

        case "legacy-message": {
            const messageId = input.messageIDMap[commit.messageId]
            return messageId ? { ...commit, messageId } : null
        }

        case "tool-call": {
            const messageId = input.messageIDMap[commit.messageId]
            if (!messageId) return null
            // Resolved by callID, NOT by `partIDMap`: CB-5 requires the surviving part to match
            // `partId` AND `callId` together, so the part the target actually holds for this
            // call is the only address that can satisfy it. callIDs are preserved verbatim
            // across a fork — `manage.toolIds` filters them rather than mapping them, and
            // `checkCallIDs` asserts their presence in the target.
            const partId = resolveTargetToolPartId(target, messageId, commit.callId)
            return partId ? { ...commit, messageId, partId } : null
        }

        case "after-part": {
            const messageId = input.messageIDMap[commit.messageId]
            if (!messageId) return null
            const partId = resolveMappedPartId(target, messageId, commit.partId, input)
            return partId ? { ...commit, messageId, partId } : null
        }

        case "request-tail": {
            const messageId = input.messageIDMap[commit.messageId]
            if (!messageId) return null
            const parts = target.partsById.get(messageId)
            if (!parts) return null
            const tailPartId = resolveMappedPartId(target, messageId, commit.tailPartId, input)
            if (!tailPartId) return null
            const tailPartIndex = parts.findIndex((part) => part?.id === tailPartId)
            if (tailPartIndex < 0) return null
            // Recomputed, never carried: the fingerprint stands for the TARGET's ordered part
            // sequence through the tail, which is what `commitSurvives` will re-derive and
            // compare. Carrying the source's value would fail every check by construction.
            const through = parts.slice(0, tailPartIndex + 1).map((part) => part?.id)
            if (through.some((id) => typeof id !== "string" || !id)) return null
            return {
                ...commit,
                messageId,
                messageCreatedAt: target.createdById.get(messageId) ?? 0,
                tailPartId,
                tailPartIndex,
                orderedPartIdsFingerprint: computeOrderedPartIdsFingerprint(through as string[]),
            }
        }
    }
}

function remapAuthoredKey(
    key: AuthoredMutationKey,
    input: SessionForkInfo,
    target: ForkTargetIndex,
): AuthoredMutationKey | null {
    const messageId = input.messageIDMap[key.messageId]
    if (!messageId) return null
    const messageOrdinal = target.ordinalById.get(messageId)
    if (messageOrdinal === undefined) return null
    const parts = target.partsById.get(messageId) ?? []
    // The key names the AUTHORING tool part (the prune/extract-distill/compress/execute call),
    // which need not be in `copiedCallIDs` — that set lists managed tool outputs, not authoring
    // calls. Resolving against target raw covers both without conflating them.
    const partIndex = parts.findIndex((part) => part?.type === "tool" && part?.callID === key.callId)
    if (partIndex < 0) return null
    const partId = parts[partIndex]?.id
    if (typeof partId !== "string" || !partId) return null
    return {
        messageOrdinal,
        // Matches `resolveAuthoredKey`'s own tolerance: this field validates the ordinal, it
        // does not order it, and a host that omits `time.created` must not void the key.
        messageCreatedAt: target.createdById.get(messageId) ?? 0,
        messageId,
        partIndex,
        partId,
        callId: key.callId,
    }
}

function resolveTargetToolPartId(target: ForkTargetIndex, messageId: string, callId: string): string | null {
    const part = (target.partsById.get(messageId) ?? []).find(
        (candidate) => candidate?.type === "tool" && candidate?.callID === callId,
    )
    const partId = part?.id
    return typeof partId === "string" && partId ? partId : null
}

/**
 * For boundaries with no callID of their own (`after-part`, and CB-4's tail part), `partIDMap`
 * is the only available translation — and it is verified against the target message rather
 * than trusted, so a map entry pointing at a part the fork did not copy fails closed.
 */
function resolveMappedPartId(
    target: ForkTargetIndex,
    messageId: string,
    sourcePartId: string,
    input: SessionForkInfo,
): string | null {
    const mapped = input.partIDMap[sourcePartId]
    if (!mapped) return null
    const parts = target.partsById.get(messageId) ?? []
    return parts.some((part) => part?.id === mapped) ? mapped : null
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
