import type { SessionState, WithParts } from "./types"
import type { Logger } from "../logger"
import { isMessageCompacted } from "../shared-utils"
import { clearInitControlRecord } from "./init-control"

export async function isSubAgentSession(client: any, sessionID: string): Promise<boolean> {
    try {
        const result = await client.session.get({ path: { id: sessionID } })
        return !!result.data?.parentID
    } catch (error: any) {
        return false
    }
}

export function findLastCompactionTimestamp(messages: WithParts[]): number {
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (msg.info.role === "assistant" && msg.info.summary === true) {
            return msg.info.time.created
        }
    }
    return 0
}

/**
 * Count steps (LLM API calls) in the message history.
 * Each step-start part represents one LLM API call. Multiple steps can occur
 * within a single user-message turn (agentic loop). Populates state.currentStep.
 */
export function countSteps(state: SessionState, messages: WithParts[]): number {
    let turnCount = 0
    for (const msg of messages) {
        if (isMessageCompacted(state, msg)) {
            continue
        }
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        for (const part of parts) {
            if (part.type === "step-start") {
                turnCount++
            }
        }
    }
    return turnCount
}

export function resetOnCompaction(state: SessionState, logger?: Logger): void {
    const discardedCount = state.stagedOps.length
    const discardedPlanned = state.stagedOps.reduce((sum, op) => sum + op.plannedDelta, 0)
    if (discardedCount > 0) {
        logger?.debug("Queue discarded on compaction", {
            count: discardedCount,
            plannedTokens: discardedPlanned,
        })
    }

    // Reset management state (messages renumbered after compaction)
    state.toolParameters.clear()
    state.manage.toolIds = new Set<string>()
    state.manage.messageIds = new Set<string>()
    state.manage.origins = new Map()
    state.compressSummaries = []
    // F-19 — §4.13/CJ-10: compaction retires the JOURNALS too, not only the flat caches.
    //
    // Leaving them behind was not inert. A surviving exact record whose commit still survives
    // is replayed against the REBUILT conversation, re-introducing its block and its omissions
    // into a history that no longer contains their source — the block renders with nothing
    // behind it, or `assertRenderable` fails the request closed on a missing anchor. The flat
    // caches were already cleared here, so the journals were the half that outlived the
    // history they describe.
    //
    // `compaction.auto = false` is permanent standing config for this project, so the trigger
    // is a deliberate `/compact` or `/summarize` rather than the automatic path — agent- and
    // user-reachable either way.
    state.compressJournal = []
    state.manage.revisions = {}
    state.legacyCompressedMessageIds = []
    state.toolIdList = []
    state.manageableIdMap = new Map<string, string>()
    state.manageableIdMapFrozen = false
    state.extractDistillReplacements = new Map<string, string>()
    state.stagedOps = []
    state.stagedPrimaryTargets = new Set<string>()
    state.executeCompletedPendingExit = false
    state.overflowWithheldCallIds = new Set<string>()
    state.overflowWithheldOutputs = new Map()
    state.overflowEventThisStep = false
    state.overflowQueueAppliedThisStep = undefined
    state.lastOverflowProjection = undefined
    state.messageRefs = { byRawId: new Map(), byRef: new Map(), nextRef: 0 }
    state.lastManagementSucceeded = false
    state.lastStepHadManagementTool = false
    // CP-ICM-sticky-baseline-accounting: compaction renumbers messages → the anchor id/createdAt
    // are invalid. Clear the baseline + its (now-moot) deferred-validation flag.
    state.contextAwareness.postManagementBaseline = null
    state.postManagementBaselineNeedsValidation = false
    // CP-ICM-reasoning-token-overflow-accounting (M3): every baseline-null path clears the paired
    // carry, else a live carry orphans against the nulled baseline and leaks into the next
    // projection as phantom reasoning. The next clean scan re-establishes it from the reading.
    state.contextAwareness.overflowReasoningCarry = 0
    state.stepsSinceManagement = 0
    state.cooldownPending = false
    state.lastUserMessageId = null
    state.managementActivityGeneration = 0
    state.turnBoundaryGeneration = null
    state.turnBoundaryVoluntary = false
    state.turnHasUnresolvedManagementRetry = false
    state.lastObservedTerminalAssistantId = null
    state.turnBoundaryExit = false

    // DO NOT RESET:
    // - state.contextAwareness.activated            (survives compaction — key invariant)
    // - state.contextAwareness.managementCycleCount (compaction doesn't reset refinement level)
    // - lastTokenCount + lastTokenCountProvenance   (retained as one source-paired reading)
    // - state.modelContextLimit                     (still valid)
    // - state.sessionId                             (still valid)
    // - state.nextCompressBlockId                   (F-19/CJ-2: the high-water is a MONOTONIC
    //   counter, and §4.13 preserves it across the same compaction that retires the journals
    //   above. Resetting it would hand a retired block's ID back for reuse, which is exactly
    //   the inversion §2.15 records as a defect — the journals are history, the counter is an
    //   allocation guarantee, and only the history is invalidated by a rebuilt conversation.)

    // Re-arm warnings (compaction drops usage, warnings should re-fire if usage rises)
    state.contextAwareness.advisoryShown = false
    state.contextAwareness.criticalShown = false
    state.contextAwareness.criticalActive = false // Usage dropped — not in critical
    state.contextAwareness.managementPhaseActive = false // Sticky entry requires explicit reset
    state.contextAwareness.managementPhaseShown = false

    // === ICM v2.0 fields — reset on compaction ===
    state.assessmentCheckpointActive = false
    state.initManagementUsedThisEpoch = false
    // DD-40 (d): successful compaction retires the record. The latch it would restore has
    // just been cleared on compaction's own terms, so there is nothing left for QF-4 to
    // repair — and a retained record would test an invoker boundary against a conversation
    // the compaction replaced.
    clearInitControlRecord(state, "compaction-retire-init-control")
    state.managementEntryTokenCount = 0
    state.assessmentStepCounter = 0
    state.assessmentCompletePending = false
    state.accumulationCounter = 0
    state.promotedCallIds = new Set<string>()
    state.phaseReason = null
    state.allPromoted = false
    state.resetActive = false
    state.capacityManagementOccurred = false
    state.resetNoticeShown = false
    state.lastExitTier = null
    state.phaseHadManagementTool = false
    state.managementListInitialized = false
    state.entryListLines = []
    state.entryListOverflow = ""
    state.cliManagementOccurredLastStep = false
    state.overflowEventThisStep = false
    state.overflowQueueAppliedThisStep = undefined
    state.lastOverflowProjection = undefined
    // CP-ICM-capacity-list-refresh: phase-local surfacing state (must-fix 9)
    state.manageableListSurfacedRefs = new Set<string>()
    state.capacitySurfaceCounter = 0
    state.capacityRearmCount = 0
    // Persistence transients (CP-ICM-state-persistence): compaction zeroed
    // accumulationCounter above (before `count` is in scope this step) — flag a
    // one-step-deferred re-anchor (DD-1/B5). Clear the other transients.
    state.persistPending = false
    state.accumulationNeedsDerive = false
    state.accumulationAnchorNeedsReset = true
    // §4.13 retires the journals, floor and overlays above, so there is no longer a v3
    // appearance to convert — a pending §16 migration is moot and must not run against a
    // rebuilt conversation. Clearing it also releases the v4 version stamp.
    state.legacyPersistedMigrationPending = false
    // DO NOT RESET: checkpointEpoch, resetCount (session-lifetime diagnostic counters).
    // Preserving resetCount across compaction is deliberate and carries no claim: it is a
    // MIXED, non-authorizing diagnostic (see types.ts), and compaction of an unapplied reset
    // is a cancellation that must not increment it.
}
