import type { CurrentSessionMetadata } from "./state/persistence"
import { projectForkedOutputAuthorityCandidateGraph, CompressionMappingUnavailableError } from "./state/output-authority-graph-fork"
import { serializeCandidateV7, decodeCandidateV7, type CandidateV7Envelope } from "./state/output-authority-transaction-candidate"
import { composeLegacyCompressionJournal } from "./state/compress-journal"
import type { Logger } from "./logger"
import type {
    JournalAuthorityPersistedSessionState,
    LegacyPersistedSessionState,
    PersistedSessionState,
} from "./state/persistence"
import {
    loadSessionState,
    PERSISTED_VERSION,
    savePersistedSessionState,
    snapshotPersistedSessionState,
} from "./state/persistence"
import {
    composeCompressionJournal,
    collectExactAncestryOmissions,
    COMPRESSION_OMISSION_AUTHORITY,
    convertUnmarkedFloor,
    createsBlock,
    deriveCompressionView,
    sealLegacyRecord,
    validateCompressionGraph,
} from "./state/compress-journal"
import { recomputeRecordIntegrity } from "./state/migration"
import { buildRawMessageIndex, commitSurvives } from "./messages/active-representation"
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
import { bindingMatchesMessage, validateAcceptedReadingBinding } from "./state/reading-provenance"
import {
    buildOrdinaryCounterEpoch,
    hasLegacyOrdinaryArithmetic,
    parseOrdinaryCounterEpoch,
} from "./state/ordinary-counter-epoch"
import { epochBodyDescriptor } from "./state/ordinary-accounting"
import { computeForkMappingFingerprint, computeOrderedPartIdsFingerprint } from "./state/fingerprints"
import type {
    AuthoredMutationKey,
    BlockRemovalRecord,
    CommitBoundary,
    CompressJournal,
    CompressJournalRecord,
    CompressSummary,
    ConsumedBlockEvidence,
    ExactCompressCommitRecord,
    ForkLineageHop,
    InitControlRecord,
    LegacyCompressRecord,
    OverflowWithheldRegionEntry,
    RawMessageIndex,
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
     * The remap is sound, but THIS source's compression could not be projected into the target.
     * Distinct from `hard` because the response is different: carry everything else and leave
     * compression behind, loudly.
     *
     * CP-ctx-050 changed what can land here, and the change is the point. This used to be
     * §4.11's *unbuilt half* — a whole class verdict, returned for every non-legacy record kind
     * and for every whole-session fork, because the projection did not exist. It is now the
     * residue of an attempt that was actually made: an identity a CARRIED record needs and the
     * copied prefix does not contain, or a projected graph that did not validate against target
     * raw. A record whose commit simply lies outside the copied prefix is a legitimate temporal
     * drop and never reaches here.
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
        const sourceMessages = await loadTargetMessages(client, input.sourceSessionID, slog)
        if (!sourceMessages) throw new Error("Fork refused: source raw evidence unavailable")
        const source = await snapshotSourceState(input.sourceSessionID, sessions, logger.forSession(input.sourceSessionID), sourceMessages)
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

        // CP-ctx-050 C-1 — computed ONCE. Running projection separately for remap and
        // verification would replay the graph twice for one fork.
        let remapped: CandidateV7Envelope
        const compressionCarryReasons: string[] = []
        try {
            try {
                remapped = remapCurrentForkedState(source, sourceMessages, input, targetMessages)
            } catch (error) {
                if (!(error instanceof CompressionMappingUnavailableError)) throw error
                remapped = remapReducedCurrentForkedState(source, sourceMessages, input, targetMessages)
                compressionCarryReasons.push(error.message)
            }
        } catch (error) {
            // Still a total refusal, and still correct: a `hard` failure says the REMAP is
            // unsound, so there is no subset that is safe to keep. What changes is that it can
            // no longer pass for a fresh session — the target's absent sidecar now has a stated
            // cause on a surface a user actually sees.
            //
            // CP-ctx-050 C-5a — the user text leads with the CONSEQUENCE and the diagnostic
            // reasons stay in `detail.errors`. Joining internal reason strings into a toast told
            // the user what ICM's checks are called, not what has happened to their session.
            await announceForkOutcome(
                client,
                slog,
                "error",
                "ICM: forked session starts without inherited ICM state",
                "This forked session starts without inherited ICM state. ICM could not verify a safe " +
                    "state transfer, so it wrote no inherited state. The original session is untouched. " +
                    "See the ICM log for diagnostic details.",
                {
                    sourceSessionID: input.sourceSessionID,
                    targetSessionID: input.targetSessionID,
                    error: error instanceof Error ? error.message : String(error),
                },
            )
            return
        }
        const toWrite = remapped

        const ok = await savePersistedSessionState(input.targetSessionID, toWrite, slog, {
            backupExisting: true,
            raw: targetMessages,
        })
        if (!ok) return

        const soft = currentForkWarnings(source, toWrite, input)
        if (soft.length > 0) {
            slog.warn("ICM fork migration soft verification warnings", {
                sourceSessionID: input.sourceSessionID,
                targetSessionID: input.targetSessionID,
                warnings: soft,
            })
        }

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
        if (compressionCarryReasons.length > 0) {
            // The reason is the actual failed mapping; counts identify the discarded class.
            // Soft carried-text/partial-membership diagnostics are reported separately above.
            await announceForkOutcome(
                client,
                slog,
                "warning",
                "ICM: forked session has expanded context",
                "Previously compressed conversation appears in full in this forked session, so its " +
                    "context may be substantially larger than the source. ICM carried the other verified " +
                    "context-management state. The original session is untouched. See the ICM log for " +
                    "diagnostic details.",
                {
                    sourceSessionID: input.sourceSessionID,
                    targetSessionID: input.targetSessionID,
                    reasons: compressionCarryReasons,
                    sourceCompressionRecordCount: source.graph.records.length,
                    sourceRecordKinds: unique(source.graph.records.map((record) => record.kind)),
                },
            )
        }
        slog.info("Migrated ICM state for forked session", {
            sourceSessionID: input.sourceSessionID,
            targetSessionID: input.targetSessionID,
            messageCount: Object.keys(input.messageIDMap).length,
            copiedCallCount: input.copiedCallIDs.length,
            compressionCarried: compressionCarryReasons.length === 0,
            revisionCallCount: Object.keys(toWrite.graph.outputs.revisions).length,
        })
    }
}

/** Diagnostic-only comparison AFTER a verified full/reduced target was published.
 * Opaque prose is conserved, not rewritten. A record absent in the target is a temporal
 * drop or separately reported reduced carry, not a partial-membership warning. */
function currentForkWarnings(source: CandidateV7Envelope, target: CandidateV7Envelope, input: SessionForkInfo): string[] {
    const warnings = new Set<string>()
    const sourceIds = Object.keys(input.messageIDMap)
    const mentionsSource = (text: string): boolean => sourceIds.some((id) => text.includes(id))
    const unwrap = (record: CandidateV7Envelope["graph"]["records"][number]) => record.kind === "recorded-v6-exact-compress" ? record.record : record
    const sourceByBlock = new Map(source.graph.records.map((outer) => { const record = unwrap(outer); return [record.createdBlockId, record] }))
    for (const outer of target.graph.records) {
        const record = unwrap(outer)
        if (record.kind !== "block-removal" && mentionsSource(record.storedSummary)) warnings.add("source message ID appears in compress summary prose")
        const old = sourceByBlock.get(record.createdBlockId)
        if (record.kind !== "exact-compress" || old?.kind !== "exact-compress") continue
        const droppedPreserve = old.preserveEvidence.length - record.preserveEvidence.length
        if (droppedPreserve > 0) warnings.add(`b${record.createdBlockId}: ${droppedPreserve} preserve-evidence entr(ies) not copied`)
        if ("inducedOutputIds" in old && "inducedOutputIds" in record) {
            const dropped = old.inducedOutputIds.length - record.inducedOutputIds.length
            if (dropped > 0) warnings.add(`b${record.createdBlockId}: ${dropped} induced output call(s) not copied`)
        } else if ("outputEffects" in old && "outputEffects" in record) {
            const dropped = old.outputEffects.length - record.outputEffects.length
            if (dropped > 0) warnings.add(`b${record.createdBlockId}: ${dropped} output effect(s) not copied`)
        }
    }
    for (const stream of Object.values(target.graph.outputs.revisions)) {
        for (const row of stream.revisions) {
            if (row.representation.kind === "extract-distill" && mentionsSource(row.representation.text)) warnings.add("source message ID appears in carried output revision text")
        }
    }
    return [...warnings]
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
    raw: readonly WithParts[],
): Promise<CandidateV7Envelope | null> {
    const live = sessions.get(sourceSessionID)
    const source = live
        ? snapshotPersistedSessionState(live)
        : await loadSessionState(sourceSessionID, logger, raw)
    if (!source) return null

    // CP-ctx-051 §9.3.1 / DD-13 — the fork and resume entry paths answer the omission question
    // through the same single-homed conversion. This is deliberately read-side and pure: a raw
    // source sidecar is never rewritten merely because another session forked from it.
    // DD-13 — every unmarked source converts here, including pre-v4. A pre-v4 composed journal
    // is all legacy, so the conservative branch is forced and yields the same stable-unique flat
    // floor as loader migration; version-gating this call would instead seal its bridge against
    // an empty floor. The fork does NOT perform the other transient job: raw-dependent v3→v4
    // output-revision migration remains loader-owned.
    return decodeCandidateV7(serializeCandidateV7(source, raw), raw)
}

function remapReducedCurrentForkedState(
    source: CandidateV7Envelope, sourceMessages: readonly WithParts[],
    input: SessionForkInfo, targetMessages: WithParts[],
): CandidateV7Envelope {
    // Establish the complete source BEFORE retiring any authority. Corruption cannot be
    // repaired by deleting its compression records and pretending the remainder was sound.
    const checked = decodeCandidateV7(serializeCandidateV7(source, sourceMessages), sourceMessages)
    const reduced = structuredClone(checked)
    reduced.graph.records = []
    reduced.graph.legacyCompressedMessageIds = []
    for (const [callId, stream] of Object.entries(reduced.graph.outputs.revisions)) {
        // Historical prefixes/barriers preserve old flat appearance independently. Current
        // compress-owned effects retire WITH the records, never as orphan direct revisions.
        stream.revisions = stream.revisions.filter((row, index) => index < stream.renderFrom || row.source !== "compress-induced")
        if (!stream.revisions.length) delete reduced.graph.outputs.revisions[callId]
    }
    // The unchanged strict mapper proves identity and every remaining stream in the child.
    const result = structuredClone(remapCurrentForkedState(reduced, sourceMessages, input, targetMessages))
    const metadata = result.session as CurrentSessionMetadata
    const candidate: CandidateV7Envelope = { ...result, session: {
        ...result.session, contextAwareness: reducedForkContextAwareness(metadata.contextAwareness, targetMessages),
    } }
    return decodeCandidateV7(serializeCandidateV7(candidate, targetMessages), targetMessages)
}

export function remapCurrentForkedState(
    source: CandidateV7Envelope, sourceMessages: readonly WithParts[],
    input: SessionForkInfo, targetMessages: WithParts[],
): CandidateV7Envelope {
    // Parser boundary: this codec validates the closed non-output metadata before narrowing.
    const checked = decodeCandidateV7(serializeCandidateV7(source, sourceMessages), sourceMessages)
    const metadata = checked.session as CurrentSessionMetadata
    const projection = projectForkedOutputAuthorityCandidateGraph(checked.graph, sourceMessages, input, targetMessages)
    const envelope: CandidateV7Envelope = {
        persistedVersion: 7, outputRepresentationAuthority: "journal", graph: projection.graph,
        session: JSON.parse(JSON.stringify(remapForkedMetadata(metadata, input, targetMessages))),
    }
    return decodeCandidateV7(serializeCandidateV7(envelope, targetMessages), targetMessages)
}

/** Historical v6 test oracle only. Current production uses remapCurrentForkedState. */
export function remapForkedState(
    source: JournalAuthorityPersistedSessionState,
    input: SessionForkInfo,
    targetMessages: WithParts[],
    // CP-ctx-050 C-1. The projection is a parameter with a default rather than an unconditional
    // internal call so the handler can compute it ONCE and read its carry reasons, without this
    // function growing a second return channel or the pipeline running twice.
    projection: ForkCompressionProjection = projectForkedCompression(source, input, targetMessages),
): JournalAuthorityPersistedSessionState {
    const metadata = remapForkedMetadata(source, input, targetMessages)
    const copied = new Set(input.copiedCallIDs)
    const target = buildForkTargetIndex(targetMessages)
    return {
        ...metadata,
        manage: { ...metadata.manage,
            toolIds: unique((source.manage.toolIds ?? []).filter((id) => copied.has(id))),
            origins: remapOrigins(source.manage.origins ?? {}, input, copied),
            revisions: remapForkedRevisions(source.manage.revisions ?? {}, input, target, copied),
        },
        compressSummaries: projection.compressSummaries, compressJournal: projection.compressJournal,
        legacyCompressedMessageIds: projection.legacyCompressedMessageIds,
        compressionOmissionAuthority: COMPRESSION_OMISSION_AUTHORITY,
        nextCompressBlockId: projection.nextCompressBlockId,
        extractDistillReplacements: filterRecordByKeys(source.extractDistillReplacements ?? {}, copied),
        persistedVersion: 6,
    }
}

function remapForkedMetadata(source: CurrentSessionMetadata, input: SessionForkInfo, targetMessages: WithParts[]): CurrentSessionMetadata {
    const copiedCallIDs = new Set(input.copiedCallIDs)
    const target = buildForkTargetIndex(targetMessages)
    const acceptedReadingBinding = remapAcceptedReadingBinding(source, input, targetMessages)
    // CP-ctx-068 Fork - rebuild with the SAVED BODY descriptor AND arithmetic revision.
    // `buildOrdinaryCounterEpoch(identity)` alone defaults to the legacy counter, so a modern epoch
    // never matched and its hold was dropped; inert while modern holds were never saved, live once
    // R2 saves them. The hold carries its reasoning carry with it. Accumulation still starts afresh
    // in the child (no anchor is carried), as before.
    const sourceDescriptor = epochBodyDescriptor(source.ordinaryCounterEpoch)
    const baselineMayTransfer =
        (acceptedReadingBinding !== null &&
            sourceDescriptor !== null &&
            buildOrdinaryCounterEpoch(acceptedReadingBinding.identity, sourceDescriptor,
                parseOrdinaryCounterEpoch(source.ordinaryCounterEpoch)?.structureRevision) ===
                source.ordinaryCounterEpoch) ||
        (source.acceptedReadingBinding === undefined &&
            (source.ordinaryCounterEpoch === undefined ||
                hasLegacyOrdinaryArithmetic(source.ordinaryCounterEpoch)))
    const postManagementBaseline =
        baselineMayTransfer && source.contextAwareness?.postManagementBaseline?.active
            ? remapPostManagementBaseline(
                  source.contextAwareness.postManagementBaseline,
                  input,
                  target.createdById,
              )
            : undefined

    // CP-ctx-050 C-1/DD-5 — these four are REPLAY PRODUCTS, never independently mapped caches.
    //
    // Independently mapping summaries and the retired flat omission mirror was the shape that let
    // the two disagree: a record legitimately dropped at a partial boundary took its summary with
    // it while its cached omission IDs stayed behind, hiding messages with no active block. The
    // projected journal and mapped persistent legacy field are authority; the summaries here are
    // derived from the replay that validated against target raw.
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
            regionRevisions,
            regionEvidence,
        },
        // CJ-2 is a FLOOR, and both terms are load-bearing exactly as they are on the restart
        // bridge: the source high-water alone is wrong if a block outlives a stale counter,
        // and max-active+1 alone re-issues the ID of a consumed or undone block. A fork copies
        // its source high-water (§4.13) and may only ever raise it.
        overflowWithheldCallIds: unique((source.overflowWithheldCallIds ?? []).filter((id) => copiedCallIDs.has(id))),
        overflowWithheldOutputs: filterRecordByKeys(source.overflowWithheldOutputs ?? {}, copiedCallIDs),
        // CP-040 §4.7 — the region sibling. Filtered by classification in the CHILD rather than by
        // `copiedCallIDs`, because a region has no CallID to filter on; `forkedRegionState` owns
        // the remap so one classification pass serves evidence, revisions and withholding alike.
        overflowWithheldRegionKeys,
        overflowWithheldRegions,
        stats: { ...source.stats },
        ...(acceptedReadingBinding
            ? { ordinaryCounterEpoch: source.ordinaryCounterEpoch, acceptedReadingBinding }
            : {}),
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
        lastUpdated: new Date().toISOString(),
    }
}

/** A baseline map is not a reading map. Each actual reading coordinate must transfer. */
function remapAcceptedReadingBinding(
    // Narrowed to the two fields actually read (CP-ctx-053 accounting identity), so this accepts
    // CP-ctx-054's `CurrentSessionMetadata` — which deliberately Omits the historical output
    // authorities — as well as any wider persisted shape. Narrowing rather than widening the
    // caller keeps a metadata remap structurally unable to reach output-representation fields.
    source: Pick<
        JournalAuthorityPersistedSessionState,
        "acceptedReadingBinding" | "ordinaryCounterEpoch"
    >,
    input: SessionForkInfo,
    targetMessages: WithParts[],
) {
    const binding = validateAcceptedReadingBinding(
        source.acceptedReadingBinding,
        source.ordinaryCounterEpoch,
        input.sourceSessionID,
    )
    if (!binding) return null
    const messageId = input.messageIDMap[binding.reading.messageId]
    const partId = binding.reading.stepFinishPartId
    const stepFinishPartId = partId ? input.partIDMap[partId] : undefined
    if (!messageId || (partId && !stepFinishPartId)) return null
    const mapped = validateAcceptedReadingBinding(
        {
            ...binding,
            sessionId: input.targetSessionID,
            reading: {
                ...binding.reading,
                messageId,
                ...(stepFinishPartId ? { stepFinishPartId } : {}),
            },
        },
        source.ordinaryCounterEpoch,
        input.targetSessionID,
    )
    const message = targetMessages.find((message) => message.info.id === messageId)
    return mapped && message && bindingMatchesMessage(mapped, message) ? mapped : null
}

/**
 * `source` is REQUIRED, not optional. The v4 checks below are the only thing standing
 * between a forked session and silent permanent loss of its compression history, and an
 * optional parameter is exactly how a caller skips a safety check it did not know it owed
 * (the CQ-10 lesson from `handleQueueClear`). Making it required turns any future call site
 * that forgets it into a compile error.
 */
/** Historical v6 test oracle only; current graph admission is performed by the shared validator. */
export function verifyRemappedState(
    state: JournalAuthorityPersistedSessionState,
    input: SessionForkInfo,
    targetMessages: WithParts[],
    source: JournalAuthorityPersistedSessionState,
    // CP-ctx-050 C-1. Defaulted so existing four-argument callers keep working; the handler
    // passes the projection it already computed rather than paying for a second one.
    projection: ForkCompressionProjection = projectForkedCompression(source, input, targetMessages),
): ForkVerificationResult {
    const hard: string[] = []
    const soft: string[] = []
    const compressionCarry: string[] = [...projection.reasons]
    for (const diagnostic of projection.soft) soft.push(diagnostic)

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
    // CP-ctx-050 C-1 — the kind-counting refusals that used to live here are GONE, and their
    // absence is the repair. They encoded the unbuilt half of §4.11 as policy: every non-legacy
    // record was declared inexpressible, and a whole-session fork was refused outright for want
    // of a `forkPoint` that is EXCLUSIVE and legitimately absent. `projectForkedCompression`
    // now answers the same question by construction — it projects each record, validates the
    // complete target graph, and replays it against target raw — so what reaches here is the
    // outcome of that attempt rather than a prediction made from record kinds.
    //
    // The floor and journal COUNT comparisons are gone with them for the same reason. Both
    // presumed a one-to-one relation between source records and target records, which is exactly
    // what a partial fork must not have: a record whose commit lies past the boundary is a
    // legitimate temporal drop, and counting it as a shortfall would refuse every correct
    // partial fork.
    //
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

    // §7 / FT-14 — "duplicate/colliding target mapping … hard refusal, no target write". This
    // interrogates the EVIDENCE, not the state built from it, and that is the whole point of
    // its placement.
    //
    // A collision confined to compression used to degrade instead of refusing: the projected
    // graph failed validation, the projection returned `reduced`, the compression fields were
    // therefore cleared — and every sweep below, which reads the state literal, then saw nothing
    // wrong and reported `hard: []`. The fork wrote a target. A non-injective map is not a
    // source ICM cannot express; it is evidence that cannot be trusted for ANY field, so it is
    // classified by the input rather than by whichever consumer happens to notice.
    //
    // opencode mints a fresh ID per copied message and part (`session.ts:907-1000`), so this is
    // structurally unlikely rather than an ordinary field hazard. It is checked because the
    // fail-safe direction has to hold when the host's invariant does not — an aliased target ID
    // would silently merge two source messages' evidence into one.
    checkInjective("messageIDMap", Object.values(input.messageIDMap), hard)
    checkInjective("partIDMap", Object.values(input.partIDMap), hard)
    checkUnique("copiedCallIDs", input.copiedCallIDs, hard)

    checkUnique("manage.toolIds", state.manage.toolIds, hard)
    checkUnique(
        "legacyCompressedMessageIds",
        state.legacyCompressedMessageIds ?? [],
        hard,
    )
    checkUnique("overflowWithheldCallIds", state.overflowWithheldCallIds ?? [], hard)
    checkUnique("overflowWithheldRegionKeys", state.overflowWithheldRegionKeys ?? [], hard)
    // CP-040 §4.7 — the F-1 discriminating check, for the region class. A region carries no
    // CallID, so `checkCallIDs` below cannot see it at all; what a carried-but-un-remapped
    // withholding record WOULD look like is a set of SOURCE message IDs sitting in a target
    // sidecar, which is exactly what `checkMessageIDs` exists to catch. Without this the defect
    // is invisible to verification: the notice would name a message the child does not have, and
    // the reapply walk would silently clear the record instead of failing the fork.
    checkMessageIDs(
        "legacyCompressedMessageIds",
        state.legacyCompressedMessageIds ?? [],
        targetMessageIDs,
        sourceMessageIDs,
        hard,
    )
    checkMessageIDs(
        "overflowWithheldRegions.parentMessageId",
        Object.values(state.overflowWithheldRegions ?? {}).map((entry) => entry.parentMessageId),
        targetMessageIDs,
        sourceMessageIDs,
        hard,
    )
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

    // CP-ctx-050 FMC-5 — the same discriminating check, over every IDENTITY-BEARING field a
    // projected compression record carries. A record carried byte-unchanged is exactly a set of
    // SOURCE message IDs sitting in a target sidecar, and without this sweep that defect is
    // invisible to verification: the graph would validate against itself and only fail later,
    // at render, against target raw.
    //
    // `forkLineage` is EXCLUDED, and the exclusion is the three-way classification rather than
    // an oversight. A hop's `sourceForkBoundary.lastCopiedMessageId` is REQUIRED to be a source
    // coordinate — it names the boundary in the source's own address space — so sweeping it
    // would fail every correct fork. `storedSummary` is excluded on the other ground: it is
    // opaque prose that may quote ID-shaped text, which stays byte-identical and is reported by
    // the soft pass below.
    const journalMessageIds: string[] = []
    for (const record of state.compressJournal ?? []) {
        if (record.kind !== "block-removal") journalMessageIds.push(record.anchorMessageId)
        if (record.kind === "exact-compress") {
            journalMessageIds.push(
                ...record.selectedSourceMessageIds,
                ...record.removableMessageIds,
                ...record.omittedMessageIds,
                ...record.retainedMessageIds,
                ...record.marginallyNewlyOmittedMessageIds,
                ...record.preserveEvidence.map((evidence) => evidence.parentMessageId),
            )
        }
        if (record.kind === "exact-compress" || record.kind === "block-removal") {
            journalMessageIds.push(record.authoredKey.messageId)
        }
        const commitMessageId = messageIdOfCommit(record.commit)
        if (commitMessageId) journalMessageIds.push(commitMessageId)
        for (const edge of record.consumedBlocks ?? []) journalMessageIds.push(edge.anchorMessageId)
    }
    checkMessageIDs("compressJournal", journalMessageIds, targetMessageIDs, sourceMessageIDs, hard)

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
 * CP-ctx-051 DD-13 removes the target flat replay cache before this boundary. Dropping
 * compression whole therefore means exactly the three journal-authority fields below; there is
 * no independently mapped omission cache left to clear or accidentally retain.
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
function reducedForkContextAwareness(awareness: CurrentSessionMetadata["contextAwareness"], targetMessages: WithParts[]): CurrentSessionMetadata["contextAwareness"] {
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
    const contextAwareness = awareness
        ? (({ postManagementBaseline, ...rest }) => {
              void postManagementBaseline
              return { ...rest, ...armed }
           })(awareness)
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
    return contextAwareness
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
 * CP-ctx-050 — the projected target compression state.
 *
 * `outcome` is a three-way disposition rather than a boolean because the three cases call for
 * three different responses, and collapsing any pair loses a user-visible distinction:
 *   - `none`    — there was nothing to carry (no source compression, or an empty copied
 *                 prefix). Silent, and NOT a failure; §5.5.
 *   - `carried` — the target holds the source's journal-authorized managed view. Silent.
 *   - `reduced` — the remap is sound but this compression history cannot be expressed in the
 *                 target. `reasons` says why, and the caller strips compression WHOLE.
 */
export interface ForkCompressionProjection {
    outcome: "carried" | "none" | "reduced"
    compressJournal: CompressJournal
    legacyCompressedMessageIds: string[]
    compressSummaries: CompressSummary[]
    nextCompressBlockId: number
    /** Compression-carry reasons; non-empty exactly when `outcome === "reduced"`. */
    reasons: string[]
    /** Ordinary attrition and prose diagnostics. Never a carry failure. */
    soft: string[]
    /** DD-2's authenticated boundary — the real last copied SOURCE message id. */
    lastCopiedSourceMessageId: string | null
}

/**
 * DD-2/C-2 — the copied boundary derived from evidence that was actually copied.
 *
 * `forkPoint` is EXCLUSIVE: opencode breaks before copying it (`session.ts:971-976`), and it is
 * absent entirely on a whole-session fork. The previous implementation authenticated the
 * excluded marker as `lastCopiedMessageId` and refused whole-session forks outright for want of
 * one. The maps plus target order are the controlling evidence in both cases, so this inverts
 * `messageIDMap` and takes the last target message that some source message maps onto.
 *
 * Returns null for an empty copied prefix, which is ordinary empty-prefix disposition — no
 * record, no floor entry and no minted lineage — rather than an error or a fabricated boundary.
 */
function deriveLastCopiedSourceMessageId(input: SessionForkInfo, targetMessages: WithParts[]): string | null {
    const sourceByTarget = new Map<string, string>()
    for (const [sourceId, targetId] of Object.entries(input.messageIDMap ?? {})) {
        if (typeof targetId === "string" && targetId) sourceByTarget.set(targetId, sourceId)
    }
    for (let index = targetMessages.length - 1; index >= 0; index--) {
        const targetId = targetMessages[index]?.info?.id
        if (typeof targetId !== "string" || !targetId) continue
        const sourceId = sourceByTarget.get(targetId)
        if (sourceId) return sourceId
    }
    return null
}

type RecordProjection =
    /** Expressible in the target. */
    | { status: "carried"; record: CompressJournalRecord }
    /** §5.2/FMC-2 — the operation's commit lies outside the copied prefix. Correct, not a loss. */
    | { status: "dropped" }
    /** The remap is sound but this record cannot be expressed. Compression carry fails WHOLE. */
    | { status: "failed"; reason: string }

interface ProjectionContext {
    input: SessionForkInfo
    target: ForkTargetIndex
    copiedCallIDs: Set<string>
    soft: string[]
    mapId: (sourceId: string) => string | null
    hopFor: (record: CompressJournalRecord) => ForkLineageHop
}

/**
 * §5.2's coupled-field rule, as ONE disposition over a global predicate.
 *
 * Every coupled array is filtered by the same "is this source ID in `messageIDMap`" test and
 * then mapped, preserving relative order and uniqueness. Doing it per field with an independent
 * dropping mapper is what manufactures an invalid graph: `omittedMessageIds` is an EQUALITY
 * against `removableMessageIds` unioned with each exact producer's own omissions
 * (`compress-journal.ts:555-584`), so a producer and its consumer must lose the SAME inherited
 * element. A global predicate gives that for free — filtering distributes over the union — while
 * a per-field `uniqueMap()` does not.
 */
function mapCoupledIds(ids: readonly string[], ctx: ProjectionContext): string[] {
    const out: string[] = []
    for (const id of ids) {
        const mapped = ctx.mapId(id)
        if (mapped) out.push(mapped)
    }
    return out
}

/**
 * §5.2 — consumed-edge anchors move through the same mapping as the producer's own anchor.
 *
 * Returns null when an edge anchor cannot be expressed. The caller turns that into a carry
 * failure rather than dropping the edge: dropping it is the silent block-resurrection defect
 * (`compress-journal.ts:243-285,889-943`), and the edge anchor is validated for equality against
 * the producer's, so an unmappable one means the producer is unmappable too.
 */
function mapConsumedEdges(
    edges: readonly ConsumedBlockEvidence[] | undefined,
    ctx: ProjectionContext,
): ConsumedBlockEvidence[] | null {
    const out: ConsumedBlockEvidence[] = []
    for (const edge of edges ?? []) {
        const anchorMessageId = ctx.mapId(edge.anchorMessageId)
        if (!anchorMessageId) return null
        // Numeric ID, producer kind and stored-summary fingerprint are IDENTITY, not host
        // coordinates, and are preserved verbatim (FMC-4).
        out.push({ ...edge, anchorMessageId })
    }
    return out
}

function projectExactRecord(record: ExactCompressCommitRecord, ctx: ProjectionContext): RecordProjection {
    // Commit survival FIRST (DD-3). A commit outside the copied prefix is a legitimate temporal
    // drop, and replay then makes the predecessor or raw form active in the target. Only after
    // it survives does an absent identity mean the projection is incomplete rather than that the
    // operation simply has not happened in this timeline.
    const commit = remapCommitBoundary(record.commit, ctx.input, ctx.target)
    if (!commit) return { status: "dropped" }

    const authoredKey = remapAuthoredKey(record.authoredKey, ctx.input, ctx.target)
    if (!authoredKey) {
        return {
            status: "failed",
            reason: `exact record b${record.createdBlockId} survives the copied prefix but its authored key cannot be expressed in the target`,
        }
    }
    // §5.2 — the anchor has a stronger role than an array member: it names the block and appears
    // in consumed-edge evidence, so a CARRIED producer must have one. Synthesizing it would
    // fabricate evidence; keeping the source coordinate would violate FMC-5.
    const anchorMessageId = ctx.mapId(record.anchorMessageId)
    if (!anchorMessageId) {
        return {
            status: "failed",
            reason: `exact record b${record.createdBlockId} survives the copied prefix but its anchor message was not copied`,
        }
    }

    const consumedBlocks = mapConsumedEdges(record.consumedBlocks, ctx)
    if (!consumedBlocks) {
        return {
            status: "failed",
            reason: `exact record b${record.createdBlockId} consumes a block whose anchor evidence cannot be expressed in the target`,
        }
    }

    // Retained callIDs are byte-identical (FMC-5) — opencode preserves them verbatim — so these
    // are FILTERED, never mapped. Absence is ordinary post-cleanup attrition and is logged
    // softly rather than failing carry: CJ-4.3 already tolerates an induced call absent from raw.
    const inducedOutputIds = record.inducedOutputIds.filter((callId) => ctx.copiedCallIDs.has(callId))
    const preserveEvidence = record.preserveEvidence
        .filter((evidence) => ctx.copiedCallIDs.has(evidence.callId) && ctx.mapId(evidence.parentMessageId))
        .map((evidence) => ({ ...evidence, parentMessageId: ctx.mapId(evidence.parentMessageId)! }))
    const droppedInduced = record.inducedOutputIds.length - inducedOutputIds.length
    const droppedEvidence = record.preserveEvidence.length - preserveEvidence.length
    if (droppedInduced > 0) {
        ctx.soft.push(`b${record.createdBlockId}: ${droppedInduced} induced output call(s) not copied`)
    }
    if (droppedEvidence > 0) {
        ctx.soft.push(`b${record.createdBlockId}: ${droppedEvidence} preserve-evidence entr(ies) not copied`)
    }

    return {
        status: "carried",
        record: {
            ...record,
            commit,
            authoredKey,
            anchorMessageId,
            selectedSourceMessageIds: mapCoupledIds(record.selectedSourceMessageIds, ctx),
            removableMessageIds: mapCoupledIds(record.removableMessageIds, ctx),
            omittedMessageIds: mapCoupledIds(record.omittedMessageIds, ctx),
            retainedMessageIds: mapCoupledIds(record.retainedMessageIds, ctx),
            marginallyNewlyOmittedMessageIds: mapCoupledIds(record.marginallyNewlyOmittedMessageIds, ctx),
            inducedOutputIds,
            preserveEvidence,
            consumedBlocks,
            forkLineage: [...record.forkLineage, ctx.hopFor(record)],
        },
    }
}

/**
 * A legacy record always survives (`legacy-unanchored` carries no commit proof to test), so its
 * only expressibility question is its anchor. An unmapped anchor DROPS the record; §5.3's
 * dependency-closure pass then turns that into a carry failure if some carried record consumed
 * it, which is the "drops only when no carried dependent requires it" half of §5.2's matrix.
 */
function projectLegacyRecord(record: LegacyCompressRecord, ctx: ProjectionContext): RecordProjection {
    const anchorMessageId = ctx.mapId(record.anchorMessageId)
    if (!anchorMessageId) return { status: "dropped" }

    const consumedBlocks = record.consumedBlocks ? mapConsumedEdges(record.consumedBlocks, ctx) : undefined
    if (record.consumedBlocks && !consumedBlocks) {
        return {
            status: "failed",
            reason: `legacy record b${record.createdBlockId} consumes a block whose anchor evidence cannot be expressed in the target`,
        }
    }

    return {
        status: "carried",
        record: {
            ...record,
            anchorMessageId,
            ...(consumedBlocks ? { consumedBlocks } : {}),
            forkLineage: [...record.forkLineage, ctx.hopFor(record)],
        },
    }
}

/**
 * CP-033 §4.5 — the non-creating arm. It anchors nothing and stores nothing, so there is no
 * anchor or summary to map and none may be fabricated; its whole topology is its consumed edges.
 * Skipping it must reactivate its consumed predecessor, which is exactly what replay does when
 * its commit does not survive — so a removal drops and carries by the same rule an exact record
 * does.
 */
function projectRemovalRecord(record: BlockRemovalRecord, ctx: ProjectionContext): RecordProjection {
    const commit = remapCommitBoundary(record.commit, ctx.input, ctx.target)
    if (!commit) return { status: "dropped" }

    const authoredKey = remapAuthoredKey(record.authoredKey, ctx.input, ctx.target)
    if (!authoredKey) {
        return {
            status: "failed",
            reason: `block-removal record b${record.createdBlockId} survives the copied prefix but its authored key cannot be expressed in the target`,
        }
    }
    const consumedBlocks = mapConsumedEdges(record.consumedBlocks, ctx)
    if (!consumedBlocks) {
        return {
            status: "failed",
            reason: `block-removal record b${record.createdBlockId} removes a block whose anchor evidence cannot be expressed in the target`,
        }
    }

    return {
        status: "carried",
        record: { ...record, commit, authoredKey, consumedBlocks, forkLineage: [...record.forkLineage, ctx.hopFor(record)] },
    }
}

/**
 * §5.4 — seal an UNSEALED bridge record in SOURCE coordinates, before any projection.
 *
 * `composeCompressionJournal` bridges a summary that no record covers into a `legacy-compress`
 * record carrying an EMPTY `originMigrationFingerprint` and an empty `recordIntegrityFingerprint`
 * (`compress-journal.ts:1137-1155`): the in-memory bridge has no floor evidence to bind and never
 * persists, so it declines to fabricate an origin it cannot reproduce. A fork DOES persist it, so
 * it has to be sealed — and WHERE it is sealed decides what the seal proves.
 *
 * Sealing after projection mints the "origin" over TARGET coordinates and the mapped target
 * floor, and leaves the appended hop's `sourceRecordIntegrityFingerprint` empty, because the hop
 * is minted from the record as it stood BEFORE sealing. Both are wrong in the same direction:
 * `types.ts:1167-1170` states the origin proof is "Immutable across forks — proves the ORIGINAL
 * candidate or migration", and an unauthenticated first hop proves nothing about where the record
 * came from.
 *
 * Sealed here instead, the origin binds the SOURCE anchor, the source summary bytes and the
 * converted legacy floor that accompanies the bridge. DD-13 has already run the same per-file
 * conversion used by resume, so a non-bounded bridge source has its old flat input unioned into
 * `legacyCompressedMessageIds` before this seal. The hop then carries a real source fingerprint,
 * and the origin survives
 * every later fork byte-identically, because `recomputeRecordIntegrity` passes it through
 * untouched.
 *
 * FMC-10 holds: `sealLegacyRecord` returns a new record and the source object is never mutated.
 */
function sealSourceBridgeRecords(
    journal: CompressJournal,
    source: JournalAuthorityPersistedSessionState,
): CompressJournal {
    const sourceFloor = source.legacyCompressedMessageIds ?? []
    return journal.map((record) => {
        if (record.kind !== "legacy-compress") return record
        // The bridge's exact signature. A PERSISTED legacy record can never look like this —
        // `validateJournalRecordShape` rejects an empty migration proof outright
        // (`migration.ts:208-215`) — so this reseals the bridge and nothing else. In particular
        // it does not re-derive a sound record's fingerprint, which §6.5's residual 2 records as
        // deliberately unchecked at fork time.
        const unsealed =
            record.recordIntegrityFingerprint === "" ||
            (record.originProof.kind === "legacy-migration" && record.originProof.originMigrationFingerprint === "")
        return unsealed ? sealLegacyRecord(record, sourceFloor) : record
    })
}

/**
 * CP-ctx-050 §5-§6 — project the source's managed compressed view into target host coordinates,
 * validate it, replay it, and derive the target's render caches from that replay.
 *
 * This replaces the legacy-only half of CP-038 §4.11 that was never built. The shape of the
 * repair is that the JOURNAL plus durable legacy floor are authority: records are projected and
 * validated as a graph, replayed against target raw, and only then do `compressSummaries` and the
 * high-water fall out of the result. The retired implementation mapped summaries and a flat
 * omission mirror independently, which let a legitimately dropped record leave its omissions
 * behind after its summary disappeared.
 */
/** Historical v6 test oracle only. Current graph projection is projectForkedOutputAuthorityCandidateGraph. */
export function projectForkedCompression(
    source: JournalAuthorityPersistedSessionState,
    input: SessionForkInfo,
    targetMessages: WithParts[],
): ForkCompressionProjection {
    // §5.1 step 2 — the SAME composition the live renderer and bind consume, so fork agrees with
    // renderer authority about what the source's managed view is. A residual bridged summary
    // arrives as an explicitly legacy-grade record, which makes the grade branch below
    // conservative by construction instead of letting an unrecorded summary pass as exact-only.
    //
    // A bridged record arrives UNSEALED, and is sealed here — in source coordinates, before it is
    // rewritten into the target's — so its origin proof and the lineage hop minted from it both
    // attest the source. See `sealSourceBridgeRecords`.
    const sourceJournal = sealSourceBridgeRecords(
        composeLegacyCompressionJournal({
            compressJournal: source.compressJournal ?? [],
            compressSummaries: source.compressSummaries ?? [],
        }),
        source,
    )
    const sourceFloorField = source.legacyCompressedMessageIds ?? []
    // CJ-2: a fork copies its source high-water and may only ever raise it, so a block ID is
    // never re-issued across a lineage — including the IDs of consumed, removed and undone
    // blocks, which is why this is computed over the whole SOURCE journal rather than the
    // carried subset.
    const nextCompressBlockId = Math.max(
        source.nextCompressBlockId ?? 1,
        ...(source.compressSummaries ?? []).map((summary) => summary.blockId + 1),
        ...sourceJournal.map((record) => record.createdBlockId + 1),
    )

    const soft: string[] = []
    const nothingToCarry = (
        outcome: "none" | "reduced",
        reasons: string[],
        lastCopiedSourceMessageId: string | null,
    ): ForkCompressionProjection => ({
        outcome,
        compressJournal: [],
        legacyCompressedMessageIds: [],
        compressSummaries: [],
        nextCompressBlockId,
        reasons,
        soft,
        lastCopiedSourceMessageId,
    })

    // §5.5 — an empty source journal AND floor is ordinary no-compression behaviour, not a
    // failure, and emits no warning.
    if (sourceJournal.length === 0 && sourceFloorField.length === 0) return nothingToCarry("none", [], null)

    const lastCopiedSourceMessageId = deriveLastCopiedSourceMessageId(input, targetMessages)
    // §5.5 / DD-2 — an empty copied prefix carries no record and mints no lineage boundary.
    if (lastCopiedSourceMessageId === null) return nothingToCarry("none", [], null)

    const mappingFingerprint = computeForkMappingFingerprint({
        sourceSessionId: input.sourceSessionID,
        targetSessionId: input.targetSessionID,
        sourceForkBoundary: { lastCopiedMessageId: lastCopiedSourceMessageId },
        messageIDMap: input.messageIDMap,
        partIDMap: input.partIDMap,
        copiedCallIDs: input.copiedCallIDs,
    })

    const ctx: ProjectionContext = {
        input,
        target: buildForkTargetIndex(targetMessages),
        copiedCallIDs: new Set(input.copiedCallIDs),
        soft,
        mapId: (sourceId) => {
            const mapped = input.messageIDMap[sourceId]
            return typeof mapped === "string" && mapped ? mapped : null
        },
        hopFor: (record) => ({
            sourceSessionId: input.sourceSessionID,
            targetSessionId: input.targetSessionID,
            sourceRecordIntegrityFingerprint: record.recordIntegrityFingerprint,
            // FMC-6 — the newest hop names THIS fork's actual source boundary. Earlier hops are
            // prior provenance and stay byte-identical.
            sourceForkBoundary: { lastCopiedMessageId: lastCopiedSourceMessageId, mappingFingerprint },
        }),
    }

    // §5.3 — ascending `createdBlockId`, which CJ-1 makes the causal order.
    const ordered = [...sourceJournal].sort((a, b) => a.createdBlockId - b.createdBlockId)
    const reasons: string[] = []
    const carried: CompressJournalRecord[] = []
    const carriedBlockIds = new Set<number>()
    let hasNonCarriedBlockProducer = false

    for (const record of ordered) {
        const projected =
            record.kind === "exact-compress"
                ? projectExactRecord(record, ctx)
                : record.kind === "block-removal"
                  ? projectRemovalRecord(record, ctx)
                  : projectLegacyRecord(record, ctx)
        if (projected.status === "failed") reasons.push(projected.reason)
        if (projected.status !== "carried") {
            if (createsBlock(record)) hasNonCarriedBlockProducer = true
            continue
        }
        carried.push(projected.record)
        carriedBlockIds.add(projected.record.createdBlockId)
    }

    // CP-ctx-051 DD-14 Rule S — L is deliberately provenance-free, so a partial boundary cannot
    // attribute its members once any block-producing record fails to cross. Reduce through
    // CP-050's existing safe and visible path rather than carry an omission without its summary.
    // Whole forks are untouched, and an empty L cannot strand floor authority.
    if (
        input.forkPoint !== undefined &&
        sourceFloorField.length > 0 &&
        hasNonCarriedBlockProducer
    ) {
        return nothingToCarry(
            "reduced",
            [
                "partial fork uses reduced compression carry because omitted-message history cannot be attributed across this fork boundary: the durable omission floor is non-empty and at least one compression record did not carry",
            ],
            lastCopiedSourceMessageId,
        )
    }

    // §5.3's dependency closure. A consumer legitimately dropped by commit survival imposes no
    // target dependency, but a CARRIED consumer whose producer is unprojectable is a carry
    // failure — never an edge to quietly remove, which would resurrect the consumed block.
    for (const record of carried) {
        for (const edge of record.consumedBlocks ?? []) {
            if (carriedBlockIds.has(edge.blockId)) continue
            reasons.push(
                `carried block b${record.createdBlockId} consumes b${edge.blockId}, which this fork cannot express`,
            )
        }
    }
    if (reasons.length > 0) return nothingToCarry("reduced", reasons, lastCopiedSourceMessageId)

    // §5.4 — reseal AFTER mapping, over the projected topology, commit and appended lineage.
    //
    // ONE formula for all three kinds, and no origin minting here. Origin proof is immutable
    // across forks (`types.ts:1167-1170`), so the only thing a fork may recompute is CURRENT
    // integrity; `recomputeRecordIntegrity` passes `originProof` through untouched. The one
    // record that arrives without an origin — the unjournaled-summary bridge — was sealed in
    // source coordinates before projection, where its origin can still attest the original.
    const legacyFloorEvidence = mapCoupledIds(sourceFloorField, ctx)
    const sealed: CompressJournal = carried.map((record) => ({
        ...record,
        recordIntegrityFingerprint: recomputeRecordIntegrity(record),
    }))

    // CP-ctx-051 §9.3.4 / R4-1 — conversion already classified every flat byte, so replay needs
    // only the mapped durable floor plus exact omissions inherited by CARRIED legacy successors.
    // Feed the shared helper the successors' requested edges: emitted ancestry would make its
    // missing-producer refusal unreachable. Walk the COMPOSED SOURCE journal, never `sealed`;
    // the carried subset may omit the exact producer whose complete array a legacy successor
    // absorbed, which is the `03f78f6` grading/autopsy lesson in its surviving form.
    const ancestryStartBlockIds = carried
        .filter((record): record is LegacyCompressRecord => record.kind === "legacy-compress")
        .flatMap((record) => (record.consumedBlocks ?? []).map((edge) => edge.blockId))
    const ancestry = collectExactAncestryOmissions(sourceJournal, ancestryStartBlockIds)
    if (ancestry.missingBlockIds.length > 0) {
        return nothingToCarry(
            "reduced",
            [
                `a carried legacy record inherits omissions from block(s) ` +
                    `${ancestry.missingBlockIds.map((id) => `b${id}`).join(", ")}, which the source journal does not hold`,
            ],
            lastCopiedSourceMessageId,
        )
    }
    const replayBase = unique([...legacyFloorEvidence, ...mapCoupledIds(ancestry.ids, ctx)])

    // §5.4 — validate the COMPLETE projected graph before replay, then replay and enforce
    // renderability against target raw. The two answer different questions: graph integrity
    // versus an executable target view.
    const targetRaw: RawMessageIndex = buildRawMessageIndex(targetMessages)
    const survives = (commit: CommitBoundary): boolean =>
        commitSurvives(commit, targetRaw, computeOrderedPartIdsFingerprint)
    let view
    try {
        validateCompressionGraph(sealed, { nextCompressBlockId, raw: targetRaw, commitSurvives: survives })
        view = deriveCompressionView({
            journal: sealed,
            legacyCompressedMessageIds: replayBase,
            raw: targetRaw,
            commitSurvives: survives,
            enforceRenderability: true,
        })
    } catch (error: any) {
        return nothingToCarry(
            "reduced",
            [`the projected target compression graph did not validate: ${error?.message ?? String(error)}`],
            lastCopiedSourceMessageId,
        )
    }

    // §6/DD-5 — the caches are replay PRODUCTS in stable numeric order, never independently
    // mapped authority.
    const compressSummaries = [...view.activeBlocks.entries()]
        .sort((a, b) => a[0] - b[0])
        .map((entry) => entry[1])

    return {
        outcome: "carried",
        compressJournal: sealed,
        // DD-13 / R4-1 — this is the target's durable legacy floor, not a transient render cache.
        // Conversion supplied source L; the only added exact IDs are those reached through a
        // carried legacy successor's ancestry. Persisting that absorbed term is what keeps the
        // successor's inherited omissions after the child later undoes the exact producer.
        // Ordinary exact record-local omissions remain replay products and never enter L.
        legacyCompressedMessageIds: replayBase,
        compressSummaries,
        nextCompressBlockId,
        reasons: [],
        soft,
        lastCopiedSourceMessageId,
    }
}

/**
 * The target raw prefix, indexed once. Every remap below resolves against THIS rather than
 * against the ID maps alone, because §2.14's ordinal/index evidence and CB-4's part-sequence
 * fingerprint are positions in the target's own history — ML-8's "recomputes target
 * `messageOrdinal`/`partIndex` evidence from the target raw prefix". The maps translate
 * addresses; the target decides what those addresses now mean.
 */
/**
 * CP-ctx-054 Addendum 1 Rev3, Lane 4B (2026-09-04) — EXPORTED, behavior unchanged, so the inert
 * output-authority fork-candidate engine (`./state/output-authority-fork-candidate.ts`) builds
 * its remap context through the SAME target index this module already builds and validates,
 * instead of a second hand-written index that could silently diverge from it (the
 * `recomputeRecordIntegrity`/`classifyLegacyRepresentation` precedent: two formulas that have
 * to agree are how they eventually disagree). No call site, signature, or behavior changes;
 * only visibility does.
 */
export interface ForkTargetIndex {
    ordinalById: Map<string, number>
    createdById: Map<string, number | undefined>
    partsById: Map<string, readonly any[]>
}

export function buildForkTargetIndex(targetMessages: WithParts[]): ForkTargetIndex {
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

/**
 * CP-ctx-054 Addendum 1 Rev3, Lane 4B (2026-09-04) — EXPORTED, behavior unchanged. §3.11.1's
 * numeric-floor fork remap must remap each ORDINARY (non-barrier) `ToolRevision` in a candidate
 * `ToolRevisionStream` exactly as this function already does for the live flat
 * `ToolRevisionJournal` — same commit-survival rule, same "an unmappable authored key drops the
 * revision, never strips it" rule (F-1's own reasoning above applies unchanged to the candidate
 * domain: a post-cutover revision without an authored key would read as a migrated legacy
 * baseline). Reusing this one function keeps that policy single-homed across both domains. No
 * call site, signature, or behavior changes; only visibility does.
 */
export function remapRevision(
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

/**
 * CP-ctx-054 Addendum 1 Rev3, Lane 4B (2026-09-04) — EXPORTED, behavior unchanged. A candidate
 * `MigrationBarrierRevision`'s `commit` is restricted to exactly the `legacy-message` /
 * `legacy-unanchored` kinds this function already switches on, and a candidate `ToolRevision`'s
 * `commit` is the full union — both remap through this ONE switch rather than a second,
 * candidate-only copy of its five cases. No call site, signature, or behavior changes; only
 * visibility does.
 */
export function remapCommitBoundary(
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

/**
 * CP-ctx-054 Addendum 1 Rev3, Lane 4B integration-review fix (2026-09-04) — EXPORTED, behavior
 * unchanged. The candidate-domain exact-record fork projection
 * (`./state/output-authority-fork-candidate.ts#projectForkedExactCandidateRecord`) must remap a
 * candidate `ExactCompressCommitRecordCandidate.authoredKey` through the SAME formula the live
 * `projectExactRecord` already uses for the live `ExactCompressCommitRecord`, including its
 * "an unmappable authored key fails the record, never silently strips it" consequence — an
 * exact record's `authoredKey` is REQUIRED (§2.3), so a caller must treat `null` here as "this
 * record cannot be expressed in the target", not as license to omit the field. No call site,
 * signature, or behavior changes; only visibility does.
 */
export function remapAuthoredKey(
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

function collectCallIDs(messages: WithParts[]): Set<string> {
    const result = new Set<string>()
    for (const msg of messages) {
        for (const part of msg.parts ?? []) {
            if ("callID" in part && typeof part.callID === "string") result.add(part.callID)
        }
    }
    return result
}

function checkUnique(field: string, values: readonly string[], hard: string[]): void {
    if (new Set(values).size !== values.length) hard.push(`${field} contains duplicate IDs`)
}

/**
 * The map direction `checkUnique` does not cover. A map may legitimately repeat a KEY only in
 * the sense that keys are unique by construction; what it must never do is send two source IDs
 * to one target ID, which would alias two messages' or parts' evidence together. Each colliding
 * target ID is named once, sorted, so the reason string is deterministic.
 */
function checkInjective(field: string, values: readonly string[], hard: string[]): void {
    const seen = new Set<string>()
    const collided = new Set<string>()
    for (const value of values) {
        if (seen.has(value)) collided.add(value)
        seen.add(value)
    }
    for (const value of [...collided].sort()) {
        hard.push(`${field} maps more than one source ID to target ID ${value}`)
    }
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
