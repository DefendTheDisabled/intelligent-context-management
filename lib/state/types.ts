import { Message, Part } from "@opencode-ai/sdk/v2"

export interface WithParts {
    info: Message
    parts: Part[]
}

export type ToolStatus = "pending" | "running" | "completed" | "error"

export type ManagementMode = "cyclic" | "optimize" | "auto"

export type ContextUsageProvenance = "measured" | "derived" | null

/** Exact request identity that produced the process-local model-limit cache. */
export interface ModelLimitIdentity {
    providerId: string
    modelId: string
}

/** Process-local context policy selected once when an ICM session enrolls. */
export interface EnrolledContextAwarenessPolicy {
    readonly configuredMode: ManagementMode
    readonly modeSource: "agentOverride" | "legacyAgentMode" | "modelMode" | "global"
    readonly thresholds: Readonly<{
        advisory: number
        managementPhase: number
        critical: number
    }>
    readonly accumulationInterval: Readonly<{
        cyclic: number
        optimize: number
    }>
}

export type PhaseReason =
    | "capacity-threshold"
    | "optimization-checkpoint"
    | "in-session-reset"
    | "overflow"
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
    manageTokenCounter: number
    totalManageTokens: number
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

export type ManageOriginSource = "prune" | "extract-distill" | "sweep"

export interface ManageOrigin {
    source: ManageOriginSource
    originMessageId: string
}

export interface Manage {
    toolIds: Set<string>
    messageIds: Set<string>
    origins: Map<string, ManageOrigin>
}

export type StagedManagementTool = "prune" | "extract-distill" | "compress"

export interface StagedOperationBase {
    /** Queue order, monotonic within a management-phase staging queue. */
    seq: number
    tool: StagedManagementTool
    /** Signed net context change planned by this operation; savings are positive. */
    plannedDelta: number
    /** Manage-origin records captured at queue time, keyed by affected callID. */
    origins: Map<string, ManageOrigin>
}

export interface StagedPruneOperation extends StagedOperationBase {
    tool: "prune"
    /** Target call IDs. Editable by last-write-wins supersession. */
    callIDs: string[]
}

export interface StagedExtractDistillOperation extends StagedOperationBase {
    tool: "extract-distill"
    callID: string
    replacementText: string
    originalTokens: number
    replacementTokens: number
}

export interface StagedCompressOperation extends StagedOperationBase {
    tool: "compress"
    anchorMessageId: string
    /** Expanded summary body; block header/footer are built at execution after blockId allocation. */
    expandedSummary: string
    consumedBlockIds: number[]
    manageableToolIds: string[]
    manageableMessageIds: string[]
    preserveCallIds: string[]
    newSummaryTokens: number
    liveRemoved: number | null
}

export type StagedOperation =
    | StagedPruneOperation
    | StagedExtractDistillOperation
    | StagedCompressOperation

export type StagedOperationDraft =
    | Omit<StagedPruneOperation, "seq">
    | Omit<StagedExtractDistillOperation, "seq">
    | Omit<StagedCompressOperation, "seq">

/**
 * Sticky post-management baseline for honest cross-turn context accounting
 * (CP-ICM-sticky-baseline-accounting). Armed when a management op writes its post-op
 * estimate; records the management-step assistant message as a provenance ANCHOR (id +
 * time.created only — NEVER its tokens, which are the pre-reduction count). The
 * discriminator HOLDs the estimate while the backward token scan resurfaces the anchor
 * message or anything older (provably stale), and RELEASEs — adopting the raw reading,
 * higher OR lower (R1) — once a strictly-post-anchor reading appears.
 */
export interface PostManagementBaseline {
    active: boolean
    /** The tool's post-op estimate (corrected count, e.g. 771,257). NOT a scanned value. */
    baselineCount: number
    /** Display % paired with baselineCount (getDisplayCeiling convention). */
    baselineUsagePct: number
    /** id of the management-step assistant (Identifier.ascending — monotonic). */
    anchorMessageId: string
    /** Its time.created — primary recency discriminator (§2.2) + growth filter (§2.3). */
    anchorCreatedAt: number
    /** CP-ICM-reasoning-token-overflow-accounting (§2.3): the exact reasoning (R_prev) absent
     *  from the baseline's SOURCE reading, captured at arm from state.overflowReasoningCarry.
     *  Provenance-carried so a HOLD can restore R_prev + the anchor's own R_anchor (which the
     *  sticky-baseline growth math structurally cannot recover). Persisted with the baseline. */
    overflowReasoningCarry: number
    /** OPTIONAL telemetry: raw mgmt-step tokens seen while holding; never a discriminator. */
    staleRefDebug?: number
}

export type OverflowRecoveryTier = "rerun-safe" | "caution" | "storage-only"

export type OverflowOutcome = "full-success" | "partial-success" | "prevention-failed"

export interface OverflowWithheldEntry {
    tool: string
    tier: OverflowRecoveryTier
    estimatedTokens: number
}

export interface OverflowProjectionSnapshot {
    projectedTokens: number
    /** Deprecated pre-trigger/recovery-split target. Optional for old persisted/in-memory snapshots. */
    deliveryTarget?: number
    triggerThreshold?: number
    recoveryTarget?: number
    effectiveBoundary: number
    withheldTokens: number
    withheldCount: number
    eligibleCount: number
    withholdingCapped: boolean
    headroomAfter: number
    outcome: OverflowOutcome
}

export interface OverflowWarning {
    kind: "prevention-failed"
    message: string
}

export interface ContextAwareness {
    /** Reasoning-EXCLUSIVE authoritative base (D = input+output+cache.read+cache.write). Pairs
     *  with overflowReasoningCarry (CP-ICM-reasoning-token-overflow-accounting): the overflow
     *  projection base is lastTokenCount + overflowReasoningCarry. Display/thresholds/accumulation
     *  consume lastTokenCount alone (reasoning-exclusive, TUI-compatible). */
    lastTokenCount: number | null
    /** Source of lastTokenCount: provider usage (`measured`) or ICM representation arithmetic
     *  (`derived`). null exactly when lastTokenCount is null. */
    lastTokenCountProvenance: ContextUsageProvenance
    lastUsagePct: number | null
    /** CP-ICM-reasoning-token-overflow-accounting (§2.1/§2.3): EXACTLY the reasoning (R) absent
     *  from lastTokenCount — no more, no less. Consumed ONLY by the overflow projection (added as
     *  its own component). Normal regime: R for the current reading. Post-overflow-writeback
     *  transient: 0 (the written count already includes reasoning — §2.4). */
    overflowReasoningCarry: number
    activated: boolean
    criticalActive: boolean
    managementPhaseActive: boolean
    advisoryShown: boolean
    managementPhaseShown: boolean
    criticalShown: boolean
    usableCapacity: number | null
    managementCycleCount: number
    lastManagementTimestamp: number | null
    /** Sticky post-management baseline (CP-ICM-sticky-baseline-accounting). null when no
     *  management op is currently being tracked across the turn boundary. */
    postManagementBaseline: PostManagementBaseline | null
}

export interface SessionState {
    sessionId: string | null
    isSubAgent: boolean
    /** Cached agent name from chat.message hook — used for enablement checks */
    agentName: string | undefined
    /** Cached model ID from chat.message hook — used for per-model mode overrides */
    modelId: string | undefined
    manage: Manage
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
     *  apply-management.ts. PERSISTED (DD-2/B1): a reconstruction overlay so a restart re-applies the
     *  distillation instead of downgrading the item to the removal stub — NOT a retrieval store. */
    extractDistillReplacements: Map<string, string>
    /** Ordered management-operation queue. Process-local / phase-local; NOT persisted. */
    stagedOps: StagedOperation[]
    /** Prune + extract-distill target callIDs already staged. Process-local / phase-local;
     *  NOT persisted. Compress range members are deliberately excluded. */
    stagedPrimaryTargets: Set<string>
    /** Execute-tool completion latch consumed by phase-exit evaluation. Process-local /
     *  phase-local; NOT persisted. */
    executeCompletedPendingExit: boolean
    messageRefs: MessageIdState
    lastManagementSucceeded: boolean
    lastStepHadManagementTool: boolean
    stepsSinceManagement: number
    cooldownPending: boolean
    /** ID of last user message seen — for turn boundary detection */
    lastUserMessageId: string | null
    /** Phase-local generation advanced by effective management activity. NOT persisted/forked. */
    managementActivityGeneration: number
    /** Generation stamped onto the current terminal-assistant boundary signal. */
    turnBoundaryGeneration: number | null
    /** Grade carried by the boundary signal: true = voluntary (V), false = indeterminate (I). */
    turnBoundaryVoluntary: boolean
    /** Observable failed management/truncation left a meaningful retry opportunity this turn. */
    turnHasUnresolvedManagementRetry: boolean
    /** Session-local duplicate-observation guard for the latest non-summary assistant. */
    lastObservedTerminalAssistantId: string | null
    /** Transient generation-bound terminal signal consumed by phase-exit evaluation/disposition. */
    turnBoundaryExit: boolean
    lastCompaction: number
    /** Step count (LLM API calls). Set by countSteps(). */
    currentStep: number
    variant: string | undefined
    modelContextLimit: number | undefined
    /** Cached model input ceiling (`model.limit.input`) when the provider reports one
     *  (codex/GPT-5.x: the real overflow window, < context). undefined for models with no
     *  input cap (Anthropic/Google today). Display denominator via getDisplayCeiling()
     *  (CP-ICM-displaypct-input-ceiling) — matches the TUI's `limit.input || limit.context`. */
    modelInputLimit: number | undefined
    /** Exact request tuple that produced modelContextLimit/modelInputLimit/usableCapacity.
     *  Process-local only: enrollment identity remains in modelId and is never overwritten. */
    modelLimitsFor: ModelLimitIdentity | null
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
    /** Immutable per-session context policy selected once at enrollment. Process-local only. */
    enrolledContextAwareness: EnrolledContextAwarenessPolicy | undefined
    /** Runtime-resolved mode: "auto" resolved to "cyclic" or "optimize" based on model context limit.
     *  May be resolved by the messages-transform limit prerequisite before the system hook; otherwise
     *  undefined until an accepted system prompt handler runs. Used by updateContextUsage. */
    resolvedMode: ManagementMode | undefined
    /** Exit tier that triggered management phase exit (1=hard floor, 2=turn-end, 3=sunset). null when not exiting. */
    lastExitTier: number | null
    /** True if at least one management tool succeeded during current management phase. Used for §3.6 cycle count. */
    phaseHadManagementTool: boolean
    /** True once the entry build + entryListLines capture has completed for the current
     *  management phase (B6). The capacity-list-refresh machinery uses this as the prerequisite
     *  that the entry list exists before it appends/deltas. The base list itself now emits EVERY
     *  management step (driven by managementPhaseActive + renderable candidates), not off this
     *  flag. Phase-local, not persisted. (Renamed from managementListInjected.) */
    managementListInitialized: boolean
    /** B6: the entry-frozen manageable-items base — one rendered line per ref, captured at the
     *  first base-list render (with the as-of-entry position hint frozen in). Re-rendered
     *  byte-stably every management step (filtered through renderableCallID so managed/removed/
     *  evicted items drop off). Phase-local, not persisted. */
    entryListLines: { ref: string; line: string }[]
    /** B6: the entry-frozen capacity-phase overflow suffix ("+N more eligible …"), or "" when
     *  there was no overflow at entry. Frozen for byte-stability (stale-but-stable, like the
     *  position hint). Phase-local, not persisted. */
    entryListOverflow: string
    /** True for one step after a successful `icm-cmd promote`. Consumed by the exit evaluation to
     *  reset the within-turn sunset counter without touching token-accounting flags (§3.5, C1).
     *  Per-step, not persisted. */
    cliManagementOccurredLastStep: boolean
    /** Call IDs whose model-facing tool output has been withheld by overflow protection. Persisted
     *  with metadata only; the raw output remains in OpenCode session storage. */
    overflowWithheldCallIds: Set<string>
    /** Metadata for byte-stable in-place notices and entry directives (callID -> metadata). */
    overflowWithheldOutputs: Map<string, OverflowWithheldEntry>
    /** True on a step where overflow withholding happened under an already-active management phase. */
    overflowEventThisStep: boolean
    /** Queue-first overflow preflight applied staged management on this transform step. Transient;
     *  survives applyOverflowProtection so inject can render the queue-applied directive variant. */
    overflowQueueAppliedThisStep?: { opCount: number; totalDelta: number }
    /** Last overflow projection snapshot for logging and one-shot directive rendering. */
    lastOverflowProjection?: OverflowProjectionSnapshot
    /** Session one-shot: OpenCode auto-compaction is on, so ICM targets usableCapacity. */
    compactionMisconfigWarned: boolean
    /** Session one-shot: overflow safety/room margins exceed the active boundary and are clamped. */
    overflowMarginConfigWarned: boolean
    // === CP-ICM-capacity-list-refresh transients (phase-local — NOT persisted) ===
    /** Compound refs actually DISPLAYED in the manageable-items list (after the display cap),
     *  not merely eligible. Seeded with displayed refs at entry; the capped-out overflow stays
     *  UNsurfaced so it can surface later via the delta as the agent manages the top-N away
     *  (must-fix 2). Capacity phase only; cleared on phase exit / compaction. */
    manageableListSurfacedRefs: Set<string>
    /** Path-B rate-limit counter: increments each capacity-above-threshold step; resets to 0 on
     *  any surfacing emission or a management op. Drives the <=1/surfaceInterval standalone delta /
     *  re-arm. NOT stepsSinceManagement — PATH A pins that to 0 above threshold (must-fix 3).
     *  Phase-local. */
    capacitySurfaceCounter: number
    /** Content-less re-arm notices emitted this capacity phase, bounded by config.maxRearms
     *  (anti-nag). New-content delta surfacing is bounded separately by surfaceInterval. Phase-local. */
    capacityRearmCount: number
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
    /** MED-2 (CP-ICM-sticky-baseline-accounting): set true by restoreFromPersistence when an
     *  active postManagementBaseline was rehydrated (restore has no message array to validate the
     *  anchor). Consumed ONCE in the transform head where output.messages exists — if the anchor
     *  is absent, the stale baseline is cleared. Per-resume transient — NOT persisted. */
    postManagementBaselineNeedsValidation: boolean
    // === CP-ICM-cache-injection-gating transients (NOT persisted) ===
    /** True on the step a new user message appears (turn start). Set unconditionally each
     *  transform step from the isNewTurn computation (hooks.ts); consumed by the status-injection
     *  event predicate (inject.ts). Per-step transient — NOT persisted. */
    isNewTurnThisStep: boolean
    /** True on the first transform step of a management phase (managementPhaseActive false→true),
     *  regardless of entry path (capacity / init-management / reset). Drives the status line to
     *  accompany the entry-step manageable-items list. Per-step transient — NOT persisted. */
    managementPhaseEntryThisStep: boolean
    /** managementPhaseActive value at the end of the previous transform step. Cross-step memory
     *  used only to derive managementPhaseEntryThisStep (entry = active now AND not active last
     *  step). Per-step transient — NOT persisted. */
    managementPhaseActiveLastStep: boolean
    /** Set true by the `icm-cmd promote` / `icm-cmd reset` success paths (which run through the
     *  CLI/IPC path, not the transform) to make the status line accompany the CLI event on the next
     *  transform. Distinct from cliManagementOccurredLastStep (audit M1): that flag is consumed by
     *  updateContextUsage's exit evaluation BEFORE inject runs, so it cannot carry status; and
     *  reset entering an already-active phase leaves managementPhaseEntryThisStep false (audit M2).
     *  Consumed by the inject event predicate, cleared after inject. Per-step transient — NOT
     *  persisted. Does NOT touch sunset-reset accounting. */
    managementStatusDueThisStep: boolean
}
