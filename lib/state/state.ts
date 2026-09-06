import type { SessionState, ToolParameterEntry, WithParts, ManageOrigin } from "./types"
import type { Logger } from "../logger"
import {
    PERSISTED_VERSION,
    RESET_SEMANTICS_VERSION,
    consumeCompressionAuthorityConversion,
    loadSessionState,
    markPersistPending,
    saveSessionState,
} from "./persistence"
import type {
    DecodedPersistedSessionState,
    LegacyPersistedSessionState,
} from "./persistence"
import { PersistedStateError, REGION_STATE_VERSION, V4_CONVERSION_VERSION } from "./migration"
import {
    isSubAgentSession,
    findLastCompactionTimestamp,
    resetOnCompaction,
} from "./utils"
import { getLastUserMessage } from "../shared-utils"
import { setContextCount } from "./context-count"
import { restComposedPlan } from "./composed-plan"
import {
    LEGACY_STATS_EPOCH,
    buildOrdinaryCounterEpoch,
    hasLegacyOrdinaryArithmetic,
} from "./ordinary-counter-epoch"
import { validateAcceptedReadingBinding } from "./reading-provenance"
import type { OrdinaryCounterRegistry } from "../accounting/ordinary-body-counter"
import { LEGACY_ONLY_REGISTRY } from "../accounting/legacy-body-counter"
import { resolveEpochBodyCounter } from "./ordinary-accounting"

/**
 * Check session state for compaction events and update turn count.
 * Under the Map model, session-change detection is unnecessary — each
 * Map entry is session-specific. This function handles:
 * Compaction detection and state reset only. CP-ctx-051 §4.4 moves view-dependent step
 * chronology after raw-dependent migration and boundary-1 compression certification.
 */
export const checkSession = async (
    state: SessionState,
    logger: Logger,
    messages: WithParts[],
): Promise<void> => {
    const lastCompactionTimestamp = findLastCompactionTimestamp(messages)
    if (lastCompactionTimestamp > state.lastCompaction) {
        state.lastCompaction = lastCompactionTimestamp
        resetOnCompaction(state, logger)
        logger.info("Detected compaction - reset stale state", {
            timestamp: lastCompactionTimestamp,
        })
        // Persist the reset state to prevent stale pre-compaction state from loading on restart.
        // Awaited + checked (CP-038 §2.14 / DD-61 `required` half): `saveSessionState` never
        // rejects, so the former `.catch()` was dead code and a failed write was lost. This
        // runs inside the transform step, so the re-arm is retried by that step's own
        // coalesced flush (hooks.ts) rather than diverging from disk permanently.
        if (!(await saveSessionState(state, logger))) {
            logger.error("Failed to persist reset state", { sessionId: state.sessionId })
            markPersistPending(state, "compaction-reset-save-failed")
        }
    }
}

export function createSessionState(ordinaryCounters: OrdinaryCounterRegistry = LEGACY_ONLY_REGISTRY): SessionState {
    const state = {
        ordinaryCounterpart: { current: null, baseline: null },
        sessionId: null,
        isSubAgent: false,
        agentName: undefined,
        modelId: undefined,
        manage: {
            toolIds: new Set<string>(),
            origins: new Map(),
            revisions: {},
            regionRevisions: {},
            regionEvidence: {},
        },
        compressSummaries: [],
        compressJournal: [],
        // CJ-2: first allocatable block ID. A genuinely new unrelated session starts fresh;
        // a fork copies the source high-water unchanged.
        nextCompressBlockId: 1,
        legacyCompressedMessageIds: [],
        stats: {
            manageTokenCounter: 0,
            totalManageTokens: 0,
        },
        toolParameters: new Map<string, ToolParameterEntry>(),
        toolIdList: [],
        manageableIdMap: new Map<string, string>(),
        manageableIdMapFrozen: false,
        asyncRegionListMap: new Map(),
        extractDistillReplacements: new Map<string, string>(),
        stagedOps: [],
        // CQ-10: the resting/closed value, never an absence.
        composedPlan: { valid: true, empty: true, displaySummaries: [] },
        planGeneration: 0,
        stagedPrimaryTargets: new Set<string>(),
        executeCompletedPendingExit: false,
        messageRefs: { byRawId: new Map(), byRef: new Map(), nextRef: 0 },
        lastManagementSucceeded: false,
        lastStepHadManagementTool: false,
        stepsSinceManagement: 0,
        cooldownPending: false,
        lastUserMessageId: null,
        managementActivityGeneration: 0,
        turnBoundaryGeneration: null,
        turnBoundaryVoluntary: false,
        turnHasUnresolvedManagementRetry: false,
        lastObservedTerminalAssistantId: null,
        turnBoundaryExit: false,
        lastCompaction: 0,
        currentStep: 0,
        variant: undefined,
        modelContextLimit: undefined,
        modelInputLimit: undefined,
        modelLimitsFor: null,
        ordinaryReadingIdentity: null,
        ordinaryRequestObservations: new Map(),
        acceptedReadingBinding: null,
        ordinaryCounterEpoch: null,
        contextAwareness: {
            lastTokenCount: null,
            lastTokenCountProvenance: null,
            lastUsagePct: null,
            overflowReasoningCarry: 0,
            activated: false,
            criticalActive: false,
            managementPhaseActive: false,
            advisoryShown: false,
            managementPhaseShown: false,
            criticalShown: false,
            usableCapacity: null,
            managementCycleCount: 0,
            lastManagementTimestamp: null,
            postManagementBaseline: null,
        },
        // === ICM v2.0 State Fields ===
        assessmentCheckpointActive: false,
        checkpointEpoch: 0,
        initManagementUsedThisEpoch: false,
        initControlRecord: null,
        managementEntryTokenCount: 0,
        assessmentStepCounter: 0,
        assessmentCompletePending: false,
        accumulationCounter: 0,
        accumulationAnchor: undefined,
        promotedCallIds: new Set<string>(),
        phaseReason: null,
        allPromoted: false,
        resetActive: false,
        resetCount: 0,
        capacityManagementOccurred: false,
        resetNoticeShown: false,
        enrolledContextAwareness: undefined,
        resolvedMode: undefined,
        lastExitTier: null,
        phaseHadManagementTool: false,
        managementListInitialized: false,
        entryListLines: [],
        entryListOverflow: "",
        cliManagementOccurredLastStep: false,
        overflowWithheldCallIds: new Set<string>(),
        overflowWithheldOutputs: new Map(),
        overflowWithheldRegionKeys: new Set<string>(),
        overflowWithheldRegions: new Map(),
        overflowEventThisStep: false,
        overflowBoundEffects: { fullProjectionRequired: false, growthCharge: 0 },
        overflowQueueAppliedThisStep: undefined,
        lastOverflowProjection: undefined,
            compactionMisconfigWarned: false,
            overflowMarginConfigWarned: false,
            pendingDegradeWarnings: 0,
            pendingUnrenderableBlockIds: [],
            unrenderableBlocksWarned: new Set<number>(),
        // CP-ICM-capacity-list-refresh transients (phase-local, NOT persisted)
        manageableListSurfacedRefs: new Set<string>(),
        capacitySurfaceCounter: 0,
        capacityRearmCount: 0,
        // Persistence transients (NOT persisted)
        persistPending: false,
        persistPendingReason: undefined,
        persistFailedOutstanding: false,
        accumulationNeedsDerive: false,
        accumulationAnchorNeedsReset: false,
        postManagementBaselineNeedsValidation: false,
        legacyPersistedMigrationPending: false,
        pendingLegacyManageMessageIds: null,
        regionReconciliationPending: false,
        persistedStateUnreadable: null,
        persistedStateUnreadableShown: false,
        // CP-ICM-cache-injection-gating transients (NOT persisted)
        isNewTurnThisStep: false,
        managementPhaseEntryThisStep: false,
        managementPhaseActiveLastStep: false,
        managementStatusDueThisStep: false,
    } as unknown as SessionState
    // Process capability is deliberately absent from snapshots, JSON, equality/census tools,
    // and structuredClone. Production projections that execute arithmetic copy it explicitly.
    Object.defineProperty(state, "ordinaryCounters", {
        value: ordinaryCounters,
        writable: true,
        configurable: true,
        enumerable: false,
    })
    return state
}

export function resetSessionState(state: SessionState): void {
    // Process capability survives reset; its per-session witness does not.
    state.ordinaryCounterpart = { current: null, baseline: null }
    state.sessionId = null
    state.isSubAgent = false
    state.agentName = undefined
    state.modelId = undefined
    state.manage = {
        toolIds: new Set<string>(),
        origins: new Map(),
        revisions: {},
        regionRevisions: {},
        regionEvidence: {},
    }
    state.compressSummaries = []
    state.compressJournal = []
    state.legacyCompressedMessageIds = []
    // A genuinely new unrelated session starts fresh (CJ-2). This is whole-state reset for a
    // NEW session — not `icm-cmd reset` and not compaction retirement, both of which must
    // preserve the high-water.
    state.nextCompressBlockId = 1
    // §6.1 totality: a whole-state reset ends with no staged intents, so the plan rests.
    // `planGeneration` advances rather than resetting to 0 — it identifies plan revisions
    // within a process, and reusing a generation number a stale candidate might still carry
    // is the one thing a revalidation identity must never do.
    restComposedPlan(state)
    state.stats = {
        manageTokenCounter: 0,
        totalManageTokens: 0,
    }
    state.toolParameters.clear()
    state.toolIdList = []
    state.manageableIdMap = new Map<string, string>()
    state.manageableIdMapFrozen = false
    state.asyncRegionListMap = new Map()
    state.extractDistillReplacements = new Map<string, string>()
    state.stagedOps = []
    state.stagedPrimaryTargets = new Set<string>()
    state.executeCompletedPendingExit = false
    state.messageRefs = { byRawId: new Map(), byRef: new Map(), nextRef: 0 }
    state.lastManagementSucceeded = false

    state.lastStepHadManagementTool = false
    state.stepsSinceManagement = 0
    state.cooldownPending = false
    state.lastUserMessageId = null
    state.managementActivityGeneration = 0
    state.turnBoundaryGeneration = null
    state.turnBoundaryVoluntary = false
    state.turnHasUnresolvedManagementRetry = false
    state.lastObservedTerminalAssistantId = null
    state.turnBoundaryExit = false
    state.lastCompaction = 0
    state.currentStep = 0
    state.variant = undefined
    state.modelContextLimit = undefined
    state.modelInputLimit = undefined
    state.modelLimitsFor = null
    state.ordinaryReadingIdentity = null
    state.ordinaryRequestObservations.clear()
    state.acceptedReadingBinding = null
    state.ordinaryCounterEpoch = null
    state.contextAwareness = {
        lastTokenCount: null,
        lastTokenCountProvenance: null,
        lastUsagePct: null,
        overflowReasoningCarry: 0,
        activated: false,
        criticalActive: false,
        managementPhaseActive: false,
        advisoryShown: false,
        managementPhaseShown: false,
        criticalShown: false,
        usableCapacity: null,
        managementCycleCount: 0,
        lastManagementTimestamp: null,
        postManagementBaseline: null,
    }
    // === ICM v2.0 State Fields ===
    state.assessmentCheckpointActive = false
    state.checkpointEpoch = 0
    state.initManagementUsedThisEpoch = false
    state.initControlRecord = null
    state.managementEntryTokenCount = 0
    state.assessmentStepCounter = 0
    state.assessmentCompletePending = false
    state.accumulationCounter = 0
    state.accumulationAnchor = undefined
    state.promotedCallIds = new Set<string>()
    state.phaseReason = null
    state.allPromoted = false
    state.resetActive = false
    state.resetCount = 0
    state.capacityManagementOccurred = false
    state.resetNoticeShown = false
    state.enrolledContextAwareness = undefined
    state.resolvedMode = undefined
    state.lastExitTier = null
    state.phaseHadManagementTool = false
    state.managementListInitialized = false
    state.entryListLines = []
    state.entryListOverflow = ""
    state.cliManagementOccurredLastStep = false
    state.overflowWithheldCallIds = new Set<string>()
    state.overflowWithheldOutputs = new Map()
    state.overflowWithheldRegionKeys = new Set<string>()
    state.overflowWithheldRegions = new Map()
    state.overflowEventThisStep = false
    state.overflowBoundEffects = { fullProjectionRequired: false, growthCharge: 0 }
    state.overflowQueueAppliedThisStep = undefined
    state.lastOverflowProjection = undefined
        state.compactionMisconfigWarned = false
        state.overflowMarginConfigWarned = false
        state.pendingDegradeWarnings = 0
        state.pendingUnrenderableBlockIds = []
        // Cleared with the journals this reset retires: a block that no longer exists cannot
        // be re-reported, and a later block reusing an ID must not inherit its silence.
        state.unrenderableBlocksWarned = new Set<number>()
    // CP-ICM-capacity-list-refresh transients (phase-local, NOT persisted)
    state.manageableListSurfacedRefs = new Set<string>()
    state.capacitySurfaceCounter = 0
    state.capacityRearmCount = 0
    // Persistence transients (NOT persisted)
    state.persistPending = false
    state.persistPendingReason = undefined
    // Whole-state reset for a NEW session, so prior persistence health is irrelevant.
    // Deliberately NOT cleared by the compaction reset (`utils.ts`): compaction does not
    // repair a failing disk, and clearing health there would falsely claim recovery. It
    // self-clears on the next successful flush.
    state.persistFailedOutstanding = false
    state.accumulationNeedsDerive = false
    state.accumulationAnchorNeedsReset = false
    state.postManagementBaselineNeedsValidation = false
    state.legacyPersistedMigrationPending = false
    state.pendingLegacyManageMessageIds = null
    state.persistedStateUnreadable = null
    state.persistedStateUnreadableShown = false
    // CP-ICM-cache-injection-gating transients (NOT persisted)
    state.isNewTurnThisStep = false
    state.managementPhaseEntryThisStep = false
    state.managementPhaseActiveLastStep = false
    state.managementStatusDueThisStep = false
}

/**
 * Ensure a session state is initialized with persisted data.
 * Under the Map model, this is called when creating a new Map entry.
 * Tool code also calls this as a safety net — it returns early
 * if the session is already initialized (sessionId matches).
 */
export async function ensureSessionInitialized(
    state: SessionState,
    sessionId: string,
    logger: Logger,
    messages?: WithParts[],
): Promise<void> {
    if (state.sessionId === sessionId) {
        // §4.12 row 4: a session whose saved state was REFUSED must not be operated on from
        // an empty restore. Tools reach this as their safety net, so refusing here is what
        // makes them fail closed rather than manage a conversation ICM cannot account for.
        if (state.persistedStateUnreadable) throw new Error(state.persistedStateUnreadable)
        return
    }

    logger.info("session ID = " + sessionId)
    logger.info("Initializing session state", { sessionId: sessionId })

    resetSessionState(state)
    state.sessionId = sessionId

    if (messages) {
        state.lastCompaction = findLastCompactionTimestamp(messages)
    }

    await restoreFromPersistence(state, sessionId, logger)
    if (state.persistedStateUnreadable) throw new Error(state.persistedStateUnreadable)
}

/**
 * Restore session state from persisted data on disk.
 * Separated from ensureSessionInitialized for use in compaction-restart recovery.
 */
export async function restoreFromPersistence(
    state: SessionState,
    sessionId: string,
    logger: Logger,
): Promise<DecodedPersistedSessionState | null> {
    let persisted: DecodedPersistedSessionState | null
    try {
        persisted = await loadSessionState(sessionId, logger)
    } catch (error) {
        if (!(error instanceof PersistedStateError)) throw error
        // §4.12 row 4. The refusal happened before any field below was assigned, so live
        // state is untouched rather than half-built — and it must STAY that way: continuing
        // from an empty restore is the "silently initialize empty/raw" the row forbids.
        // The transform and `ensureSessionInitialized` refuse while this is set.
        state.persistedStateUnreadable = error.message
        logger.error("Refusing to load persisted session state", {
            sessionId,
            detail: error.detail,
        })
        return null
    }
    if (persisted === null) {
        return null
    }
    const compressionAuthorityConverted = consumeCompressionAuthorityConversion(persisted)

    // §16: a pre-v4 file must be CONVERTED, not merely read. The conversion needs the raw
    // messages (its output table reads each part's form and status), which this function
    // does not have, so it is armed here and run once at the first reconciliation. Until
    // then no snapshot may claim the converted version — see `snapshotPersistedSessionState`.
    //
    // CP-036 §8.1 — keyed on `V4_CONVERSION_VERSION`, NOT `PERSISTED_VERSION`. This flag means
    // "this file still needs the v3→v4 conversion", which is a statement about ONE conversion,
    // not about currency. Keyed on the current version instead, the v4→v5 bump would re-arm it
    // for every already-converted v4 file and hand it to `migratePersistedStateToV4`, which
    // would overwrite the exact compression journal with legacy skeletons.
    const persistedVersion = persisted.persistedVersion ?? 0
    state.legacyPersistedMigrationPending = persistedVersion < V4_CONVERSION_VERSION
    state.pendingLegacyManageMessageIds = state.legacyPersistedMigrationPending
        ? [...((persisted as LegacyPersistedSessionState).manage.messageIds ?? [])]
        : null

    state.manage = {
        toolIds: new Set(persisted.manage.toolIds || []),
        origins: new Map(Object.entries(persisted.manage?.origins ?? {})) as Map<
            string,
            ManageOrigin
        >,
        // v4 authority. A pre-v4 file has none and gets `{}` here, then the §16 migration
        // seeds it form-aware from `manage.toolIds` + `extractDistillReplacements` at first
        // reconciliation. A valid v4 file's store is restored as it stands — including an
        // empty one, which §4.12 makes authoritative rather than a prompt to remigrate.
        revisions: { ...(persisted.manage?.revisions ?? {}) },
        // CP-040 §5.2 (lane B4) — RESTORED FROM v6, empty below it.
        //
        // Keyed on `REGION_STATE_VERSION`, never on `PERSISTED_VERSION`, for CP-036 §8.1's
        // reason: "does this file carry region state?" is not "is this file current?", and the
        // two stop coinciding at the next bump. A v5 file has neither key, and `{}` is the
        // TRUTH about it rather than a fallback — nothing converts into this store, because
        // every region revision that can exist is authored post-v6.
        //
        // The stored witness is NOT trusted by being restored here (§5.4: "a persisted witness
        // is never trusted as a claim"). This loader has no raw messages — the same reason the
        // §16 conversion cannot run in it — so re-derivation and quarantine belong to the first
        // reconciliation against fresh raw, and `regionEvidenceMatches` is the comparison. What
        // this line restores is a graph already proven WELL-FORMED by `validatePersistedV4`,
        // which is a different question from proven CURRENT.
        ...(persistedVersion >= REGION_STATE_VERSION
            ? {
                  regionRevisions: { ...(persisted.manage?.regionRevisions ?? {}) },
                  regionEvidence: { ...(persisted.manage?.regionEvidence ?? {}) },
              }
            : { regionRevisions: {}, regionEvidence: {} }),
    }
    // CP-040 §5.4 — arm the witness re-derivation, but ONLY for a graph that has something to
    // re-derive. Gated on non-emptiness rather than on the version so the ordinary session (and
    // every session until B5's writer lands) pays nothing: an empty graph has no witness to
    // check, and arming it there would run a classification pass over every message to answer a
    // question with no subject.
    state.regionReconciliationPending = Object.keys(state.manage.regionEvidence).length > 0
    state.compressSummaries = persisted.compressSummaries || []
    state.compressJournal = [...(persisted.compressJournal ?? [])]
    state.legacyCompressedMessageIds = [...(persisted.legacyCompressedMessageIds ?? [])]
    // CJ-2 RESTART BRIDGE, completed: the persisted high-water is now a FLOOR, not the
    // source, and BOTH terms are load-bearing.
    //
    // The persisted counter alone is not enough: a pre-v4 file carries none, and a v4 file
    // written by a build that failed mid-session could lag. The active blocks alone are not
    // enough either, and that is the CJ-2 trap — `max(active)+1` is precisely the inversion
    // §2.15 records as a defect, because a CONSUMED or UNDONE block leaves the active set
    // while its ID must never be reused. Taking the maximum keeps the stronger guarantee
    // from whichever side holds it.
    state.nextCompressBlockId = Math.max(
        state.nextCompressBlockId,
        persisted.nextCompressBlockId ?? 0,
        ...state.compressSummaries.map((summary) => summary.blockId + 1),
    )
    // DD-2/B1: rebuild extract-distill replacements (presence-guarded; absent → empty Map,
    // identical to pre-CP). Restored in the same snapshot as manage.toolIds so the transform
    // re-applies the distillation (apply-management.ts applyExtractDistillReplacements before
    // removeManagedToolOutputs) instead of overwriting it with the bare stub — the §1.2 fix.
    state.extractDistillReplacements = new Map(
        Object.entries(persisted.extractDistillReplacements ?? {}),
    )
    const validatedBinding = validateAcceptedReadingBinding(
        persisted.acceptedReadingBinding,
        persisted.ordinaryCounterEpoch,
        sessionId,
    )
    const restoredCounter = validatedBinding
        ? resolveEpochBodyCounter(state, persisted.ordinaryCounterEpoch)
        : null
    const bindingArithmeticMatches =
        validatedBinding !== null &&
        restoredCounter !== null &&
        buildOrdinaryCounterEpoch(validatedBinding.identity, restoredCounter) ===
            persisted.ordinaryCounterEpoch
    // Identity evidence and arithmetic availability are independent. A valid old-profile binding
    // may identify the same historical reading, but its unavailable BODY descriptor cannot restore
    // an active epoch or numeric continuity.
    state.acceptedReadingBinding = validatedBinding
    state.ordinaryCounterEpoch = bindingArithmeticMatches ? persisted.ordinaryCounterEpoch! : null
    state.ordinaryReadingIdentity = null
    state.ordinaryRequestObservations.clear()
    // Bare pre-binding v6 may carry ONLY incumbent legacy arithmetic. A malformed evidence
    // record or an old modern descriptor is not a legacy migration witness.
    const boundCurrentArithmetic = bindingArithmeticMatches
    const epochTotals =
        persisted.stats?.epochTotals && typeof persisted.stats.epochTotals === "object"
            ? persisted.stats.epochTotals
            : {}
    const resumedModern =
        state.ordinaryCounterEpoch !== null &&
        !hasLegacyOrdinaryArithmetic(state.ordinaryCounterEpoch)
            ? epochTotals[state.ordinaryCounterEpoch]
            : undefined
    state.stats = {
        manageTokenCounter: resumedModern?.manageTokenCounter ?? persisted.stats?.manageTokenCounter ?? 0,
        totalManageTokens: resumedModern?.totalManageTokens ?? persisted.stats?.totalManageTokens ?? 0,
        counterEpoch: resumedModern ? state.ordinaryCounterEpoch! : persisted.stats?.counterEpoch ?? LEGACY_STATS_EPOCH,
        ...(Object.keys(epochTotals).length > 0 ? { epochTotals: { ...epochTotals } } : {}),
    }
    const mayRestoreBaseline =
        (boundCurrentArithmetic && hasLegacyOrdinaryArithmetic(state.ordinaryCounterEpoch)) ||
        (persisted.acceptedReadingBinding === undefined &&
            (persisted.ordinaryCounterEpoch === undefined ||
                hasLegacyOrdinaryArithmetic(persisted.ordinaryCounterEpoch)))
    if (persisted.contextAwareness?.usableCapacity != null) {
        state.contextAwareness.usableCapacity = persisted.contextAwareness.usableCapacity
    }
    if (persisted.contextAwareness?.activated === true) {
        state.contextAwareness.activated = true
    }
    if (persisted.contextAwareness?.criticalActive === true) {
        state.contextAwareness.criticalActive = true
    }
    // §9.4 F2-FIRST-PROJECTION — restore the inherited-reading cutoff.
    //
    // This read-back is the point of persisting it at all: the only writer is the reduced-carry
    // fork, which writes a sidecar that a DIFFERENT session later loads. Without this line it
    // would be written and never observed — the failure mode the persisted-literal cascade note
    // exists to prevent, arriving from the read side instead of the write side.
    //
    // Second line of defence, not the first. `validatePersistedV4` REFUSES a malformed present
    // cutoff outright, because presence is evidence the correction was owed and degrading it to
    // absence picks the under-projecting branch. This guard exists for the paths that validator
    // does not cover — a pre-v4 file, or any future caller reaching restore directly — and it
    // matches the validator's rule exactly so the two can never disagree about what is
    // acceptable. Negative is rejected as well as non-finite: a host creation timestamp is
    // never negative, and a negative would compare as older than every real reading and
    // silently disable the correction it was written to carry.
    const cutoff = persisted.contextAwareness?.inheritedReadingCutoff
    if (typeof cutoff === "number" && Number.isSafeInteger(cutoff) && cutoff >= 0) {
        state.contextAwareness.inheritedReadingCutoff = cutoff
    }
    // managementPhaseActive intentionally NOT restored from persistence.
    // Its companion fields (stepsSinceManagement, cooldownPending, lastStepHadManagementTool)
    // are not persisted, so restoring only the active flag creates an inconsistent state machine.
    // The phase will correctly re-enter via updateContextUsage() when thresholdPct >= 90%.
    // CAVEAT (S83-A): that re-entry holds only for mode-cyclic / capacity-threshold phases. A
    // mode-optimize phase entered via the optimization checkpoint at SUB-threshold utilization
    // does NOT re-enter on resume — capacity re-entry cannot fire below threshold, and
    // `icm-cmd init-management` is epoch-locked (initManagementUsedThisEpoch is persisted + restored),
    // so management is unavailable until the next accumulation checkpoint. This is an ACCEPTED
    // limitation (rare — requires a restart mid-management-phase; minor; the phase is dropped,
    // not stuck, and self-recovers at the next checkpoint), not a bug to fix here.
    if (persisted.contextAwareness?.managementCycleCount != null) {
        state.contextAwareness.managementCycleCount =
            persisted.contextAwareness.managementCycleCount
    }
    if (persisted.contextAwareness?.lastManagementTimestamp != null) {
        state.contextAwareness.lastManagementTimestamp =
            persisted.contextAwareness.lastManagementTimestamp
    }
    // CP-ICM-sticky-baseline-accounting: rehydrate the post-management baseline (presence-
    // guarded, mirroring accumulationAnchor DD-1). A resume landing mid-hold would otherwise
    // re-scan the stale pre-management message and reproduce the bug. Provisionally seed
    // lastTokenCount/lastUsagePct so the first transform doesn't momentarily expose the stale
    // scan before the discriminator runs. managementPhaseActive is NOT restored from it (§2.6 —
    // accounting continuity, not phase license). Anchor presence is validated on the first
    // transform (MED-2 flag) since restore has no message array here.
    if (mayRestoreBaseline && persisted.contextAwareness?.postManagementBaseline?.active) {
        const pb = persisted.contextAwareness.postManagementBaseline
        // CP-ICM-reasoning-token-overflow-accounting (§2.3 / C10): the baseline's
        // overflowReasoningCarry is the ONLY provenance for R_prev (the reasoning absent from the
        // baseline's source reading) across a resume/restart. A pre-CP baseline (PERSISTED_VERSION
        // <= 2, or a fork of one) carries no such field, so R_prev is UNRECOVERABLE. Seeding the
        // carry to 0 would supply only the anchor's later reasoning and silently drop R_prev
        // (5-30K) → the first held request under-projects → crash. FAIL-SAFE: discard the stale
        // baseline (do NOT default the carry to 0). The next clean scan then reads a raw —
        // possibly stale-high but conservatively SAFE (over-projecting) — reading, and the
        // discriminator re-arms a fresh, carry-bearing baseline on the next management op.
        if (typeof pb.overflowReasoningCarry !== "number") {
            state.contextAwareness.postManagementBaseline = null
            state.contextAwareness.overflowReasoningCarry = 0
            // Uniform one-shot handling/logging (baseline already null → validate is a no-op clear).
            state.postManagementBaselineNeedsValidation = true
        } else {
            state.contextAwareness.postManagementBaseline = {
                active: true,
                baselineCount: pb.baselineCount,
                baselineUsagePct: pb.baselineUsagePct,
                anchorMessageId: pb.anchorMessageId,
                anchorCreatedAt: pb.anchorCreatedAt,
                overflowReasoningCarry: pb.overflowReasoningCarry,
            }
            setContextCount(state, {
                count: pb.baselineCount,
                usagePct: pb.baselineUsagePct,
                provenance: "derived",
                counterpart: {
                    kind: "paired",
                    legacyCount: pb.baselineCount,
                    source: "hold",
                    baseline: {
                        kind: "set",
                        anchorMessageId: pb.anchorMessageId,
                        anchorCreatedAt: pb.anchorCreatedAt,
                    },
                },
            })
            // Seed the live carry from the baseline's field (present — including a 0 written by
            // this build), rehydrating the normal regime (lastTokenCount + carry = overflow base).
            state.contextAwareness.overflowReasoningCarry = pb.overflowReasoningCarry
            state.postManagementBaselineNeedsValidation = true
        }
    }
    state.overflowWithheldCallIds = new Set(persisted.overflowWithheldCallIds ?? [])
    state.overflowWithheldOutputs = new Map(Object.entries(persisted.overflowWithheldOutputs ?? {}))
    // CP-040 §4.7 — the async-region sibling. Absent in a pre-B7b sidecar, which restores empty:
    // a session with no record of having withheld a region has not withheld one, and the first
    // transform's reapply walk finds nothing to reapply. No reconciliation is owed on top of
    // that, because the walk already clears any key whose callback no longer classifies.
    state.overflowWithheldRegionKeys = new Set(persisted.overflowWithheldRegionKeys ?? [])
    state.overflowWithheldRegions = new Map(Object.entries(persisted.overflowWithheldRegions ?? {}))
    // The staged management queue is process-local/phase-local and is never persisted.
    // A restored process always starts with an empty queue by construction.
    state.stagedOps = []
    state.stagedPrimaryTargets = new Set<string>()
    state.executeCompletedPendingExit = false
    state.managementActivityGeneration = 0
    state.turnBoundaryExit = false
    state.turnBoundaryGeneration = null
    state.turnBoundaryVoluntary = false
    state.turnHasUnresolvedManagementRetry = false
    state.lastObservedTerminalAssistantId = null
    state.overflowQueueAppliedThisStep = undefined
    // messageRefs is NOT restored (DD-5/B6) — assignMessageRefs rebuilds it
    // deterministically from the current messages each transform; nothing persisted
    // references the msgNNNN labels, so re-deriving avoids stale-alias accumulation.

    // Restore subagent metadata for compaction-restart recovery
    if (persisted.isSubAgent != null) {
        state.isSubAgent = persisted.isSubAgent
    }
    if (persisted.agentName != null) {
        state.agentName = persisted.agentName
    }

    // === ICM v2.0 persisted fields ===
    // checkpointEpoch, resetCount: session-lifetime diagnostic counters (survive compaction).
    // resetCount is a MIXED, non-authorizing diagnostic — see its declaration in types.ts;
    // never infer reset history or authority from a restored value.
    // accumulationCounter, capacityManagementOccurred: management state continuity
    // Other v2 fields (assessmentCheckpointActive, phaseReason, managementEntryTokenCount,
    // promotedCallIds, etc.) are NOT persisted — per-phase scope or management-phase-dependent
    // (same rationale as managementPhaseActive above).
    if (persisted.checkpointEpoch != null) {
        state.checkpointEpoch = persisted.checkpointEpoch
    }
    if (persisted.resetCount != null) {
        state.resetCount = persisted.resetCount
    }
    // accumulationCounter is DERIVED, not restored (DD-1/B5): restore the anchor and flag
    // the first post-resume step to recompute the counter in updateContextUsage as
    // max(0, count - accumulationAnchor). Anchor-absent (legacy/never-flushed file) → do
    // NOT derive (leaves the counter at its 0 default, anchor re-seeded at session-start) —
    // this is the guard that prevents max(0, count - undefined) → NaN.
    if (
        boundCurrentArithmetic &&
        hasLegacyOrdinaryArithmetic(state.ordinaryCounterEpoch) &&
        persisted.accumulationAnchor != null
    ) {
        state.accumulationAnchor = persisted.accumulationAnchor
        state.accumulationNeedsDerive = true
    } else if (persisted.accumulationAnchor != null) {
        // An old-v6 anchor has no proved currency. Preserve no numeric derivation from it.
        state.accumulationCounter = 0
        state.accumulationAnchor = undefined
        state.accumulationNeedsDerive = false
        state.accumulationAnchorNeedsReset = true
    }
    // CP-036 §8.1 — the two reset fields restore ONLY from a snapshot written at the repaired
    // semantics version. A pre-repair value carries the old exit-time meaning (R-3/R-15): it
    // could have been set by a capacity phase that managed NOTHING, so honouring it would let
    // a broken record become repaired authority across a restart. Below that version both keep
    // their `false` defaults, and nothing is inferred from `resetCount`, cycle counts, phase
    // reason, or overlays.
    const resetFieldsRestorable = persistedVersion >= RESET_SEMANTICS_VERSION
    if (resetFieldsRestorable && persisted.capacityManagementOccurred != null) {
        state.capacityManagementOccurred = persisted.capacityManagementOccurred
    }
    // DD-3/B2: pair-persisted one-shot gates — restore each ONLY when its partner latch is
    // present. A fresh-schema snapshot carries both together; a legacy/partial file safely
    // defaults them to false (matches pre-CP behavior). Prevents a 2nd same-epoch
    // init-management and E.12 re-injection after resume. NOTE the scope: this pairing rule
    // governs the INIT latch. It no longer governs reset re-eligibility, which CP-036 moved to
    // the shared predicate; the reset latch is presentation-only (DD-2) and restores by the
    // separate value test below.
    if (persisted.checkpointEpoch != null && persisted.initManagementUsedThisEpoch != null) {
        state.initManagementUsedThisEpoch = persisted.initManagementUsedThisEpoch
        // §4.12 QF-3 — the record travels with the latch it repairs, under the same pairing
        // rule and for a sharper reason than the latch has: DD-40 scopes the record by
        // `checkpointEpoch`, so a record restored without its scope key could not be tested
        // for currency and would be indistinguishable from a stale one. Restored only
        // alongside its scope, or not at all.
        if (persisted.initControlRecord != null) {
            state.initControlRecord = persisted.initControlRecord
        }
    }
    // CP-036 R-16 — the ORPHANED LATCH. The old rule restored the latch whenever both keys were
    // merely PRESENT, so `{evidence:false, latch:true}` survived a restart: a presentation
    // record outliving the evidence it was shown for — and, before §5, an authority token with
    // it. The latch now restores only when the RESTORED EVIDENCE IS TRUE, and otherwise
    // normalizes to false. Presence is not the test; value is.
    if (
        resetFieldsRestorable &&
        state.capacityManagementOccurred &&
        persisted.resetNoticeShown != null
    ) {
        state.resetNoticeShown = persisted.resetNoticeShown
    }

    if (compressionAuthorityConverted) {
        markPersistPending(state, "compression-omission-authority-converted")
    }

    return persisted
}
