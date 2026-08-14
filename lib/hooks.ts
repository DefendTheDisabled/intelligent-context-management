import type {
    EnrolledContextAwarenessPolicy,
    ModelLimitIdentity,
    OverflowWarning,
    SessionState,
    WithParts,
} from "./state"
import type { PluginInput } from "@opencode-ai/plugin"
import type { ConfigProvidersResponses, Model, Provider } from "@opencode-ai/sdk/v2"
import type { Logger } from "./logger"
import type { PluginConfig } from "./config"
import {
    ensureEnrolledContextAwarenessPolicy,
    resolveEnrolledContextAwarenessPolicy,
} from "./config"
import { logEnrolledContextAwarenessPolicy, normalizeDisabledAgentNames } from "./enrollment"
import { syncToolCache } from "./state/tool-cache"
import { applyManagement, applyOverflowProtection, insertManagementContext } from "./messages"
import { projectOverflow } from "./messages/overflow-protection"
import { buildToolIdList, stripHallucinations } from "./messages/utils"
import { syncToolOrigins } from "./messages/sync"
import { checkSession, setContextCount } from "./state"
import { renderSystemPrompt, renderResetPrompt } from "./prompts"
import { handleStatsCommand } from "./commands/stats"
import { handleContextCommand } from "./commands/context"
import { handleHelpCommand } from "./commands/help"
import { handleSweepCommand } from "./commands/sweep"
import { ICM_CLI_COMMANDS } from "./commands/types"
import { createSessionState, restoreFromPersistence } from "./state/state"
import { flushPendingPersistence, markPersistPending } from "./state/persistence"
import { applyStagedQueue, type ApplyStagedQueueResult } from "./state/staged-queue"
import { evaluateExitCondition } from "./state/phase-transitions"
import { clearTurnBoundary } from "./state/phase-lifecycle"
import {
    estimatePostAnchorGrowth,
    maxRealMessageCreatedAt,
    resolvePostManagementUsage,
    validateRestoredBaseline,
} from "./state/post-management-baseline"
import { assignMessageRefs, insertMessageIdContext } from "./message-ids"
import { getLastUserMessage, getDisplayCeiling } from "./shared-utils"
import { sendIgnoredMessage } from "./ui/notification"
import {
    getCurrentParams,
    getAssistantReasoningTokens,
    hasTokenizedAssistantUsage,
} from "./token-utils"

const COMPACTION_AUTO_ON_WARNING =
    "[ICM] OpenCode auto-compaction detected; it needs to be disabled for ICM to function optimally. If left enabled, it will reduce agent context windows and degrade ICM performance."

export type TerminalAssistantGrade = "V" | "I" | null

export interface TerminalAssistantObservation {
    assistantId: string | null
    observed: boolean
    finish: string | null
    providerExecutedPart: boolean
    grade: TerminalAssistantGrade
    lengthSetRetry: boolean
    liveContinuationTool: boolean
}

/**
 * Chronological order for message records: finite `time.created` first, raw id only as a
 * same-millisecond (or missing/non-finite timestamp) tie-break.
 *
 * Deliberately a local duplicate of OpenCode's `compareChronological` (CP-029), NOT an import:
 * ICM and OpenCode ship separately, and a cross-repo API dependency is not worth buying to
 * share five lines. Kept textually identical to OpenCode's copy so the two can be diffed —
 * the `typeof` guards are redundant with `Number.isFinite` by design, not by oversight.
 *
 * Raw `<`/`>` only, NEVER `localeCompare`: locale collation disagrees with raw order on
 * case-differing id suffixes, and reports 0 for distinct ids differing only by Unicode
 * normalization, which would let one message silently displace another.
 */
function compareChronological(
    a: { id: string; time?: { created?: number } },
    b: { id: string; time?: { created?: number } },
): number {
    const left = a.time?.created
    const right = b.time?.created
    if (
        typeof left !== "number" ||
        typeof right !== "number" ||
        !Number.isFinite(left) ||
        !Number.isFinite(right)
    )
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    if (left < right) return -1
    if (left > right) return 1
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/**
 * Observe the newest non-summary assistant exactly once and classify durable terminal evidence.
 * Selection is chronological rather than transformed-array position, because
 * compaction/injection may reorder the view presented to the hook (CP-042 P-1).
 *
 * It is chronological rather than maximum-ID because message IDs are NOT monotonic (CP-029):
 * OpenCode's `Identifier` keeps only the low 36 bits of the millisecond clock, so ascending ids
 * wrap every ~795 days (most recently 2026-08-14T11:19:55.136Z) and post-wrap `msg_000f…` ids
 * sort below every id from the preceding cycle; January-2026 legacy short ids sort low too.
 * Under max-ID selection a resumed pre-wrap session would pin this observation to a stale
 * assistant permanently — the terminal boundary would never arm, a management phase could
 * outlive its turn, and `finish:"length"` would never set the retry latch.
 */
export function observeTerminalAssistant(
    state: SessionState,
    messages: WithParts[],
    logger: Pick<Logger, "debug">,
): TerminalAssistantObservation {
    let latest: WithParts | undefined
    for (const message of messages) {
        if (message.info.role !== "assistant" || message.info.summary === true) continue
        if (!latest || compareChronological(message.info, latest.info) > 0) {
            latest = message
        }
    }

    if (!latest) {
        return {
            assistantId: null,
            observed: false,
            finish: null,
            providerExecutedPart: false,
            grade: null,
            lengthSetRetry: false,
            liveContinuationTool: false,
        }
    }

    const assistantId = String(latest.info.id)
    const info = latest.info as any
    const finish = typeof info.finish === "string" ? info.finish : null
    const parts = Array.isArray(latest.parts) ? latest.parts : []
    const providerExecutedPart = parts.some(
        (part: any) => part.type === "tool" && part.metadata?.providerExecuted === true,
    )
    const liveContinuationTool = parts.some(
        (part: any) =>
            part.type === "tool" &&
            part.metadata?.providerExecuted !== true &&
            !(part.state?.status === "error" && part.state?.metadata?.interrupted === true),
    )

    if (state.lastObservedTerminalAssistantId === assistantId) {
        return {
            assistantId,
            observed: false,
            finish,
            providerExecutedPart,
            grade: null,
            lengthSetRetry: false,
            liveContinuationTool,
        }
    }

    state.lastObservedTerminalAssistantId = assistantId
    clearTurnBoundary(state)

    let grade: TerminalAssistantGrade = null
    let lengthSetRetry = false
    if (info.error === undefined) {
        if (finish === "length") {
            if (state.contextAwareness.managementPhaseActive) {
                state.turnHasUnresolvedManagementRetry = true
                lengthSetRetry = true
            }
        } else if (info.structured !== undefined) {
            // StructuredOutput is an explicit successful terminal path even though its completed
            // local tool part remains in the message record.
            grade = "V"
        } else if (!liveContinuationTool) {
            if (finish === "stop") {
                grade = providerExecutedPart ? "I" : "V"
            } else if (finish === "unknown") {
                grade = "I"
            }
        }
    }

    if (grade !== null && state.contextAwareness.managementPhaseActive) {
        state.turnBoundaryExit = true
        state.turnBoundaryGeneration = state.managementActivityGeneration
        state.turnBoundaryVoluntary = grade === "V"
    }

    logger.debug("Terminal assistant observed", {
        assistantId,
        finish,
        providerExecutedPart,
        grade,
        lengthSetRetry,
        liveContinuationTool,
        assistantError: info.error !== undefined,
        phaseActive: state.contextAwareness.managementPhaseActive,
        queuePresent: state.stagedOps.length > 0,
        generation: state.managementActivityGeneration,
    })

    return {
        assistantId,
        observed: true,
        finish,
        providerExecutedPart,
        grade,
        lengthSetRetry,
        liveContinuationTool,
    }
}

export function applyQueueOnOverflowPreflight(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
): ApplyStagedQueueResult | null {
    if (config.contextAwareness.overflowProtection?.enabled === false) {
        return null
    }
    if (state.stagedOps.length === 0) {
        return null
    }

    const projection = projectOverflow(state, config, messages)
    if (projection === null || projection.projected <= projection.triggerThreshold) {
        return null
    }

    const applied = applyStagedQueue(state, messages, logger)
    const baseTokens = state.contextAwareness.lastTokenCount
    if (baseTokens !== null) {
        const adjusted = Math.max(0, baseTokens - applied.preAnchorDelta)
        const displayCeiling = getDisplayCeiling(state)
        setContextCount(state, {
            count: adjusted,
            usagePct:
                displayCeiling > 0 ? Math.round((adjusted / displayCeiling) * 100) : null,
            provenance: "derived",
        })
    }
    state.overflowQueueAppliedThisStep = {
        opCount: applied.opCount,
        totalDelta: applied.totalDelta,
    }
    markPersistPending(state, "overflow-queue-apply")
    logger.info("Overflow queue-execution applied", {
        opCount: applied.opCount,
        totalDelta: applied.totalDelta,
        preAnchorDelta: applied.preAnchorDelta,
    })
    return applied
}

async function emitUserFacingWarnings(
    client: any,
    sessionID: string,
    state: SessionState,
    messages: WithParts[],
    logger: Logger,
    warnings: Pick<OverflowWarning, "message">[],
): Promise<void> {
    if (warnings.length === 0) return
    if (typeof client?.session?.prompt !== "function") {
        logger.debug("ICM warning emission skipped — client.session.prompt unavailable", {
            count: warnings.length,
        })
        return
    }
    const params = getCurrentParams(state, messages, logger)
    for (const warning of warnings) {
        await sendIgnoredMessage(client, sessionID, warning.message, params, logger)
    }
}

/**
 * Extract token usage from the last assistant message and update context awareness state.
 *
 * Dual-denominator system:
 *   - displayPct: count / display ceiling (limit.input || contextLimit; matches TUI, shown to model)
 *   - thresholdPct: count / usableCapacity (internal, for all threshold comparisons)
 *
 * Counts all tokens the model processes:
 *   count = input + cache.read + cache.write + output
 *
 * For Anthropic, input/cache.read/cache.write are disjoint partitions of total input
 * (per Anthropic docs: total_input = input_tokens + cache_read + cache_creation).
 * cache.write MUST be included — excluding it causes dramatic underreporting,
 * especially with ICM active (message modifications invalidate prefix caches,
 * shifting tokens from cache.read to cache.write).
 *
 * NOTE (CP-ICM-reasoning-token-overflow-accounting): `count` here is deliberately the
 * reasoning-EXCLUSIVE quantity D (= input + cache.read + cache.write + output). opencode's stored
 * `tokens.output` is ALREADY reasoning-exclusive — getUsage() stores safe(outputTokens −
 * reasoningTokens) and keeps `reasoning` separate (opencode PR #21047) — so D is what the TUI
 * display and the management thresholds are calibrated on, and it must stay that way. The step's
 * reasoning IS replayed into the next request, so it is captured separately in
 * state.contextAwareness.overflowReasoningCarry and added back ONLY inside the overflow projection
 * (overflow-protection.ts), the sole consumer that needs the true next-request size. (The earlier
 * eecf68a rationale — "outputTokens already includes reasoning, so adding it double-counts" — was
 * false: the stored value already has reasoning subtracted, so the prior `+ reasoning` was a
 * correct compensation that eecf68a wrongly removed.)
 */
export function updateContextUsage(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
    isNewTurn: boolean,
): void {
    if (!config.contextAwareness.enabled) {
        return
    }

    if (state.modelContextLimit === undefined || state.modelContextLimit === 0) {
        return // No model limits captured yet
    }

    const enrolledPolicy = ensureEnrolledContextAwarenessPolicy(
        state,
        config.contextAwareness,
        (message, details) => logger.warn(message, details),
    )
    if (!enrolledPolicy) return

    // Find the last assistant message with token data
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (msg.info.role !== "assistant") continue

        const assistantInfo = msg.info as any
        // Widened predicate (§2.6): select the last assistant with a genuine tokenized reading —
        // output > 0 OR reasoning > 0. MUST NOT use input > 0 (Anthropic's input excludes cached
        // tokens and can be 0 with efficient caching). A completed reasoning-only step (stored
        // output = outputTokens − reasoning = 0, reasoning > 0) is a valid omitted-reasoning source
        // and must not be skipped.
        if (hasTokenizedAssistantUsage(assistantInfo.tokens)) {
            const inputTokens = assistantInfo.tokens?.input ?? 0
            const cacheRead = assistantInfo.tokens?.cache?.read ?? 0
            const cacheWrite = assistantInfo.tokens?.cache?.write ?? 0
            const outputTokens = assistantInfo.tokens?.output ?? 0
            const reasoning = assistantInfo.tokens?.reasoning ?? 0
            // count is the reasoning-EXCLUSIVE base D (§2.1). opencode's stored tokens.output is
            // already reasoning-exclusive (getUsage subtracts reasoning; PR #21047), so D matches
            // the TUI + thresholds. The exact reasoning is captured in overflowReasoningCarry below
            // and added back ONLY in the overflow projection — never here.
            let count = inputTokens + cacheRead + cacheWrite + outputTokens

            // Capture previous token count for accumulation delta (before writeback guard)
            const previousTokenCount = state.contextAwareness.lastTokenCount

            // Dual-denominator system:
            // displayPct uses the display ceiling (limit.input || contextLimit; matches TUI,
            //   shown to model) — input-limited models (codex/GPT-5.x) divide by the input window
            // thresholdPct uses usableCapacity (internal, for threshold comparisons)
            const contextLimit = state.modelContextLimit
            let displayPct = Math.round((count / getDisplayCeiling(state)) * 100)
            const usable = state.contextAwareness.usableCapacity ?? contextLimit
            let thresholdPct = Math.round((count / usable) * 100)
            // Surface 7 (tripwire): the RAW scan thresholdPct, captured before the baseline branch
            // may overwrite thresholdPct with the effective value. Observability only.
            const rawThresholdPct = thresholdPct

            // === POST-MANAGEMENT STICKY BASELINE RESOLUTION (CP-ICM-sticky-baseline-accounting) ===
            // Replaces the one-shot lastStepHadManagementTool writeback guard. While a baseline
            // is active, a backward-scan reading sourced from the anchor message or older is
            // provably stale → HOLD the post-op estimate; a strictly-post-anchor reading is
            // genuine → RELEASE and adopt it (higher OR lower — R1). Here `count` is the raw scan
            // total (the candidate rawReading) and `msg` is the selected scan message.
            // (lastStepHadManagementTool is RETAINED for the sunset/inject — only its count-
            // substitution role is superseded here.)
            const baseline = state.contextAwareness.postManagementBaseline
            let ranCleanTotal = false
            if (baseline && baseline.active) {
                const growth = estimatePostAnchorGrowth(state, messages, baseline)
                const resolved = resolvePostManagementUsage({
                    baseline,
                    scanMsgId: msg.info.id,
                    scanMsgCreatedAt: msg.info.time.created,
                    rawReading: count,
                    growth,
                    isNewTurn,
                    maxRealMessageCreatedAt: maxRealMessageCreatedAt(messages),
                })
                count = resolved.effectiveCount
                // Recompute both pcts from the effective count using the SAME denominators as the
                // clean-step path (displayPct ÷ getDisplayCeiling, thresholdPct ÷ usable) so a
                // held/reconciled step can never flip denominators.
                displayPct = Math.round((count / getDisplayCeiling(state)) * 100)
                thresholdPct = Math.round((count / usable) * 100)
                setContextCount(state, {
                    count,
                    usagePct: displayPct,
                    provenance: resolved.released ? "measured" : "derived",
                })
                state.contextAwareness.postManagementBaseline = resolved.newBaseline
                // CP-ICM-reasoning-token-overflow-accounting (§2.3): update the overflow carry with
                // provenance. RELEASE adopts the strictly-post-anchor scan message as a genuine
                // clean total, so the carry becomes THAT message's own reasoning (= `reasoning`).
                // HOLD/RECONCILE keeps the base missing BOTH R_prev (the baseline's source reading)
                // AND R_anchor (the management anchor's own reasoning), so carry = R_prev (the
                // baseline's carry, read `?? 0` defensively for a legacy/unpopulated baseline — M2c)
                // + the anchor's reasoning looked up BY ID (correct even after an R2 reconcile
                // advances anchorCreatedAt while retaining anchorMessageId). R2 passes the carry
                // through unchanged — post-anchor growth folds into baselineCount; the carry stays
                // disjoint.
                if (resolved.released) {
                    state.contextAwareness.overflowReasoningCarry = reasoning
                } else {
                    state.contextAwareness.overflowReasoningCarry =
                        (baseline.overflowReasoningCarry ?? 0) +
                        getAssistantReasoningTokens(messages, baseline.anchorMessageId)
                }
                if (resolved.reconciled && resolved.newBaseline) {
                    // R2: refresh the paired display % on the rolled-forward baseline (the pure
                    // resolve cannot compute getDisplayCeiling) and persist the new anchor/count.
                    resolved.newBaseline.baselineUsagePct = displayPct
                    markPersistPending(state, "baseline-turn-end-reconcile")
                } else if (resolved.released) {
                    // Baseline cleared — flush the clear so a resume does not rehydrate a stale one.
                    markPersistPending(state, "baseline-released")
                }
                if (resolved.released) {
                    // Adopted a genuine post-anchor API total → treat as a clean total below.
                    ranCleanTotal = true
                }
                logger.debug("Post-management baseline", {
                    held: resolved.held,
                    released: resolved.released,
                    reconciled: resolved.reconciled,
                    growth,
                    count,
                    displayPct,
                    thresholdPct,
                })
            } else {
                // No active baseline — normal clean path (identical to the prior else branch).
                setContextCount(state, {
                    count,
                    usagePct: displayPct,
                    provenance: "measured",
                })
                // CP-ICM-reasoning-token-overflow-accounting (§2.2 clean path): the carry is the
                // selected assistant's own reasoning — exactly the reasoning absent from D.
                state.contextAwareness.overflowReasoningCarry = reasoning
                ranCleanTotal = true
            }

            // === ACCUMULATION ANCHOR / RESUME DERIVE (CP-ICM-state-persistence DD-1/B5) ===
            // Runs ONLY on a clean-total step (RELEASE or no-baseline) so `count` is the fresh
            // API total (§8 / HIGH-2). On HELD/RECONCILED steps `count` is the estimate, so this
            // is SKIPPED and accumulationNeedsDerive / accumulationAnchorNeedsReset stay pending
            // until the first clean step (protects mode-optimize checkpoint accounting across a
            // resume-mid-hold). Precedence: resume-derive > deferred re-anchor > session-start seed.
            //
            // Captured BEFORE the derive branch clears the flag: when the resume-derive runs it
            // reconstructs the FULL `count - accumulationAnchor`, so the positive-delta block below
            // must be skipped this step — otherwise a resume-mid-hold RELEASE whose genuine reading
            // is HIGHER than the held estimate double-counts: (count - anchor) + (count - estimate).
            // Scoped to the resume-derive case only (true iff accumulationNeedsDerive was set); the
            // anchor-reset and session-start branches do not reconstruct the counter, so they keep
            // the normal delta behavior.
            const derivedThisStep = state.accumulationNeedsDerive
            if (ranCleanTotal) {
                if (state.accumulationNeedsDerive) {
                    // First post-resume step: reconstruct the counter from the anchor.
                    // restoreFromPersistence only sets this flag when the anchor was present,
                    // so an absent anchor never reaches here (no max(0, count - undefined) → NaN).
                    if (state.accumulationAnchor !== undefined) {
                        state.accumulationCounter = Math.max(0, count - state.accumulationAnchor)
                    }
                    state.accumulationNeedsDerive = false
                } else if (state.accumulationAnchorNeedsReset) {
                    // One-step-deferred capture: a prior reset (inject.ts) or compaction
                    // (utils.ts) zeroed the counter before `count` was in scope.
                    state.accumulationAnchor = count
                    state.accumulationAnchorNeedsReset = false
                    markPersistPending(state, "accumulation-anchor-reset")
                } else if (state.accumulationAnchor === undefined) {
                    // Session-start seed: first valid count of a session that has not yet hit a
                    // checkpoint/capacity zeroing — the one new once-per-session persist.
                    state.accumulationAnchor = count
                    markPersistPending(state, "accumulation-anchor-session-start")
                }
            }

            // === ACCUMULATION COUNTER (§3.6) ===
            // Track token deltas for assessment checkpoint trigger.
            // Only positive deltas count — management-induced reductions don't reduce counter.
            if (previousTokenCount !== null && !derivedThisStep) {
                const delta = count - previousTokenCount
                if (delta > 0) {
                    state.accumulationCounter += delta
                }
            }

            // === ASSESSMENT CHECKPOINT TRIGGER (§3.3) ===
            // Fires when accumulation counter reaches the configured interval.
            // mode-optimize: accumulationInterval.optimize (default 150000)
            // mode-cyclic: accumulationInterval.cyclic (default 0 = disabled)
            // Uses state.resolvedMode (runtime-resolved "auto") with enrolled-policy fallback.
            // Defense-in-depth: resolve "auto" here using modelContextLimit (guaranteed
            // non-zero by the gate at function entry). The system prompt handler SHOULD
            // have resolved state.resolvedMode already, but if hook ordering or timing
            // leaves it unresolved, "auto" would fall through to cyclic interval (0),
            // permanently preventing checkpoints from firing — a deadlock.
            let effectiveMode = state.resolvedMode ?? enrolledPolicy.configuredMode
            if (effectiveMode === "auto") {
                effectiveMode =
                    state.modelContextLimit! >= config.contextAwareness.modeAutoThreshold
                        ? "optimize"
                        : "cyclic"
            }
            const accumulationInterval =
                effectiveMode === "optimize"
                    ? enrolledPolicy.accumulationInterval.optimize
                    : enrolledPolicy.accumulationInterval.cyclic

            // Pre-compute capacity-would-fire for §3.3 simultaneous trigger precedence
            // and C2 fix (turn-boundary deferral). Computed early so checkpoint trigger
            // can skip when capacity will take priority.
            const managementPhaseThreshold = enrolledPolicy.thresholds.managementPhase
            const wouldCapacityFire =
                managementPhaseThreshold > 0 &&
                thresholdPct >= managementPhaseThreshold &&
                !state.contextAwareness.managementPhaseActive

            if (
                accumulationInterval > 0 &&
                !state.contextAwareness.managementPhaseActive &&
                !state.assessmentCheckpointActive &&
                !isNewTurn && // C2 fix: defer checkpoint to next step at turn boundary
                !wouldCapacityFire // M2 fix: capacity takes priority per §3.3
            ) {
                if (state.accumulationCounter >= accumulationInterval) {
                    // Event-driven activation: first checkpoint activates ICM
                    if (!state.contextAwareness.activated) {
                        state.contextAwareness.activated = true
                        logger.info("ICM activated — assessment checkpoint event")
                    }
                    state.assessmentCheckpointActive = true
                    state.assessmentStepCounter = 0
                    state.assessmentCompletePending = false
                    state.checkpointEpoch++
                    state.accumulationCounter = 0
                    state.accumulationAnchor = count // DD-1/B5: re-anchor at the live zeroing
                    state.initManagementUsedThisEpoch = false // Reset for new epoch (§3.6)
                    logger.info("Assessment checkpoint fired", {
                        epoch: state.checkpointEpoch,
                        interval: accumulationInterval,
                    })
                    markPersistPending(state, "checkpoint-fire")
                }
            }

            // === ASSESSMENT CLOSURE (§3.4) ===
            // Assessment closes on: turn boundary, step limit, capacity threshold.
            // Capacity threshold closure handled in the MANAGEMENT PHASE section below.
            if (state.assessmentCheckpointActive) {
                state.assessmentStepCounter++

                if (isNewTurn) {
                    state.assessmentCheckpointActive = false
                    state.assessmentCompletePending = true
                    logger.info("Assessment closed — turn boundary")
                } else if (
                    state.assessmentStepCounter >= config.contextAwareness.assessmentStepLimit
                ) {
                    state.assessmentCheckpointActive = false
                    state.assessmentCompletePending = true
                    logger.info("Assessment closed — step limit", {
                        steps: state.assessmentStepCounter,
                    })
                }
            }

            // === ICM EVENT-DRIVEN ACTIVATION ===
            // Activation fires when the first management-relevant event occurs:
            // assessment checkpoint (accumulation-driven) or capacity threshold.
            // Before activation, inject.ts returns early — no operational injection.
            // After activation (one-way flip), all injection is gated by individual thresholds.

            // === CRITICAL ACTIVE STATE ===
            // Continuously tracks whether usage >= critical threshold
            const criticalThreshold = enrolledPolicy.thresholds.critical
            if (criticalThreshold > 0) {
                state.contextAwareness.criticalActive = thresholdPct >= criticalThreshold
            }

            // === MANAGEMENT PHASE — CAPACITY THRESHOLD ENTRY + THREE-TIER EXIT ===
            // Capacity thresholds apply to both modes (§2.4). Hysteresis and exit
            // hierarchy are shared. mode-optimize also enters management via
            // init-management CLI (handled in command handler).
            // managementPhaseThreshold pre-computed above (for checkpoint guard)

            // Entry-relative hard floor (§11)
            const hardFloorTokens =
                config.contextAwareness.hardFloor.enabled && !state.resetActive
                    ? state.managementEntryTokenCount *
                      config.contextAwareness.hardFloor.retentionPct
                    : 0
            const overManagementFloor = hardFloorTokens > 0 ? (hardFloorTokens / usable) * 100 : 0

            if (managementPhaseThreshold > 0) {
                // ENTRY: sticky — only set true when crossing UP through threshold
                if (
                    thresholdPct >= managementPhaseThreshold &&
                    !state.contextAwareness.managementPhaseActive
                ) {
                    // §3.3: Capacity threshold overrides assessment checkpoint
                    if (state.assessmentCheckpointActive) {
                        state.assessmentCheckpointActive = false
                        state.assessmentStepCounter = 0
                        logger.info("Assessment closed — capacity threshold override")
                    }
                    // C3 fix: unconditionally clear pending assessment notice.
                    // Turn-boundary closure may have set this before capacity entry runs.
                    state.assessmentCompletePending = false

                    // Event-driven activation: capacity threshold activates ICM
                    if (!state.contextAwareness.activated) {
                        state.contextAwareness.activated = true
                        logger.info("ICM activated — capacity threshold event")
                    }
                    state.contextAwareness.managementPhaseActive = true
                    state.managementEntryTokenCount = count
                    state.phaseReason = "capacity-threshold"
                    // H6: cycle count increments at exit, not entry (§3.6)
                    // Reset accumulation counter on capacity-triggered management (§3.6)
                    state.accumulationCounter = 0
                    state.accumulationAnchor = count // DD-1/B5: re-anchor at the live zeroing
                    state.initManagementUsedThisEpoch = false
                    logger.info("Management cycle entered", {
                        thresholdPct,
                        cycleCount: state.contextAwareness.managementCycleCount,
                        phaseReason: "capacity-threshold",
                    })
                    markPersistPending(state, "capacity-entry")
                }
            }

            // EXIT CONDITIONS — evaluated by pure function for testability.
            // C3 (defect 13): this is a SIBLING of the capacity-entry gate above, NOT nested
            // inside it — so an active management phase exits regardless of
            // managementPhaseThreshold. For threshold > 0, entry then exit still run on the same
            // step, in the same order, with the same effects (capacity-entered phases unchanged).
            // For threshold === 0 (capacity management disabled), init-management/reset-entered
            // phases can still exit via the tiers (PATH A is guarded off in evaluateExitCondition).
            if (state.contextAwareness.managementPhaseActive) {
                // C1 (§3.5): consume the promote-management signal for this step before
                // exit evaluation. A successful `icm-cmd promote` last step resets the sunset
                // counter WITHOUT setting lastStepHadManagementTool (which drives sunset and
                // status-event cadence, not count provenance) or managementCycleCount.
                const cliManaged = state.cliManagementOccurredLastStep
                state.cliManagementOccurredLastStep = false
                // Surface 7 (observability-only): the sticky baseline suppressed a stale-high
                // reading that WOULD have hit PATH A (the no-exit pin) on the raw scan. No behavior
                // change — purely a tripwire to confirm the fix is doing work in the wild.
                if (
                    managementPhaseThreshold > 0 &&
                    rawThresholdPct >= managementPhaseThreshold &&
                    thresholdPct < managementPhaseThreshold
                ) {
                    logger.debug("Sticky baseline averted a PATH-A stale pin", {
                        rawThresholdPct,
                        effectiveThresholdPct: thresholdPct,
                        managementPhaseThreshold,
                    })
                }
                const exitResult = evaluateExitCondition({
                    thresholdPct,
                    managementPhaseThreshold,
                    overManagementFloor,
                    turnBoundaryExit: state.turnBoundaryExit,
                    turnBoundaryGeneration: state.turnBoundaryGeneration,
                    turnBoundaryVoluntary: state.turnBoundaryVoluntary,
                    managementActivityGeneration: state.managementActivityGeneration,
                    lastStepHadManagementTool: state.lastStepHadManagementTool,
                    lastManagementSucceeded: state.lastManagementSucceeded,
                    stepsSinceManagement: state.stepsSinceManagement,
                    sunsetTurns: config.contextAwareness.sunsetSteps,
                    cliManagementOccurred: cliManaged,
                    executeCompleted: state.executeCompletedPendingExit,
                    stagedOpsEmpty: state.stagedOps.length === 0,
                })

                // Apply exit result to state
                state.stepsSinceManagement = exitResult.newStepsSinceManagement
                if (exitResult.turnBoundaryConsumed) {
                    state.turnBoundaryExit = false
                    state.turnBoundaryGeneration = null
                    // A matching Tier-2 candidate carries its grade through overflow to inject;
                    // stale/non-Tier-2 signals are fully cleared now.
                    state.turnBoundaryVoluntary =
                        exitResult.admittedTurnBoundaryGrade === "V"
                }
                if (exitResult.executeCompletedConsumed) {
                    state.executeCompletedPendingExit = false
                }
                if (exitResult.shouldExit) {
                    state.cooldownPending = true
                    state.lastExitTier = exitResult.exitTier // H2: track for E.7 notice
                    const tierName =
                        exitResult.exitTier === 0
                            ? "execute-management completion"
                            : exitResult.exitTier === 1
                              ? "over-management floor"
                              : exitResult.exitTier === 2
                                ? "turn-end closure"
                                : "within-turn sunset"
                    logger.info(`Management cycle ended — ${tierName}`, {
                        thresholdPct,
                        exitTier: exitResult.exitTier,
                        ...(exitResult.exitTier === 1 ? { overManagementFloor } : {}),
                        ...(exitResult.exitTier === 3
                            ? {
                                  stepsSinceManagement: exitResult.newStepsSinceManagement,
                              }
                            : {}),
                    })
                }

                // Phase preservation: managementPhaseActive stays true when cooldownPending
                // is set. This allows the threshold gate in insertManagementContext (§7.5)
                // to pass so cooldown can fire. inject.ts sets managementPhaseActive = false
                // after firing the cooldown message.
            }

            // === DEBUG INVARIANT CHECKS ===
            // Stale turnBoundaryExit while management phase inactive indicates
            // a signal leak — the guard at boundary detection should prevent this.
            if (!state.contextAwareness.managementPhaseActive && state.turnBoundaryExit) {
                logger.warn("INVARIANT: stale turnBoundaryExit while management phase inactive", {
                    turnBoundaryExit: state.turnBoundaryExit,
                    managementPhaseActive: state.contextAwareness.managementPhaseActive,
                    managementCycleCount: state.contextAwareness.managementCycleCount,
                })
            }

            // === ADVISORY RE-ARMING (uses thresholdPct) ===
            if (
                state.contextAwareness.advisoryShown &&
                enrolledPolicy.thresholds.advisory > 0 &&
                thresholdPct < enrolledPolicy.thresholds.advisory
            ) {
                state.contextAwareness.advisoryShown = false
                logger.debug("Advisory re-armed — utilization dropped below threshold", {
                    thresholdPct,
                    threshold: enrolledPolicy.thresholds.advisory,
                })
            }

            // === MANAGEMENT-PHASE RE-ARMING (uses thresholdPct) ===
            if (
                state.contextAwareness.managementPhaseShown &&
                managementPhaseThreshold > 0 &&
                thresholdPct < managementPhaseThreshold
            ) {
                state.contextAwareness.managementPhaseShown = false
                logger.debug("Management-phase re-armed — utilization dropped below threshold", {
                    thresholdPct,
                    threshold: managementPhaseThreshold,
                })
            }

            // === CRITICAL RE-ARMING (uses thresholdPct) ===
            if (
                state.contextAwareness.criticalShown &&
                criticalThreshold > 0 &&
                thresholdPct < criticalThreshold
            ) {
                state.contextAwareness.criticalShown = false
                logger.debug("Critical re-armed — utilization dropped below threshold", {
                    thresholdPct,
                    threshold: criticalThreshold,
                })
            }

            logger.debug("Context usage updated", {
                count,
                contextLimit,
                displayPct,
                thresholdPct,
                usableCapacity: usable,
                activated: state.contextAwareness.activated,
                criticalActive: state.contextAwareness.criticalActive,
                accumulationCounter: state.accumulationCounter,
                configuredMode: enrolledPolicy.configuredMode,
                modeSource: enrolledPolicy.modeSource,
                resolvedMode: state.resolvedMode,
                effectiveAccumulationInterval: accumulationInterval,
                managementPhaseThreshold,
                criticalThreshold: enrolledPolicy.thresholds.critical,
                tkInput: inputTokens,
                tkCacheRead: cacheRead,
                tkCacheWrite: cacheWrite,
                tkOutput: outputTokens,
                tkReasoning: reasoning,
                // CP-ICM-reasoning-token-overflow-accounting: the reasoning-exclusive D above
                // (count) plus the carry the overflow projection adds back — log both for
                // verifiability. reasoningInclusiveTokens = O = D + R.
                overflowReasoningCarry: state.contextAwareness.overflowReasoningCarry,
                reasoningInclusiveTokens: count + state.contextAwareness.overflowReasoningCarry,
            })
            return
        }
    }
}

export function preflightOverflowAccounting(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
): void {
    if (config.contextAwareness.enabled) return
    if (!config.contextAwareness.overflowProtection.enabled) return
    if (state.modelContextLimit === undefined || state.modelContextLimit === 0) return

    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (msg.info.role !== "assistant") continue

        const assistantInfo = msg.info as any
        // Widened predicate (§2.6/§2.7): output > 0 OR reasoning > 0 — the reasoning-only step is a
        // valid omitted-reasoning source in overflow-only mode too.
        if (!hasTokenizedAssistantUsage(assistantInfo.tokens)) continue

        const inputTokens = assistantInfo.tokens?.input ?? 0
        const cacheRead = assistantInfo.tokens?.cache?.read ?? 0
        const cacheWrite = assistantInfo.tokens?.cache?.write ?? 0
        const outputTokens = assistantInfo.tokens?.output ?? 0
        const reasoning = assistantInfo.tokens?.reasoning ?? 0
        // Reasoning-EXCLUSIVE base D (§2.1). This overflow-only preflight has no sticky baseline
        // (§2.7), so the carry is simply this reading's own reasoning (clean path); a one-site fix
        // would silently leave overflow-only mode under-projecting reasoning.
        const count = inputTokens + cacheRead + cacheWrite + outputTokens
        const displayCeiling = getDisplayCeiling(state)

        setContextCount(state, {
            count,
            usagePct:
                displayCeiling > 0 ? Math.round((count / displayCeiling) * 100) : null,
            provenance: "measured",
        })
        state.contextAwareness.overflowReasoningCarry = reasoning
        if (state.contextAwareness.usableCapacity == null) {
            state.contextAwareness.usableCapacity =
                state.modelInputLimit && state.modelInputLimit > 0
                    ? Math.min(state.modelContextLimit, state.modelInputLimit)
                    : state.modelContextLimit
        }
        logger.debug("Overflow preflight accounting updated with context awareness disabled", {
            count,
            usagePct: state.contextAwareness.lastUsagePct,
            usableCapacity: state.contextAwareness.usableCapacity,
            overflowReasoningCarry: reasoning,
            reasoningInclusiveTokens: count + reasoning,
        })
        return
    }
}

const INTERNAL_AGENT_SIGNATURES = [
    "You are a title generator",
    "You are a helpful AI assistant tasked with summarizing conversations",
    "Summarize what was done in this conversation",
]

// Match OpenCode core's SessionPrompt.OUTPUT_TOKEN_MAX (session/prompt.ts, session/llm.ts)
// This is the cap on output token reservation used by isOverflow() to compute usable input capacity.
const OUTPUT_TOKEN_MAX = 32_000

// Match OpenCode core's SessionCompaction.COMPACTION_BUFFER (session/compaction.ts:30) — the
// default token reserve isOverflow() subtracts below the input ceiling before auto-compaction.
const COMPACTION_BUFFER = 20_000

/**
 * Compute usableCapacity matching OpenCode core's isOverflow() logic.
 *
 * From opencode/src/session/compaction.ts (isOverflow):
 *   const output   = Math.min(model.limit.output, OUTPUT_TOKEN_MAX) || OUTPUT_TOKEN_MAX
 *   const reserved = config.compaction?.reserved ?? Math.min(COMPACTION_BUFFER, maxOutputTokens)
 *   const usable   = model.limit.input ? model.limit.input - reserved : context - output
 * (maxOutputTokens === this function's `output`.)
 *
 * This ensures ICM's threshold percentages are computed against the same denominator
 * OpenCode uses to auto-compact, so ICM curates BEFORE compaction (compaction ON) and
 * leaves adequate margin before the hard context_length error (compaction OFF).
 *
 * Reserve (CP-ICM-displaypct-input-ceiling DD-2 + refinement): the input branch subtracts
 * OpenCode's ACTUAL configured reserve when captured. `configuredReserve` is the value the
 * `config` plugin hook captured from OpenCode's resolved `config.compaction.reserved`
 * (index.ts → PluginConfig.compactionReserved). It is passed here via `??` exactly like isOverflow:
 * a captured 0 means zero reserve (kept); undefined (unset, or hook not yet run) falls back to
 * `min(COMPACTION_BUFFER, output)` — today's exact-for-default value, which also neutralizes any
 * hook-ordering risk (never worse than the default). The non-input branch (Anthropic/Google) is
 * unchanged — already an exact match for isOverflow, so `configuredReserve` is ignored there.
 */
export function computeUsableCapacity(
    model: {
        limit: { context: number; output: number; input?: number }
    },
    configuredReserve?: number,
): number {
    const context = model.limit.context
    const output = Math.min(model.limit.output, OUTPUT_TOKEN_MAX) || OUTPUT_TOKEN_MAX
    if (model.limit.input) {
        // Input-limited (codex/GPT-5.x): mirror isOverflow's input branch (input - reserved).
        // ?? (not ||): a configured 0 is a real value (zero reserve), matching isOverflow.
        const reserved = configuredReserve ?? Math.min(COMPACTION_BUFFER, output)
        return model.limit.input - reserved
    }
    // Non-input branch unchanged: context - maxOutputTokens.
    return context - output
}

export const MODEL_LIMIT_CATALOG_TIMEOUT_MS = 2_000

type CatalogBody = ConfigProvidersResponses[200]
type CatalogModelLimit = Model["limit"]
type CatalogLimitIdentity = {
    providerId: Provider["id"]
    modelId: Model["id"]
}
type CatalogClient = Partial<Pick<PluginInput["client"], "config">>

interface CatalogLimitObservation {
    identity: CatalogLimitIdentity
    limit: CatalogModelLimit
}

type SystemObservedModel = Pick<Model, "id" | "providerID" | "limit"> & {
    /** Legacy host compatibility: some OpenCode hook payloads expose modelID beside id. */
    modelID?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(record, key)
}

function isCatalogDefault(value: unknown): value is CatalogBody["default"] {
    return isRecord(value) && Object.values(value).every((entry) => typeof entry === "string")
}

/**
 * Narrow the legacy client's runtime body against the installed SDK v2 catalog contract, then
 * copy only the exact selected model identity and three numeric limits. The broader provider
 * record can contain credentials/options and never escapes this boundary.
 */
function narrowCatalogLimit(
    value: unknown,
    identity: ModelLimitIdentity,
): CatalogLimitObservation | null {
    if (!isRecord(value) || !Array.isArray(value.providers) || !isCatalogDefault(value.default)) {
        return null
    }

    const provider = value.providers.find(
        (candidate): candidate is Record<string, unknown> =>
            isRecord(candidate) && candidate.id === identity.providerId,
    )
    if (!provider || !isRecord(provider.models) || !hasOwn(provider.models, identity.modelId)) {
        return null
    }

    const selected = provider.models[identity.modelId]
    if (
        !isRecord(selected) ||
        selected.id !== identity.modelId ||
        selected.providerID !== identity.providerId ||
        !isRecord(selected.limit)
    ) {
        return null
    }

    const context = selected.limit.context
    const output = selected.limit.output
    const input = selected.limit.input
    if (
        typeof context !== "number" ||
        !Number.isFinite(context) ||
        context <= 0 ||
        typeof output !== "number" ||
        !Number.isFinite(output) ||
        output < 0 ||
        (input !== undefined &&
            (typeof input !== "number" || !Number.isFinite(input) || input < 0))
    ) {
        return null
    }

    const limit: CatalogModelLimit = {
        context,
        output,
        ...(input === undefined ? {} : { input }),
    }
    return {
        identity: { ...identity },
        limit,
    }
}

function resolveModeForLimit(
    enrolledPolicy: EnrolledContextAwarenessPolicy,
    contextLimit: number,
    autoThreshold: number,
) {
    if (enrolledPolicy.configuredMode !== "auto") return enrolledPolicy.configuredMode
    return contextLimit >= autoThreshold ? "optimize" : "cyclic"
}

function hasCurrentModelLimits(state: SessionState, identity: ModelLimitIdentity): boolean {
    return (
        state.modelLimitsFor?.providerId === identity.providerId &&
        state.modelLimitsFor.modelId === identity.modelId &&
        typeof state.modelContextLimit === "number" &&
        Number.isFinite(state.modelContextLimit) &&
        state.modelContextLimit > 0 &&
        typeof state.contextAwareness.usableCapacity === "number" &&
        Number.isFinite(state.contextAwareness.usableCapacity) &&
        state.contextAwareness.usableCapacity > 0
    )
}

type CatalogFetchResult =
    | { kind: "response"; response: unknown }
    | { kind: "error" }
    | { kind: "timeout" }

/**
 * Supply the missing current-request model limits before the existing accounting gate. This is a
 * prerequisite resolver only: it neither scans messages for usage nor duplicates accounting.
 */
export async function hydrateCurrentModelLimits(
    client: CatalogClient,
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
    timeoutMs = MODEL_LIMIT_CATALOG_TIMEOUT_MS,
): Promise<"current" | "hydrated" | "fallback"> {
    const params = getCurrentParams(state, messages, logger)
    if (!params.providerId || !params.modelId) return "fallback"
    const identity: ModelLimitIdentity = {
        providerId: params.providerId,
        modelId: params.modelId,
    }
    if (hasCurrentModelLimits(state, identity)) return "current"

    if (!client.config || typeof client.config.providers !== "function") {
        logger.debug("Model-limit catalog hydration unavailable", {
            providerId: identity.providerId,
            modelId: identity.modelId,
            reason: "method-absent",
        })
        return "fallback"
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    const request = Promise.resolve()
        .then(() => client.config!.providers())
        .then(
            (response): CatalogFetchResult => ({ kind: "response", response }),
            (): CatalogFetchResult => ({ kind: "error" }),
        )
    const timeout = new Promise<CatalogFetchResult>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "timeout" }), Math.max(0, timeoutMs))
    })
    const result = await Promise.race([request, timeout])
    if (timer !== undefined) clearTimeout(timer)

    if (result.kind === "timeout") {
        logger.warn("Model-limit catalog hydration timed out", {
            providerId: identity.providerId,
            modelId: identity.modelId,
            timeoutMs,
        })
        return "fallback"
    }
    if (result.kind === "error") {
        logger.warn("Model-limit catalog hydration failed", {
            providerId: identity.providerId,
            modelId: identity.modelId,
            reason: "request-error",
        })
        return "fallback"
    }
    if (!isRecord(result.response) || !("data" in result.response)) {
        logger.debug("Model-limit catalog hydration returned no data", {
            providerId: identity.providerId,
            modelId: identity.modelId,
        })
        return "fallback"
    }

    const observation = narrowCatalogLimit(result.response.data, identity)
    if (!observation) {
        logger.debug("Model-limit catalog hydration rejected response", {
            providerId: identity.providerId,
            modelId: identity.modelId,
            reason: "tuple-or-limit-invalid",
        })
        return "fallback"
    }
    const usableCapacity = computeUsableCapacity(
        { limit: observation.limit },
        config.compactionReserved,
    )
    if (!Number.isFinite(usableCapacity) || usableCapacity <= 0) {
        logger.debug("Model-limit catalog hydration rejected capacity", {
            providerId: identity.providerId,
            modelId: identity.modelId,
            reason: "capacity-non-positive",
        })
        return "fallback"
    }

    const enrolledPolicy = ensureEnrolledContextAwarenessPolicy(
        state,
        config.contextAwareness,
        (message, details) => logger.warn(message, details),
    )
    if (!enrolledPolicy) return "fallback"
    const resolvedMode = resolveModeForLimit(
        enrolledPolicy,
        observation.limit.context,
        config.contextAwareness.modeAutoThreshold,
    )

    // No await occurs between validation and this synchronous commit. Explicit undefined clears a
    // stale input ceiling when switching to a model without a dedicated input limit.
    state.modelContextLimit = observation.limit.context
    state.modelInputLimit = observation.limit.input
    state.contextAwareness.usableCapacity = usableCapacity
    state.modelLimitsFor = { ...observation.identity }
    state.resolvedMode = resolvedMode
    logger.debug("Hydrated current-request model limits", {
        providerId: identity.providerId,
        modelId: identity.modelId,
        source: "provider-catalog",
        contextLimit: observation.limit.context,
        inputLimit: observation.limit.input,
        outputLimit: observation.limit.output,
        usableCapacity,
        resolvedMode,
    })
    return "hydrated"
}

export function createSystemPromptHandler(
    sessions: Map<string, SessionState>,
    logger: Logger,
    config: PluginConfig,
) {
    return async (
        input: {
            sessionID?: string
            model: SystemObservedModel
        },
        output: { system: string[] },
    ) => {
        // H2 fix: check internal-agent signatures BEFORE caching model limits.
        // Title generator and summarizer use small models — caching their limits
        // would overwrite the real session's modelContextLimit/usableCapacity.
        const systemText = output.system.join("\n")
        if (INTERNAL_AGENT_SIGNATURES.some((sig) => systemText.includes(sig))) {
            logger.info("Skipping ICM system prompt injection for internal agent")
            return
        }

        // Guard against missing sessionID (internal agents like title gen may not provide it)
        if (!input.sessionID) {
            return
        }

        // Session-scoped logger (DD-1/R1): everything past this point logs to this
        // session's per-session daily file.
        const slog = logger.forSession(input.sessionID)

        // Map-based gating: look up session state
        let state = sessions.get(input.sessionID)

        // Compaction-restart recovery: if no managed Map state reaches this accepted system hook,
        // restore from persistence. Current OpenCode compaction does invoke messages.transform first,
        // but that handler returns when the Map entry is absent; this system hook remains the
        // second-chance recovery path rather than the only hook that fires.
        if (!state) {
            const recovered = createSessionState()
            recovered.sessionId = input.sessionID
            const persisted = await restoreFromPersistence(recovered, input.sessionID, slog)
            if (persisted) {
                if (!recovered.agentName) {
                    slog.warn(
                        "Cold recovery agent identity unavailable; session remains outside managed recovery",
                        {
                            sessionID: input.sessionID,
                            observedModelId: input.model?.modelID ?? input.model?.id,
                        },
                    )
                    return
                }
                // The policy is process-local, so cold recovery seeds the first observed model
                // only when absent and derives once from the persisted enrollment identity.
                recovered.modelId ??= input.model?.modelID ?? input.model?.id
                // Preserve the subagent hard-off gate; primary and non-disabled sessions recover.
                const disabledAgents = normalizeDisabledAgentNames(
                    config.contextAwareness.disabledAgents,
                )
                const isExempt =
                    recovered.isSubAgent &&
                    recovered.agentName != null &&
                    disabledAgents.includes(recovered.agentName)
                if (!isExempt) {
                    recovered.enrolledContextAwareness = resolveEnrolledContextAwarenessPolicy(
                        config.contextAwareness,
                        recovered.agentName,
                        recovered.modelId,
                    )
                    logEnrolledContextAwarenessPolicy(slog, config.contextAwareness, recovered)
                    sessions.set(input.sessionID, recovered)
                    state = recovered
                    slog.info("Compaction-restart recovery: restored session from persistence", {
                        sessionID: input.sessionID,
                        agentName: recovered.agentName,
                        isSubAgent: recovered.isSubAgent,
                        enrollmentModelId: recovered.modelId,
                        configuredMode: recovered.enrolledContextAwareness.configuredMode,
                        modeSource: recovered.enrolledContextAwareness.modeSource,
                    })
                }
            }
            if (!state) {
                return
            }
        }

        // Cache model limits on the session-specific state
        if (input.model?.limit?.context) {
            state.modelContextLimit = input.model.limit.context
            // Display ceiling for input-limited models (codex/GPT-5.x): undefined for
            // Anthropic/Google. Consumed by getDisplayCeiling (CP-ICM-displaypct-input-ceiling).
            state.modelInputLimit = input.model.limit.input

            // Compute usableCapacity from model limits — matches OpenCode core isOverflow().
            // config.compactionReserved is OpenCode's actual configured reserve captured by the
            // `config` plugin hook (undefined → default fallback inside computeUsableCapacity).
            const usable = computeUsableCapacity(input.model, config.compactionReserved)
            state.contextAwareness.usableCapacity = usable
            const observedModelId = input.model.modelID ?? input.model.id
            state.modelLimitsFor =
                input.model.providerID && observedModelId
                    ? { providerId: input.model.providerID, modelId: observedModelId }
                    : null
            slog.debug("Cached model limits", {
                contextLimit: state.modelContextLimit,
                usableCapacity: usable,
                modelOutputLimit: input.model.limit.output,
                modelInputLimit: input.model.limit.input,
            })
            slog.debug("System prompt handler model object keys", {
                keys: Object.keys(input.model),
            })
        }

        const enrolledPolicy = ensureEnrolledContextAwarenessPolicy(
            state,
            config.contextAwareness,
            (message, details) => slog.warn(message, details),
        )
        if (!enrolledPolicy) return

        // === AUTO-MODE RESOLUTION (§2.1) ===
        // Resolve the enrolled "auto" policy against the current model context limit on every
        // system hook. Explicit enrolled modes remain pinned for the session.
        const resolvedMode = state.modelContextLimit
            ? resolveModeForLimit(
                  enrolledPolicy,
                  state.modelContextLimit,
                  config.contextAwareness.modeAutoThreshold,
              )
            : enrolledPolicy.configuredMode
        state.resolvedMode = resolvedMode

        // Host permissions: if host denies a tool for this agent, respect that.
        // "Most restrictive wins" between ICM config and opencode.json.
        const agentPerms = state.agentName
            ? config.hostPermissions.agentToolPermissions.get(state.agentName)
            : undefined
        const hostDeniesForPrompt = (toolName: string) =>
            agentPerms?.deny?.includes(toolName) ?? false

        const flags = {
            prune: config.tools.prune.permission !== "deny" && !hostDeniesForPrompt("prune"),
            distill:
                config.tools.distill.permission !== "deny" &&
                !hostDeniesForPrompt("extract-distill"),
            compress:
                config.tools.compress.permission !== "deny" && !hostDeniesForPrompt("compress"),
            contextAwareness: config.contextAwareness.enabled,
            modeOptimize: resolvedMode === "optimize",
            modeCyclic: resolvedMode === "cyclic" || resolvedMode === "auto",
        }

        const executeManagement = flags.prune || flags.distill || flags.compress

        if (!executeManagement) {
            return
        }

        // System prompt is ALWAYS present from turn 1 when ICM is enabled.
        // No activation gate. Modes of Management section orients the model.
        // This is part of the static cached prefix — identical every turn.
        output.system.push(renderSystemPrompt({ ...flags, executeManagement }))

        // §13.5.1: Inject reset protocol prompt during active reset.
        // reset.md provides batch processing guidance — only present while resetActive.
        if (state.resetActive) {
            output.system.push(renderResetPrompt())
        }
    }
}

/**
 * Decide whether this step belongs to the configured snapshot stream.
 *
 * The management-mode fields are sampled immediately before
 * insertManagementContext(). That preserves an exiting phase/checkpoint step even
 * when insertion consumes its pending notice and clears the underlying state.
 */
export function shouldSaveContextSnapshot(
    snapshots: PluginConfig["snapshots"],
    state: SessionState,
): boolean {
    if (snapshots === "off") return false
    if (snapshots === "all") return true

    return (
        state.contextAwareness.managementPhaseActive ||
        state.managementPhaseEntryThisStep ||
        state.assessmentCheckpointActive ||
        state.assessmentCompletePending ||
        state.overflowEventThisStep
    )
}

export function createChatMessageTransformHandler(
    client: any,
    sessions: Map<string, SessionState>,
    logger: Logger,
    config: PluginConfig,
    modelLimitCatalogTimeoutMs = MODEL_LIMIT_CATALOG_TIMEOUT_MS,
) {
    return async (input: {}, output: { messages: WithParts[] }) => {
        // Extract sessionID from messages — messages.transform input is {}
        const lastUser = getLastUserMessage(output.messages)
        const sessionID = lastUser?.info.sessionID
        if (!sessionID) {
            return
        }

        // Map-based gating: if session is not in the Map, skip all processing
        const state = sessions.get(sessionID)
        if (!state) {
            return
        }

        // Session-scoped logger (DD-1/R1): the whole transform pipeline (context
        // usage, tool-cache sync, manageable-map build, injection) logs to this
        // session's per-session daily file.
        const slog = logger.forSession(sessionID)

        // Backfill agentName from message data if not yet cached (H1 defense-in-depth)
        if (!state.agentName && lastUser?.info) {
            const msgAgent = (lastUser.info as any).agent
            if (typeof msgAgent === "string" && msgAgent) {
                state.agentName = msgAgent
                slog.debug("Backfilled agentName from lastUser.info.agent", {
                    agentName: msgAgent,
                    sessionID,
                })
            }
        }

        await checkSession(state, slog, output.messages)
        state.overflowQueueAppliedThisStep = undefined

        // MED-2 (CP-ICM-sticky-baseline-accounting): a restore rehydrated a baseline without a
        // message array, so the anchor-presence check is deferred to here — the first transform
        // with output.messages. If the anchor is gone AND only OLDER survivors remain, the
        // discriminator's normal auto-release cannot fire (it only releases on a post-anchor
        // scan), so clear the stale baseline explicitly. One-shot: the flag clears after this
        // check regardless. (If resetOnCompaction already ran via checkSession, it cleared both
        // the baseline and this flag, so this is a no-op then.)
        if (state.postManagementBaselineNeedsValidation) {
            const anchorId = state.contextAwareness.postManagementBaseline?.anchorMessageId
            if (validateRestoredBaseline(state, output.messages)) {
                slog.debug(
                    "Post-management baseline cleared on resume — anchor absent from array",
                    {
                        anchorMessageId: anchorId,
                    },
                )
            }
        }

        // Strip hallucinated ICM tags from prior assistant output before any processing.
        // Models sometimes echo <icm-id> tags; stripping early prevents reinforcement.
        stripHallucinations(output.messages)

        // Assign message refs early — establishes msg0000-style IDs for compress boundaries
        assignMessageRefs(state, output.messages)

        // CP-042: terminal evidence comes from the latest completed assistant record, not from
        // admission of the next user message. Observe before exit evaluation below.
        observeTerminalAssistant(state, output.messages, slog)

        // === NEW USER TURN DETECTION ===
        // Retained for sticky-baseline/checkpoint/status/sunset accounting only. CP-042 removes
        // user-message admission as evidence of assistant completion.
        const lastUserMsg = getLastUserMessage(output.messages)
        const currentUserMsgId = lastUserMsg?.info.id ?? null
        const isNewTurn =
            currentUserMsgId !== null &&
            state.lastUserMessageId !== null &&
            currentUserMsgId !== state.lastUserMessageId

        // CP-ICM-cache-injection-gating: expose the turn-start signal to the status-injection
        // event predicate (inject.ts). Set UNCONDITIONALLY each step so it self-resets to false
        // on non-turn-start steps (a conditional set would latch true). Transient, NOT persisted.
        // Audit L1: ALSO treat the first observed user message of an already-activated session as a
        // status turn-start. lastUserMessageId is not restored across compaction/restart, so a
        // resumed activated session would otherwise miss turn-start status until the next event.
        // This broadens ONLY the cosmetic status flag — isNewTurn keeps its
        // lastUserMessageId !== null guard untouched. The `activated` gate
        // prevents spurious pre-activation status on a fresh session's first turn.
        state.isNewTurnThisStep =
            isNewTurn ||
            (currentUserMsgId !== null &&
                state.lastUserMessageId === null &&
                state.contextAwareness.activated)

        if (isNewTurn) {
            // Existing within-turn sunset semantics reset on a new user turn. This does not arm
            // Tier 2; observeTerminalAssistant owns completion evidence.
            state.stepsSinceManagement = 0
            slog.debug("New user turn detected", {
                previousUserMsgId: state.lastUserMessageId,
                newUserMsgId: currentUserMsgId,
            })
        }
        state.lastUserMessageId = currentUserMsgId

        // Per-step management tool detection for Tier-3 sunset, the post-tool status opportunity,
        // and capacity-list cadence. This flag does not classify lastTokenCount provenance: staging
        // tools set it without changing the model view.
        const lastAssistant = output.messages.findLast((m) => m.info.role === "assistant")
        state.lastStepHadManagementTool =
            lastAssistant?.parts?.some(
                (p: any) =>
                    p.type === "tool" &&
                    (p.tool === "prune" ||
                        p.tool === "extract-distill" ||
                        p.tool === "compress" ||
                        p.tool === "execute-management"),
            ) ?? false

        await hydrateCurrentModelLimits(
            client,
            state,
            config,
            slog,
            output.messages,
            modelLimitCatalogTimeoutMs,
        )
        updateContextUsage(state, config, slog, output.messages, isNewTurn)
        preflightOverflowAccounting(state, config, slog, output.messages)

        // CP-ICM-cache-injection-gating: detect the FIRST step of a management phase (entry)
        // for the status-injection event predicate, regardless of entry path. Capacity entry
        // flips managementPhaseActive inside updateContextUsage (above); init-management / reset
        // flip it in a prior hook — both are caught here as active-now AND not-active-last-step.
        // Nothing between updateContextUsage and insertManagementContext mutates managementPhaseActive.
        state.managementPhaseEntryThisStep =
            state.contextAwareness.managementPhaseActive && !state.managementPhaseActiveLastStep

        syncToolCache(state, config, slog, output.messages)
        buildToolIdList(state, output.messages, slog)

        syncToolOrigins(state, slog, output.messages)

        applyQueueOnOverflowPreflight(state, config, slog, output.messages)

        // applyManagement() re-applies EXISTING management-mark stubs deterministically every step so history
        // stays byte-stable across requests. The DCP-inherited automatic strategies that used to
        // add NEW marks here (deduplication / supersede-writes / purge-errors) were removed
        // (CP-ICM-remove-automatic-strategies); manual prune / extract-distill / compress / sweep are now
        // the only sources of management marks, so there is no work-phase history mutation to gate.
        applyManagement(state, slog, config, output.messages)

        const pendingUserWarnings: Pick<OverflowWarning, "message">[] = []
        if (config.compactionAuto !== false && !state.compactionMisconfigWarned) {
            state.compactionMisconfigWarned = true
            pendingUserWarnings.push({ message: COMPACTION_AUTO_ON_WARNING })
            slog.debug("OpenCode auto-compaction detected; ICM using degraded boundary", {
                compactionAuto: config.compactionAuto,
                target: "usableCapacity",
                usableCapacity: state.contextAwareness.usableCapacity,
                warningEmitted: true,
            })
        }

        const overflowResult = applyOverflowProtection(state, slog, config, output.messages)
        pendingUserWarnings.push(...overflowResult.warnings)

        // CP-044 C-23 decision table: sample before insertion, which may consume an
        // assessment-close notice or close an exiting management phase.
        const saveSnapshotThisStep = shouldSaveContextSnapshot(config.snapshots, state)

        insertManagementContext(state, config, slog, output.messages)

        // CP-ICM-cache-injection-gating: remember the phase-active level for the NEXT step's
        // entry detection. Read AFTER inject — inject flips managementPhaseActive=false on the
        // cooldown/exit step, so the exit step is correctly NOT treated as an entry next step.
        state.managementPhaseActiveLastStep = state.contextAwareness.managementPhaseActive

        // CP-ICM-cache-injection-gating (audit M1/M2): consume the one-shot CLI-management status
        // signal AFTER inject has read it, so promote/reset surface status for exactly one step.
        state.managementStatusDueThisStep = false

        // Insert <icm-id> tags into each message (must come after all other injections)
        insertMessageIdContext(state, config, slog, output.messages)

        await emitUserFacingWarnings(
            client,
            sessionID,
            state,
            output.messages,
            slog,
            pendingUserWarnings,
        )

        if (state.sessionId && saveSnapshotThisStep) {
            await slog.saveContext(state.sessionId, output.messages)
        }

        // Coalesced end-of-step persistence flush (CP-ICM-state-persistence A1): at most
        // one disk write per transform step, only when a persisted field changed this step.
        // flushPendingPersistence clears the flag on success, re-arms on failure. Uses slog
        // (not logger) so the save log de-interleaves into the per-session file.
        if (state.persistPending && state.sessionId) {
            void flushPendingPersistence(state, slog)
        }
    }
}

const ICM_MESSAGE_ID_TAG_REGEX = /<icm-id>(?:msg\d{4}|b\d+)<\/icm-id>/g

/**
 * Strip hallucinated ICM tags from the text displayed to the user.
 *
 * The message transform's stripHallucinations prevents tags from persisting
 * in API context; this handler prevents them from reaching the UI.
 * Hooks into "experimental.text.complete" — fires when the model finishes
 * generating each text part.
 */
export function createTextCompleteHandler() {
    return async (
        _input: { sessionID: string; messageID: string; partID: string },
        output: { text: string },
    ) => {
        output.text = output.text.replace(ICM_MESSAGE_ID_TAG_REGEX, "")
    }
}

const CLI_COMMAND_SET = new Set<string>(ICM_CLI_COMMANDS)

const getCliCommandSentinel = (subcommand: string): string =>
    `__ICM_${subcommand.toUpperCase().replace(/-/g, "_")}_HANDLED__`

export function createCommandExecuteHandler(
    client: any,
    sessions: Map<string, SessionState>,
    logger: Logger,
    config: PluginConfig,
    workingDirectory: string,
) {
    return async (
        input: { command: string; sessionID: string; arguments: string },
        _output: { parts: any[] },
    ) => {
        if (!config.commands.enabled) {
            return
        }

        if (input.command === "icm") {
            // Session-scoped logger (DD-1/R1): command handling logs to this
            // session's per-session daily file.
            const slog = logger.forSession(input.sessionID)

            const messagesResponse = await client.session.messages({
                path: { id: input.sessionID },
            })
            const messages = (messagesResponse.data || messagesResponse) as WithParts[]

            // Use existing session state from Map. If not present (command ran
            // before chat.message, or session is not ICM-managed), create a
            // temporary state for diagnostic output WITHOUT adding to the Map.
            // This prevents /icm commands from bypassing the enablement gate.
            const realState = sessions.get(input.sessionID)
            let state = realState
            if (!state) {
                state = createSessionState()
                state.sessionId = input.sessionID
                // Don't add to sessions Map — this is a temporary state for commands only
                await restoreFromPersistence(state, input.sessionID, slog)
            }

            const args = (input.arguments || "").trim().split(/\s+/).filter(Boolean)
            const subcommand = args[0]?.toLowerCase() || ""
            const _subArgs = args.slice(1)
            const isCliOnlyCommand = CLI_COMMAND_SET.has(subcommand)

            if (isCliOnlyCommand) {
                const message = `${subcommand} is a CLI command for agents. Instruct the agent if you want management initiated.`
                await sendIgnoredMessage(
                    client,
                    input.sessionID,
                    message,
                    getCurrentParams(state, messages, slog),
                    slog,
                )
                slog.info("CLI-only command rejected from slash-command path", { subcommand })
                throw new Error(getCliCommandSentinel(subcommand))
            }

            if (subcommand === "context") {
                await handleContextCommand({
                    client,
                    state,
                    logger: slog,
                    sessionId: input.sessionID,
                    messages,
                })
                throw new Error("__ICM_CONTEXT_HANDLED__")
            }

            if (subcommand === "stats") {
                await handleStatsCommand({
                    client,
                    state,
                    logger: slog,
                    sessionId: input.sessionID,
                    messages,
                })
                throw new Error("__ICM_STATS_HANDLED__")
            }

            if (subcommand === "sweep") {
                await handleSweepCommand({
                    client,
                    state,
                    config,
                    logger: slog,
                    sessionId: input.sessionID,
                    messages,
                    args: _subArgs,
                    workingDirectory,
                })
                throw new Error("__ICM_SWEEP_HANDLED__")
            }

            // D3 (defect 12): init-management / promote / reset are CLI-only commands handled
            // by the IPC server (ipc-server.ts), which imports and invokes the handlers directly.
            // The slash-command path rejects them above (CLI_COMMAND_SET → throws before reaching
            // here), so per-command dispatch branches would be unreachable dead code. The TUI
            // rejection (defense-in-depth) and the user-facing branches (context/stats/sweep/help)
            // remain.

            await handleHelpCommand({
                client,
                state,
                logger: slog,
                sessionId: input.sessionID,
                messages,
            })
            throw new Error("__ICM_HELP_HANDLED__")
        }
    }
}
