import { Message, Part } from "@opencode-ai/sdk/v2"

export interface WithParts {
    info: Message
    parts: Part[]
}

export type ToolStatus = "pending" | "running" | "completed" | "error"

export type ManagementMode = "cyclic" | "optimize" | "auto"

export type PhaseReason =
    | "capacity-threshold"
    | "optimization-checkpoint"
    | "in-session-reset"
    | null

export interface ToolParameterEntry {
    tool: string
    parameters: any
    status?: ToolStatus
    error?: string
    /** Step number (LLM API call count) when this tool was cached. */
    step: number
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

export type PruneOriginSource =
    | "prune"
    | "extract-distill"
    | "sweep"
    | "deduplication"
    | "supersedeWrites"
    | "purgeErrors"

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
    usableCapacity: number | null
    managementCycleCount: number
    lastManagementTimestamp: number | null
}

export interface SessionState {
    sessionId: string | null
    isSubAgent: boolean
    /** Cached agent name from chat.message hook — used for enablement checks */
    agentName: string | undefined
    /** Cached model ID from chat.message hook — used for per-model mode overrides */
    modelId: string | undefined
    prune: Prune
    compressSummaries: CompressSummary[]
    stats: SessionStats
    toolParameters: Map<string, ToolParameterEntry>
    toolIdList: string[]
    /** Compound ref → callID mapping. Frozen at management phase entry, cleared on exit. */
    manageableIdMap: Map<string, string>
    /** True when manageableIdMap has been frozen for the current management phase.
     *  Distinguishes "not yet built" from "built and legitimately empty." */
    manageableIdMapFrozen: boolean
    /** Extract-distill replacements (callID → distillation text) re-applied each transform by
     *  prune.ts. PERSISTED (DD-2/B1): a reconstruction overlay so a restart re-applies the
     *  distillation instead of downgrading the item to the prune stub — NOT a retrieval store. */
    extractDistillReplacements: Map<string, string>
    messageRefs: MessageIdState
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
    /** Step count (LLM API calls). Set by countSteps(). */
    currentStep: number
    variant: string | undefined
    modelContextLimit: number | undefined
    contextAwareness: ContextAwareness
    // === ICM v2.0 State Fields ===
    /** True during assessment checkpoint (mutually exclusive with managementPhaseActive) */
    assessmentCheckpointActive: boolean
    /** Monotonic counter of checkpoints delivered (session lifetime, survives compaction) */
    checkpointEpoch: number
    /** Limits init-management CLI to once per accumulation interval */
    initManagementUsedThisEpoch: boolean
    /** Tokens at management phase entry — feeds entry-relative hard floor */
    managementEntryTokenCount: number
    /** Steps since assessment checkpoint started; closes at assessmentStepLimit */
    assessmentStepCounter: number
    /** Triggers assessment-complete closure notice on next hook call */
    assessmentCompletePending: boolean
    /** Tokens accumulated since last checkpoint or capacity-management; resets per §3.6 */
    accumulationCounter: number
    /** Token `count` at the last accumulationCounter zeroing (checkpoint, capacity entry,
     *  reset, compaction, or session start). Persisted IN PLACE OF accumulationCounter
     *  (DD-1/B5); the counter is derived on resume as max(0, count - accumulationAnchor).
     *  undefined until the first capture. */
    accumulationAnchor: number | undefined
    /** Protected items promoted during current management phase — cleared on phase exit */
    promotedCallIds: Set<string>
    /** True after nudge co-injection in capacity path; reset on phase exit */
    nudgePrimedThisPhase: boolean
    /** Tracks how management phase was entered */
    phaseReason: PhaseReason
    /** True during in-session reset — bypasses all protection checks */
    allPromoted: boolean
    /** True during in-session reset — gates reset-specific behavior */
    resetActive: boolean
    /** Session-lifetime counter of resets (not agent-facing, survives compaction) */
    resetCount: number
    /** mode-optimize: set true after first capacity-triggered management; enables reset trigger */
    capacityManagementOccurred: boolean
    /** One-shot gate: true after reset availability notice (E.12) injected; prevents re-injection */
    resetNoticeShown: boolean
    /** Runtime-resolved mode: "auto" resolved to "cyclic" or "optimize" based on model context limit.
     *  undefined before system prompt handler fires. Used by updateContextUsage for accumulation interval. */
    resolvedMode: ManagementMode | undefined
    /** Exit tier that triggered management phase exit (1=hard floor, 2=turn-end, 3=sunset). null when not exiting. */
    lastExitTier: number | null
    /** True if at least one management tool succeeded during current management phase. Used for §3.6 cycle count. */
    phaseHadManagementTool: boolean
    /** True once the manageable-items list has been injected for the current management phase.
     *  Gates the list to inject ONCE at entry (§3.7/§13.4, B4) — phase-local, not persisted. */
    managementListInjected: boolean
    /** True for one step after a successful `icm promote`. Consumed by the exit evaluation to
     *  reset the within-turn sunset counter without touching token-accounting flags (§3.5, C1).
     *  Per-step, not persisted. */
    cliManagementOccurredLastStep: boolean
    // === Persistence transients (CP-ICM-state-persistence — NOT persisted) ===
    /** Set at every persisted-field set-site (via markPersistPending); drives the coalesced
     *  end-of-step flush (A1). Reset false on compaction. */
    persistPending: boolean
    /** Last reason passed to markPersistPending — surfaced in the flush debug log for
     *  live-verification traceability (audit F8). Not persisted; last-writer-wins per step. */
    persistPendingReason: string | undefined
    /** True for the first post-resume step: updateContextUsage reconstructs
     *  accumulationCounter from accumulationAnchor, then clears this (DD-1/B5). */
    accumulationNeedsDerive: boolean
    /** Set when a counter zeroing happened before `count` was in scope (reset in inject.ts,
     *  compaction in utils.ts); updateContextUsage captures the fresh accumulationAnchor on
     *  the next non-writeback step, then clears this (DD-1/B5). */
    accumulationAnchorNeedsReset: boolean
    // === CP-ICM-cache-injection-gating transients (NOT persisted) ===
    /** True on the step a new user message appears (turn start). Set unconditionally each
     *  transform step from the isNewTurn computation (hooks.ts); consumed by the status-injection
     *  event predicate (inject.ts). Per-step transient — NOT persisted. */
    isNewTurnThisStep: boolean
    /** True on the first transform step of a management phase (managementPhaseActive false→true),
     *  regardless of entry path (capacity / init-management / reset). Drives the status line to
     *  accompany the entry-step manageable-items list and nudge. Per-step transient — NOT persisted. */
    managementPhaseEntryThisStep: boolean
    /** managementPhaseActive value at the end of the previous transform step. Cross-step memory
     *  used only to derive managementPhaseEntryThisStep (entry = active now AND not active last
     *  step). Per-step transient — NOT persisted. */
    managementPhaseActiveLastStep: boolean
    /** Set true by the `icm promote` / `icm reset` success paths (which run in the command hook,
     *  not the transform) to make the status line accompany the CLI management event on the next
     *  transform. Distinct from cliManagementOccurredLastStep (audit M1): that flag is consumed by
     *  updateContextUsage's exit evaluation BEFORE inject runs, so it cannot carry status; and
     *  reset entering an already-active phase leaves managementPhaseEntryThisStep false (audit M2).
     *  Consumed by the inject event predicate, cleared after inject. Per-step transient — NOT
     *  persisted. Does NOT touch sunset-reset accounting. */
    managementStatusDueThisStep: boolean
    /** STRICT turn-boundary signal (= the local `isNewTurn`, with the lastUserMessageId !== null
     *  guard) for F4 strategy-eligibility (CP-ICM-cache-aware-operations, audit MED-1). Distinct
     *  from isNewTurnThisStep, which A1's L1 fix BROADENED to also fire on the first observed step
     *  of a restored/activated session (lastUserMessageId === null) — a status-recovery convenience,
     *  NOT a real cache-coherent boundary. F4 mutates history bytes, so it must use the strict
     *  signal. Per-step transient — NOT persisted. */
    strategyTurnBoundaryThisStep: boolean
}
