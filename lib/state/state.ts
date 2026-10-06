import type { SessionState, ToolParameterEntry, WithParts, ManageOrigin } from "./types"
import type { Logger } from "../logger"
import {
    PERSISTED_VERSION,
    RESET_SEMANTICS_VERSION,
    consumeCompressionAuthorityConversion,
    loadSessionState,
    completeLoadedStatePublication,
    markPersistPending,
    saveSessionState,
} from "./persistence"
import type {
    DecodedPersistedSessionState,
    LegacyPersistedSessionState,
    CurrentSessionMetadata,
} from "./persistence"
import type { CandidateV7Envelope } from "./output-authority-transaction-candidate"
import { PersistedStateError, REGION_STATE_VERSION, V4_CONVERSION_VERSION } from "./migration"
import {
    isSubAgentSession,
    findLastCompactionTimestamp,
    resetOnCompaction,
} from "./utils"
import { decideRestoredCompaction } from "./compaction-witness"
import { getLastUserMessage } from "../shared-utils"
import { createNoticeDeliveryState } from "./notice-delivery"
import { setContextCount } from "./context-count"
import { restComposedPlan } from "./composed-plan"
import {
    LEGACY_STATS_EPOCH,
    buildOrdinaryCounterEpoch,
    parseOrdinaryCounterEpoch,
    hasLegacyOrdinaryArithmetic,
} from "./ordinary-counter-epoch"
import { validateAcceptedReadingBinding } from "./reading-provenance"
import type { OrdinaryCounterRegistry } from "../accounting/ordinary-body-counter"
import { LEGACY_ONLY_REGISTRY } from "../accounting/legacy-body-counter"
import { epochBodyDescriptor, resolveEpochBodyCounter } from "./ordinary-accounting"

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
        if (!(await saveSessionState(state, logger, messages))) {
            logger.error("Failed to persist reset state", { sessionId: state.sessionId })
            markPersistPending(state, "compaction-reset-save-failed")
        }
    }
}

export function createSessionState(ordinaryCounters: OrdinaryCounterRegistry = LEGACY_ONLY_REGISTRY): SessionState {
    // CP-ctx-058 R5 — THE CAST IS GONE, so the compiler requires every field structurally.
    //
    // This literal used to end `as unknown as SessionState`, a double cast that erased
    // missing-property checking entirely: ii-a added a REQUIRED field here and typecheck stayed at
    // exit 0 while the field would have been `undefined` at runtime. The omission was caught by
    // distrusting that green run, not by the instrument — which is precisely the wrong way round.
    //
    // `Omit<..., "ordinaryCounters">` is what makes the annotation possible: the registry is
    // installed below by `Object.defineProperty` so it can be non-enumerable (deliberately absent
    // from snapshots, JSON, equality/census tools and structuredClone), and therefore cannot appear
    // in the literal. Omitting any OTHER required field now fails as TS2741 at compile time.
    const state: Omit<SessionState, "ordinaryCounters"> = {
        // CP-ctx-058 §5.3 step 6 / EP-D-ii — the successor to the `ordinaryCounterpart` witness
        // L6b retired (§5.5 row 2).
        contextCountBasis: null,
        nextRequestEstimate: null,
        sessionId: null,
        isSubAgent: false,
        agentName: undefined,
        modelId: undefined,
        requestContext: {},
        historyHoldsNotice: false,
        manage: {
            regionRevisions: {},
            regionEvidence: {},
        },
        compressSummaries: [],
        outputAuthority: {
            records: [],
            outputs: {
                outputRepresentationAuthority: "journal",
                revisions: {},
                unresolvedLegacyOutputBaselines: [],
            },
            nextCompressBlockId: 1,
            legacyCompressedMessageIds: [],
        },
        stats: {
            manageTokenCounter: 0,
            totalManageTokens: 0,
        },
        toolParameters: new Map<string, ToolParameterEntry>(),
        toolIdList: [],
        manageableIdMap: new Map<string, string>(),
        manageableIdMapFrozen: false,
        // CP-ctx-047 §3.6 — no transform has run for this session, so there is no presented order
        // to report a position from. Null is the honest starting value: every `pos ~N%` surface
        // discloses unavailable until a transform captures one.
        presentationCoordinate: null,
        observationSpine: null,
        transformGeneration: 0,
        asyncRegionListMap: new Map(),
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
        // CP-ctx-047 §4.3 — initialized HERE and cleared NOWHERE. See the field's docblock: the
        // five sites that clear the sibling above are each a place no queue is applied, and a
        // clear would let a scope's stored value collide with a later climb back to it, silently
        // missing the applications in between. Monotonic is what makes the comparison sound.
        queueApplicationGeneration: 0,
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
        replayedRequestModel: null,
        firstReadingIdentityMemo: null,
        countedProfileIds: new Set(),
        countedProjectionBasisIds: new Set(),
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
            protectionConfigLogged: false,
            pendingDegradeWarnings: 0,
            pendingUnrenderableBlockIds: [],
            unrenderableBlocksWarned: new Set<number>(),
        // CP-ICM-capacity-list-refresh transients (phase-local, NOT persisted)
        // Persistence transients (NOT persisted)
        persistPending: false,
        persistPendingReason: undefined,
        persistFailedOutstanding: false,
        accumulationNeedsDerive: false,
        accumulationAnchorNeedsReset: false,
        postManagementBaselineNeedsValidation: false,
        regionReconciliationPending: false,
        persistedStateUnreadable: null,
        persistedStateUnreadableShown: false,
        // CP-ICM-cache-injection-gating transients (NOT persisted)
        isNewTurnThisStep: false,
        noticeDelivery: createNoticeDeliveryState(),
        managementAppliedSinceNotice: false,
        managementPhaseEntryThisStep: false,
        managementPhaseActiveLastStep: false,
        managementStatusDueThisStep: false,
        // CP-ctx-065 §6 reset carrier (process-local, NOT persisted)
        resetCarrier: null,
        resetEndThisPreparation: null,
    }
    // Process capability is deliberately absent from snapshots, JSON, equality/census tools,
    // and structuredClone. Production projections that execute arithmetic copy it explicitly.
    Object.defineProperty(state, "ordinaryCounters", {
        value: ordinaryCounters,
        writable: true,
        configurable: true,
        enumerable: false,
    })
    // The ONE remaining assertion, and it is narrow by construction: everything except the
    // non-enumerable registry has already been checked structurally above.
    return state as SessionState
}

export function resetSessionState(state: SessionState): void {
    // Process capability survives reset; the per-session retained basis does not — `setContextCount`
    // clears it with both use ledgers under its `{kind:"clear"}` disposition (R3).
    state.sessionId = null
    state.isSubAgent = false
    state.agentName = undefined
    state.modelId = undefined
    state.manage = {
        regionRevisions: {},
        regionEvidence: {},
    }
    state.compressSummaries = []
    // A genuinely new unrelated session starts fresh (CJ-2). This is whole-state reset for a
    // NEW session — not `icm-cmd reset` and not compaction retirement, both of which must
    // preserve the high-water.
    state.outputAuthority = createSessionState().outputAuthority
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
    // CP-ctx-047 §3.6 — a new session's transcript is not the old one, so the captured order is
    // meaningless here. `transformGeneration` ADVANCES rather than resetting, for the same reason
    // `planGeneration` does above: a generation number a stale record might still carry must never
    // be reissued. Clearing the coordinate already makes that unreachable; advancing keeps it so
    // if a later record ever outlives this reset.
    state.presentationCoordinate = null
    // §4.4's observer cache goes with it: a composition of the OLD transcript would describe
    // messages this session no longer has, and the advancing generation below is what keeps a
    // later reader from mistaking it for the current one.
    state.observationSpine = null
    state.transformGeneration++
    state.asyncRegionListMap = new Map()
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
    state.replayedRequestModel = null
    state.ordinaryReadingIdentity = null
    state.ordinaryRequestObservations.clear()
    // CP-ctx-058 L10d — the first-reading memo is identity evidence like the three lines around
    // it, so it is discarded by the same whole-session reset. Left standing it would answer for a
    // reading this state no longer represents.
    state.firstReadingIdentityMemo = null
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
    // CP-ctx-058 R3 — ROUTE THE REINITIALIZATION THROUGH THE SOLE WRITER.
    //
    // The wholesale replacement above resets this session's phase and display fields, but it is
    // invisible to the writer — so the retained basis and BOTH use ledgers survived a SID change
    // holding the previous session's evidence. A reinitialized session could then answer a
    // provenance question, or stay silent on a first-use notice, on the strength of a conversation
    // it no longer is. The audit found this because an assignment-only census (`lastTokenCount =`)
    // cannot see a whole-object replacement; the census now looks for those too.
    //
    // Clearing here rather than adding three more lines to the literal keeps "what this session has
    // counted" a single fact with a single owner, and makes the null count/provenance pairing
    // structural instead of a convention this literal has to restate correctly.
    setContextCount(state, {
        count: null,
        usagePct: null,
        provenance: null,
        basis: { kind: "clear" },
    })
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
    state.requestContext = {}
    state.historyHoldsNotice = false
    state.lastExitTier = null
    state.phaseHadManagementTool = false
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
        state.protectionConfigLogged = false
        state.pendingDegradeWarnings = 0
        state.pendingUnrenderableBlockIds = []
        // Cleared with the journals this reset retires: a block that no longer exists cannot
        // be re-reported, and a later block reusing an ID must not inherit its silence.
        state.unrenderableBlocksWarned = new Set<number>()
    // CP-ICM-capacity-list-refresh transients (phase-local, NOT persisted)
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
    state.persistedStateUnreadable = null
    state.persistedStateUnreadableShown = false
    // CP-ICM-cache-injection-gating transients (NOT persisted)
    state.isNewTurnThisStep = false
    state.noticeDelivery = createNoticeDeliveryState()
    state.managementAppliedSinceNotice = false
    state.managementPhaseEntryThisStep = false
    state.managementPhaseActiveLastStep = false
    state.managementStatusDueThisStep = false
    state.resetCarrier = null
    state.resetEndThisPreparation = null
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
    messages: WithParts[],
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

    // CP-ctx-068 R3 step 3 — no unconditional seed here. Seeding `lastCompaction` to the
    // summary's time declared every saved entry processed, however old; `restoreFromPersistence`
    // now seeds from what the saved state holds, and a restore with no saved state leaves 0, so
    // the next `checkSession` decides as it always has.
    await restoreFromPersistence(state, sessionId, logger, messages)
    if (state.persistedStateUnreadable) throw new Error(state.persistedStateUnreadable)
}

/**
 * Restore session state from persisted data on disk.
 * Separated from ensureSessionInitialized for use in compaction-restart recovery.
 */
export async function restoreFromPersistence(
    target: SessionState,
    sessionId: string,
    logger: Logger,
    raw: readonly WithParts[],
): Promise<CandidateV7Envelope | null> {
    const state = { ...target, contextAwareness: { ...target.contextAwareness } }
    // MERGE DEFECT, fixed here. This isolated projection executes CP-ctx-053 arithmetic below
    // (`setContextCount` on the restored baseline), and `createSessionState` states the contract
    // this must honour: the counter registry is deliberately non-enumerable, absent from snapshots
    // and structuredClone, so "production projections that execute arithmetic copy it explicitly".
    // A spread copies enumerable properties only, so without this the registry is silently dropped
    // and the paired-legacy read throws on every cold restore carrying a baseline. Neither CP had
    // the defect alone: CP-ctx-053's restore made no such copy, CP-ctx-054's ran no such arithmetic.
    Object.defineProperty(state, "ordinaryCounters", {
        value: target.ordinaryCounters,
        writable: true,
        configurable: true,
        enumerable: false,
    })
    target.persistedStateUnreadable = "ICM saved-state restore is pending"
    let envelope: CandidateV7Envelope | null
    try {
        envelope = await loadSessionState(sessionId, logger, raw)
    } catch (error) {
        if (!(error instanceof PersistedStateError)) throw error
        // §4.12 row 4. The refusal happened before any field below was assigned, so live
        // state is untouched rather than half-built — and it must STAY that way: continuing
        // from an empty restore is the "silently initialize empty/raw" the row forbids.
        // The transform and `ensureSessionInitialized` refuse while this is set.
        target.persistedStateUnreadable = error.message
        logger.error("Refusing to load persisted session state", {
            sessionId,
            detail: error.detail,
        })
        return null
    }
    if (envelope === null) {
        target.persistedStateUnreadable = null
        return null
    }
    // Metadata uses the established restore rules, not the legacy output stores.
    const persisted = envelope.session as CurrentSessionMetadata

    // Historical normalization already resolved source-version semantics using the supplied
    // raw snapshot. This isolated state receives only a complete v7 envelope; publication
    // still precedes the final target assignment below.
    const persistedVersion = envelope.persistedVersion
    state.outputAuthority = structuredClone(envelope.graph)

    state.manage = {
        // Historical normalization has emptied region state for pre-v6 sources. No output
        // flat state is installed here, and an empty current graph never remigrates.
        //
        // Keyed on `REGION_STATE_VERSION`, never on `PERSISTED_VERSION`, for CP-036 §8.1's
        // reason: "does this file carry region state?" is not "is this file current?", and the
        // two stop coinciding at the next bump. A v5 file has neither key, and `{}` is the
        // TRUTH about it rather than a fallback — nothing converts into this store, because
        // every region revision that can exist is authored post-v6.
        //
        // The stored witness is NOT trusted by being restored here (§5.4: "a persisted witness
        // is never trusted as a claim"). The loader now receives host raw and validates current
        // output authority before installation. Region witness corroboration remains the first
        // reconciliation's job (`regionEvidenceMatches`): restoring a structurally valid region
        // store is not proof that its recorded witness still matches current callback bytes.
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
    state.compressSummaries = []
    // The installed graph carries the validated namespace floor and output revision streams.
    // Dead/consumed blocks still own IDs; clearing last-queue scratch above changes no authority.
    //
    // CP-ctx-053 restores accounting identity below. It is deliberately NOT accompanied by
    // restoring the v6 flat-field AUTHORITY CP-ctx-053 carried (`compressSummaries`,
    // `compressJournal`, `legacyCompressedMessageIds`, `nextCompressBlockId`,
    // `extractDistillReplacements`): under v7 that authority lives inside the installed graph
    // (`state.outputAuthority`, assigned above from the validated envelope). Existence is not
    // uniform: `compressSummaries` remains a literal top-level SessionState field (cleared just
    // below, since it is no longer authoritative); `nextCompressBlockId` and
    // `legacyCompressedMessageIds` also still exist, nested inside `outputAuthority` itself;
    // only `compressJournal` and `extractDistillReplacements` are genuinely gone as fields.
    // Representation is CP-ctx-054's; accounting identity is CP-ctx-053's; the two restore side
    // by side.
    const validatedBinding = validateAcceptedReadingBinding(
        persisted.acceptedReadingBinding,
        persisted.ordinaryCounterEpoch,
        sessionId,
    )
    // CP-ctx-058 L1b-ii — STATE-RESTORE INGRESS. This is the last async point before the epoch
    // gate below, and the gate is unforgiving: `resolveEpochBodyCounter` returning null CLEARS the
    // epoch, and a cleared epoch is indistinguishable from ordinary fresh state. Preparation must
    // therefore complete HERE rather than be discovered by a synchronous consumer afterwards.
    //
    // ONE placement covers every restore caller — system recovery, transform restore and command
    // restore all funnel through this function, so wiring them separately would be three chances
    // to miss one. Failure is absorbed by `prepareDescriptor` and reported as a per-dependency
    // admission outcome; it must never throw out of a hook.
    const persistedEpochDescriptor = epochBodyDescriptor(persisted.ordinaryCounterEpoch)
    if (persistedEpochDescriptor) {
        await state.ordinaryCounters?.prepareDescriptor(persistedEpochDescriptor)
    }
    const restoredCounter = validatedBinding
        ? resolveEpochBodyCounter(state, persisted.ordinaryCounterEpoch)
        : null
    const bindingArithmeticMatches =
        validatedBinding !== null &&
        restoredCounter !== null &&
        buildOrdinaryCounterEpoch(
            validatedBinding.identity,
            restoredCounter,
            parseOrdinaryCounterEpoch(persisted.ordinaryCounterEpoch)?.structureRevision,
        ) === persisted.ordinaryCounterEpoch
    // Identity evidence and arithmetic availability are independent. A valid old-profile binding
    // may identify the same historical reading, but its unavailable BODY descriptor cannot restore
    // an active epoch or numeric continuity.
    state.acceptedReadingBinding = validatedBinding
    state.ordinaryCounterEpoch = bindingArithmeticMatches ? persisted.ordinaryCounterEpoch! : null
    state.ordinaryReadingIdentity = null
    state.ordinaryRequestObservations.clear()
    // B1/B3 are current-transcript projections, never evidence restored from the sidecar.
    state.replayedRequestModel = null
    state.nextRequestEstimate = null
    // The memo still repairs process-local eviction and is cleared on resume. CP-ctx-067 B2
    // attributes a cold first reading from the already-saved validated binding instead, under
    // configured-model, conflict, API-identity and counter-profile gates; no memo is persisted.
    state.firstReadingIdentityMemo = null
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
    // CP-ctx-068 R2 - every currency route: `boundCurrentArithmetic` already requires the saved
    // binding, the saved epoch and a counter this build resolves to agree, modern or legacy.
    const mayRestoreBaseline =
        boundCurrentArithmetic ||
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
    // does NOT re-enter on resume — capacity re-entry cannot fire below threshold. The phase is
    // dropped by design. CP-ctx-068 R4 (below, after the paired latch restore) returns the
    // `icm-cmd init-management` opportunity such a phase consumed, using the saved
    // `contextAwareness.managementPhaseActive` beside a current-epoch init-control record as
    // EVIDENCE FOR THE LATCH only. It is never read as phase authority, so the phase itself is
    // still not restored.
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
            // CP-ctx-056 §4.6 (R-8) — DIRTY THE STATE WHERE THE DISCARD HAPPENS.
            //
            // The discard above is a decision about what disk should hold, but nothing marked the
            // state pending, so the stale baseline survived on disk and was re-read (and
            // re-discarded) on every subsequent resume. `validateRestoredBaseline` cannot clean it
            // either: it dirties only the ACTIVE-baseline/absent-anchor case
            // (`post-management-baseline.ts:87-100`), and by this point the baseline is already
            // null, so its guard cannot fire. Marking here lets the next NORMAL coalesced save
            // omit it — no extra write is forced, and the correction lands once.
            //
            // Scoped to this branch on purpose: the deferred-validation flag is set on the healthy
            // path too, and a flag alone does not prove disk needs correcting.
            markPersistPending(state, "baseline-carryless-discarded")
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
                // R1 — a restored persisted baseline is a BASELINE arm, so it establishes. There is
                // nothing to carry across a process boundary in any case: the retained basis is
                // process-only (EP-D-ii), so a cold resume starts with `null` and this is the write
                // that gives the rehydrated §5.2 row-4 legacy HOLD its own honest lineage.
                basis: { kind: "establish" },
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
    // CP-ctx-056 §4.5 (R-7): checkpointEpoch is NOT a diagnostic counter. It is the SCOPE KEY of
    // initControlRecord — `reconcileInitControlRecord` compares the record's epoch against this
    // value and clears the record when they differ (`init-control.ts:78-86`) — so it is a branch
    // control that must restore paired with the record and its latch, never normalized alone.
    // resetCount IS a session-lifetime diagnostic counter (both survive compaction), and is a
    // MIXED, non-authorizing one — see its declaration in types.ts; never infer reset history or
    // authority from a restored value.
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
    // CP-ctx-068 R2: on every route whose binding, epoch and counter agree (modern included); the
    // saved value is the effective anchor, and the rebuild runs at the first ordinary counted step.
    if (boundCurrentArithmetic && persisted.accumulationAnchor != null) {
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
    // CP-ctx-068 R4 — RETURN THE `init-management` OPPORTUNITY A RESTART CUT SHORT.
    //
    // `init-management` saves its candidate with `managementPhaseActive: true` BEFORE it opens
    // the phase, and a normal close marks the coalesced flush that rewrites it false. So a saved
    // `true` beside a current-epoch record says the command's phase was open at the last save -
    // and a fresh process never restores a phase. Without this the latch restored above stays
    // spent by a phase that no longer exists, locking `init-management` out until the next
    // checkpoint (S83-A). The repair is QF-4's own (`init-control.ts`), applied when the PHASE is
    // lost rather than its command. The saved diagnostic is read as evidence for the latch, never
    // as phase authority: nothing here opens or closes a phase.
    //
    // `!target...managementPhaseActive` confines it to a fresh process. Mutation-lane recovery
    // reloads the sidecar into the LIVE state, whose phase this function never assigns; there the
    // record must survive so QF-4 can still close an orphaned phase after its command is removed.
    // False positives (the diagnostic outliving the phase) give one extra `init-management` in
    // that interval - an opportunity the agent may decline, never a lockout.
    const savedInitRecord = persisted.initControlRecord
    if (
        !target.contextAwareness.managementPhaseActive &&
        persisted.initManagementUsedThisEpoch === true &&
        savedInitRecord != null &&
        savedInitRecord.checkpointEpoch === persisted.checkpointEpoch &&
        persisted.contextAwareness?.managementPhaseActive === true
    ) {
        state.initManagementUsedThisEpoch = savedInitRecord.preCommandInitManagementUsedThisEpoch
        state.initControlRecord = null
        markPersistPending(state, "init-control-restart-repair")
        logger.info("Init latch restored - the phase it opened did not survive the restart", {
            sessionId,
            invokerCallId: savedInitRecord.invoker.callId,
            restoredLatch: savedInitRecord.preCommandInitManagementUsedThisEpoch,
        })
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

    // CP-ctx-068 R3 — SEED `lastCompaction` FROM WHAT THE SAVED STATE HOLDS.
    //
    // No caller's fresh state knows whether this sidecar predates the transcript's latest
    // completed compaction, and the old seed (0 at enrollment, the summary's time in
    // `ensureSessionInitialized`) answered by default: 0 re-ran the reset on EVERY resume of a
    // once-compacted session and saved the erasure. The saved entries' authoring times, and the
    // hidden history the timeless ones name, separate the two histories (`compaction-witness.ts`).
    // Seeding only: each installing caller then runs `checkSession` on this transcript before it
    // installs the state, so a 0 seed is reset and saved before any writer can reach it. Restore
    // itself does no further work after publication (see below).
    const compactionDecision = decideRestoredCompaction(raw, {
        outputAuthority: state.outputAuthority,
        manage: state.manage,
        overflowWithheldCallIds: state.overflowWithheldCallIds,
        overflowWithheldOutputs: state.overflowWithheldOutputs,
        overflowWithheldRegions: state.overflowWithheldRegions,
        initControlRecord: state.initControlRecord,
        acceptedReadingBinding: state.acceptedReadingBinding,
    })
    state.lastCompaction = compactionDecision.lastCompaction
    if (compactionDecision.compaction) {
        logger.info("Restored compaction status decided from saved entries", {
            sessionId,
            summaryMessageId: compactionDecision.compaction.messageId,
            summaryCreated: compactionDecision.compaction.created,
            hiddenBefore: compactionDecision.compaction.hiddenBefore,
            basis: compactionDecision.basis,
            preVotes: compactionDecision.preVotes,
            postVotes: compactionDecision.postVotes,
            processed: compactionDecision.lastCompaction > 0,
        })
    }

    state.persistedStateUnreadable = null
    try {
        await completeLoadedStatePublication(sessionId, envelope)
    } catch (error) {
        target.persistedStateUnreadable = error instanceof Error ? error.message : "Authority publication failed"
        target.persistFailedOutstanding = true
        throw error
    }
    // All validation, allocation and I/O finished. SessionState is an owned plain object;
    // no extension callback or allocation is allowed after publication.
    Object.assign(target, state)
    return envelope
}
