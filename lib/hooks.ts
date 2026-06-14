import type { SessionState, WithParts } from "./state"
import type { Logger } from "./logger"
import type { PluginConfig } from "./config"
import { syncToolCache } from "./state/tool-cache"
import { deduplicate, supersedeWrites, purgeErrors } from "./strategies"
import { prune, insertPruneToolContext } from "./messages"
import { buildToolIdList, stripHallucinations } from "./messages/utils"
import { syncToolOrigins } from "./messages/sync"
import { checkSession } from "./state"
import { renderSystemPrompt, renderResetPrompt } from "./prompts"
import { handleStatsCommand } from "./commands/stats"
import { handleContextCommand } from "./commands/context"
import { handleHelpCommand } from "./commands/help"
import { handleSweepCommand } from "./commands/sweep"
import { ICM_CLI_COMMANDS } from "./commands/types"
import { createSessionState, restoreFromPersistence } from "./state/state"
import { flushPendingPersistence, markPersistPending } from "./state/persistence"
import { evaluateExitCondition } from "./state/phase-transitions"
import { assignMessageRefs, insertMessageIdContext } from "./message-ids"
import { getLastUserMessage } from "./shared-utils"
import { sendIgnoredMessage } from "./ui/notification"
import { getCurrentParams } from "./strategies/utils"

/**
 * Extract token usage from the last assistant message and update context awareness state.
 *
 * Dual-denominator system:
 *   - displayPct: count / contextLimit (matches TUI, shown to model)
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
 * NOTE: reasoning tokens are NOT added separately. For Anthropic extended thinking,
 * outputTokens already includes reasoning (the AI SDK maps output_tokens which
 * covers both visible output and thinking tokens). Adding reasoning separately
 * would double-count. This matches OpenCode's own compaction formula
 * (session/compaction.ts isOverflow: input + output + cache.read + cache.write).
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

    // Find the last assistant message with token data
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (msg.info.role !== "assistant") continue

        const assistantInfo = msg.info as any
        // MUST use output > 0, NOT input > 0. Anthropic's input excludes cached tokens
        // and can be 0 with efficient caching, causing scan to skip recent messages.
        if (assistantInfo.tokens?.output != null && assistantInfo.tokens.output > 0) {
            const inputTokens = assistantInfo.tokens.input
            const cacheRead = assistantInfo.tokens?.cache?.read ?? 0
            const cacheWrite = assistantInfo.tokens?.cache?.write ?? 0
            const outputTokens = assistantInfo.tokens?.output ?? 0
            const reasoning = assistantInfo.tokens?.reasoning ?? 0
            // outputTokens already includes reasoning for Anthropic extended thinking
            // (AI SDK: outputTokens = output_tokens which covers visible + thinking).
            // Do NOT add reasoning separately — that double-counts.
            let count = inputTokens + cacheRead + cacheWrite + outputTokens

            // Capture previous token count for accumulation delta (before writeback guard)
            const previousTokenCount = state.contextAwareness.lastTokenCount

            // Dual-denominator system:
            // displayPct uses contextLimit (matches TUI, shown to model)
            // thresholdPct uses usableCapacity (internal, for threshold comparisons)
            const contextLimit = state.modelContextLimit
            let displayPct = Math.round((count / contextLimit) * 100)
            const usable = state.contextAwareness.usableCapacity ?? contextLimit
            let thresholdPct = Math.round((count / usable) * 100)

            // Post-management writeback guard: don't overwrite estimates with stale API tokens.
            // When the previous step had a management tool, the API tokens from that step
            // reflect pre-management state. The tool's writeback estimate is more accurate.
            // Self-corrects on next step when fresh API data arrives.
            if (state.lastStepHadManagementTool && state.contextAwareness.lastTokenCount !== null) {
                count = state.contextAwareness.lastTokenCount
                displayPct = state.contextAwareness.lastUsagePct ?? displayPct
                thresholdPct = Math.round((count / usable) * 100)
                logger.debug("Post-management: using writeback estimates", {
                    count,
                    thresholdPct,
                    displayPct,
                })
            } else {
                state.contextAwareness.lastTokenCount = count
                state.contextAwareness.lastUsagePct = displayPct // What the model sees

                // === ACCUMULATION ANCHOR / RESUME DERIVE (CP-ICM-state-persistence DD-1/B5) ===
                // Runs only on a NON-writeback step so `count` is the clean API total
                // (§8: the anchor must capture the fresh, non-writeback count). Precedence:
                // resume-derive > deferred re-anchor (reset/compaction) > session-start seed.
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
            if (previousTokenCount !== null) {
                const delta = count - previousTokenCount
                if (delta > 0) {
                    state.accumulationCounter += delta
                }
            }

            // === ASSESSMENT CHECKPOINT TRIGGER (§3.3) ===
            // Fires when accumulation counter reaches the configured interval.
            // mode-optimize: accumulationInterval.optimize (default 150000)
            // mode-cyclic: accumulationInterval.cyclic (default 0 = disabled)
            // Uses state.resolvedMode (runtime-resolved "auto") with config fallback.
            // Defense-in-depth: resolve "auto" here using modelContextLimit (guaranteed
            // non-zero by the gate at function entry). The system prompt handler SHOULD
            // have resolved state.resolvedMode already, but if hook ordering or timing
            // leaves it unresolved, "auto" would fall through to cyclic interval (0),
            // permanently preventing checkpoints from firing — a deadlock.
            let effectiveMode = state.resolvedMode ?? config.contextAwareness.mode
            if (effectiveMode === "auto") {
                effectiveMode =
                    state.modelContextLimit! >= config.contextAwareness.modeAutoThreshold
                        ? "optimize"
                        : "cyclic"
            }
            const accumulationInterval =
                effectiveMode === "optimize"
                    ? config.contextAwareness.accumulationInterval.optimize
                    : config.contextAwareness.accumulationInterval.cyclic

            // Pre-compute capacity-would-fire for §3.3 simultaneous trigger precedence
            // and C2 fix (turn-boundary deferral). Computed early so checkpoint trigger
            // can skip when capacity will take priority.
            const managementPhaseThreshold = config.contextAwareness.thresholds.managementPhase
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
            const criticalThreshold = config.contextAwareness.thresholds.critical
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
                // exit evaluation. A successful `icm promote` last step resets the sunset
                // counter WITHOUT setting lastStepHadManagementTool (which drives the
                // post-management token writeback guard, hooks.ts:94) or managementCycleCount.
                const cliManaged = state.cliManagementOccurredLastStep
                state.cliManagementOccurredLastStep = false
                const exitResult = evaluateExitCondition({
                    thresholdPct,
                    managementPhaseThreshold,
                    overManagementFloor,
                    turnBoundaryExit: state.turnBoundaryExit,
                    lastStepHadManagementTool: state.lastStepHadManagementTool,
                    lastManagementSucceeded: state.lastManagementSucceeded,
                    stepsSinceManagement: state.stepsSinceManagement,
                    sunsetTurns: config.contextAwareness.sunsetSteps,
                    cliManagementOccurred: cliManaged,
                })

                // Apply exit result to state
                state.stepsSinceManagement = exitResult.newStepsSinceManagement
                if (exitResult.turnBoundaryConsumed) {
                    state.turnBoundaryExit = false
                }
                if (exitResult.shouldExit) {
                    state.cooldownPending = true
                    state.lastExitTier = exitResult.exitTier // H2: track for E.7 notice
                    const tierName =
                        exitResult.exitTier === 1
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
                // is set. This allows the threshold gate in insertPruneToolContext (§7.5)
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
                config.contextAwareness.thresholds.advisory > 0 &&
                thresholdPct < config.contextAwareness.thresholds.advisory
            ) {
                state.contextAwareness.advisoryShown = false
                logger.debug("Advisory re-armed — utilization dropped below threshold", {
                    thresholdPct,
                    threshold: config.contextAwareness.thresholds.advisory,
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
                resolvedMode: state.resolvedMode,
                effectiveAccumulationInterval: accumulationInterval,
                managementPhaseThreshold,
                criticalThreshold: config.contextAwareness.thresholds.critical,
                tkInput: inputTokens,
                tkCacheRead: cacheRead,
                tkCacheWrite: cacheWrite,
                tkOutput: outputTokens,
                tkReasoning: reasoning,
            })
            return
        }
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

/**
 * Compute usableCapacity matching OpenCode core's isOverflow() logic exactly.
 *
 * From opencode/src/session/compaction.ts:
 *   const output = Math.min(model.limit.output, OUTPUT_TOKEN_MAX) || OUTPUT_TOKEN_MAX
 *   const usable = model.limit.input || context - output
 *
 * This ensures ICM's threshold percentages are computed against the same denominator
 * OpenCode uses to determine when to auto-compact, so the two systems stay aligned.
 */
function computeUsableCapacity(model: {
    limit: { context: number; output: number; input?: number }
}): number {
    const context = model.limit.context
    const output = Math.min(model.limit.output, OUTPUT_TOKEN_MAX) || OUTPUT_TOKEN_MAX
    return model.limit.input || context - output
}

export function createSystemPromptHandler(
    sessions: Map<string, SessionState>,
    logger: Logger,
    config: PluginConfig,
) {
    return async (
        input: {
            sessionID?: string
            model: { limit: { context: number; output: number; input?: number } }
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

        // Compaction-restart recovery: if Map is empty but persisted state exists,
        // restore from persistence. Only system.transform fires after compaction restart
        // (no chat.message, no messages.transform).
        if (!state) {
            const recovered = createSessionState()
            recovered.sessionId = input.sessionID
            const persisted = await restoreFromPersistence(recovered, input.sessionID, slog)
            if (persisted) {
                // Verify this was a managed session (primary or enabled agent)
                const disabledAgents = config.contextAwareness.disabledAgents ?? []
                const isExempt =
                    recovered.isSubAgent &&
                    recovered.agentName != null &&
                    disabledAgents.includes(recovered.agentName)
                if (!isExempt) {
                    sessions.set(input.sessionID, recovered)
                    state = recovered
                    slog.info("Compaction-restart recovery: restored session from persistence", {
                        sessionID: input.sessionID,
                        agentName: recovered.agentName,
                        isSubAgent: recovered.isSubAgent,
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

            // Compute usableCapacity from model limits — matches OpenCode core isOverflow()
            const usable = computeUsableCapacity(input.model)
            state.contextAwareness.usableCapacity = usable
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

        // === AUTO-MODE RESOLUTION (§2.1) ===
        // Resolve "auto" to "cyclic" or "optimize" based on model context limit.
        // Must happen AFTER caching model limits, BEFORE computing flags.
        let resolvedMode = config.contextAwareness.mode as import("./state/types").ManagementMode
        if (resolvedMode === "auto" && state.modelContextLimit) {
            resolvedMode =
                state.modelContextLimit >= config.contextAwareness.modeAutoThreshold
                    ? "optimize"
                    : "cyclic"
        }
        // Per-model mode override (§2.1): modelModes takes precedence over auto-resolution.
        // Primary source: state.modelId (cached from chat.message hook).
        // Fallback: probe input.model for modelID/id (system prompt handler type
        // declares only { limit }, but OpenCode may pass more at runtime).
        const modelId = state.modelId ?? (input.model as any)?.modelID ?? (input.model as any)?.id
        if (modelId && config.contextAwareness.modelModes[modelId]) {
            const modelMode = config.contextAwareness.modelModes[modelId]
            if (modelMode === "cyclic" || modelMode === "optimize") {
                resolvedMode = modelMode
                slog.debug("Mode override from modelModes", { modelId, modelMode })
            }
        }

        // Per-agent mode override (§2.1): most specific, takes precedence over modelModes
        if (state.agentName && config.contextAwareness.agentModes[state.agentName]) {
            const agentMode = config.contextAwareness.agentModes[state.agentName]
            if (agentMode === "cyclic" || agentMode === "optimize") {
                resolvedMode = agentMode
                slog.debug("Mode override from agentModes", {
                    agentName: state.agentName,
                    agentMode,
                })
            }
        }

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

        if (!flags.prune && !flags.distill && !flags.compress) {
            return
        }

        // System prompt is ALWAYS present from turn 1 when ICM is enabled.
        // No activation gate. Modes of Management section orients the model.
        // This is part of the static cached prefix — identical every turn.
        output.system.push(renderSystemPrompt(flags))

        // §13.5.1: Inject reset protocol prompt during active reset.
        // reset.md provides batch processing guidance — only present while resetActive.
        if (state.resetActive) {
            output.system.push(renderResetPrompt())
        }
    }
}

/**
 * CP-ICM-cache-aware-operations (F4): a transform step is "cache-coherent" for applying NEW
 * automatic-strategy marks (dedup / supersede-writes / purge-errors) when it is already a
 * management/mutation step or a natural boundary — so the mark's one-time byte-exact prefix break
 * costs ~0 marginal cache. On ordinary in-loop steps the strategies are skipped; they re-detect
 * idempotently from toolIdList at the next eligible step (no collect-then-apply queue, D3).
 * coherentMoments=false → always eligible (legacy every-step behavior). This NEVER gates prune() —
 * prune re-applies EXISTING stubs deterministically every step (byte-stable) and must always run.
 *
 * Audit MED-1: uses strategyTurnBoundaryThisStep (the STRICT isNewTurn), NOT isNewTurnThisStep —
 * A1's L1 fix broadened the latter to fire on the first-observed step of a restored session, which
 * is NOT a real cache-coherent boundary. Running history-mutating strategies there could break a
 * hot prefix cache on resume — exactly what F4 avoids.
 */
export function strategyMomentEligible(state: SessionState, config: PluginConfig): boolean {
    if (!config.strategies.coherentMoments) return true
    return (
        state.contextAwareness.managementPhaseActive ||
        state.strategyTurnBoundaryThisStep ||
        state.lastStepHadManagementTool
    )
}

/**
 * CP-ICM-strategy-logging (observability-only): the dominant reason a step is strategy-eligible,
 * mirroring strategyMomentEligible's `||` precedence (managementPhase → strict turn boundary →
 * post-management-tool). Reason values are the EXACT guard flags so a log reader maps reason →
 * source flag with zero ambiguity — note the STRICT `strategyTurnBoundaryThisStep` per audit MED-1,
 * NOT the broadened `isNewTurnThisStep`. Only called on eligible steps under `debug`; `"none"` is
 * defensive (unreachable when coherentMoments is on and the step is eligible).
 */
export function strategyMomentReason(state: SessionState, config: PluginConfig): string {
    if (!config.strategies.coherentMoments) return "coherentMomentsOff"
    if (state.contextAwareness.managementPhaseActive) return "managementPhaseActive"
    if (state.strategyTurnBoundaryThisStep) return "strategyTurnBoundaryThisStep"
    if (state.lastStepHadManagementTool) return "lastStepHadManagementTool"
    return "none"
}

export function createChatMessageTransformHandler(
    client: any,
    sessions: Map<string, SessionState>,
    logger: Logger,
    config: PluginConfig,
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

        // Strip hallucinated ICM tags from prior assistant output before any processing.
        // Models sometimes echo <icm-id> tags; stripping early prevents reinforcement.
        stripHallucinations(output.messages)

        // Assign message refs early — establishes msg0000-style IDs for compress boundaries
        assignMessageRefs(state, output.messages)

        // === TURN BOUNDARY DETECTION (for management phase turn-end closure) ===
        // Detect when a new user message appears — signals previous turn ended.
        // Must happen before updateContextUsage so the turn-end exit signal is
        // available for the hysteresis logic.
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
        // This broadens ONLY the cosmetic status flag — isNewTurn (which drives Tier-2 turn-end
        // closure) keeps its lastUserMessageId !== null guard untouched. The `activated` gate
        // prevents spurious pre-activation status on a fresh session's first turn.
        // Audit MED-1: this broadened flag is consumed SOLELY by the inject status predicate. F4
        // (strategyMomentEligible) must NOT use it — the first-observed restore step is not a real
        // cache-coherent boundary and F4 mutates history bytes. F4 reads strategyTurnBoundaryThisStep
        // (the STRICT isNewTurn) instead, set below.
        state.isNewTurnThisStep =
            isNewTurn ||
            (currentUserMsgId !== null &&
                state.lastUserMessageId === null &&
                state.contextAwareness.activated)
        // CP-ICM-cache-aware-operations (audit MED-1): strict turn boundary for F4 strategy
        // eligibility — the genuine previous-turn-ended signal, WITHOUT A1's L1 broadening.
        state.strategyTurnBoundaryThisStep = isNewTurn

        if (isNewTurn) {
            // Signal for hysteresis if previous turn had successful management
            // Guard: only signal when management phase is active (§3.5.1)
            if (state.turnHadSuccessfulManagement && state.contextAwareness.managementPhaseActive) {
                state.turnBoundaryExit = true
            }
            // Reset per-turn tracking for the new turn
            state.turnHadSuccessfulManagement = false
            state.stepsSinceManagement = 0
            slog.debug("Turn boundary detected", {
                previousUserMsgId: state.lastUserMessageId,
                newUserMsgId: currentUserMsgId,
                turnBoundaryExit: state.turnBoundaryExit,
            })
        }
        state.lastUserMessageId = currentUserMsgId

        // Per-step management tool detection (for management phase hysteresis)
        const lastAssistant = output.messages.findLast((m) => m.info.role === "assistant")
        state.lastStepHadManagementTool =
            lastAssistant?.parts?.some(
                (p: any) =>
                    p.type === "tool" &&
                    (p.tool === "prune" || p.tool === "extract-distill" || p.tool === "compress"),
            ) ?? false

        updateContextUsage(state, config, slog, output.messages, isNewTurn)

        // CP-ICM-cache-injection-gating: detect the FIRST step of a management phase (entry)
        // for the status-injection event predicate, regardless of entry path. Capacity entry
        // flips managementPhaseActive inside updateContextUsage (above); init-management / reset
        // flip it in a prior hook — both are caught here as active-now AND not-active-last-step.
        // Nothing between updateContextUsage and insertPruneToolContext mutates managementPhaseActive.
        state.managementPhaseEntryThisStep =
            state.contextAwareness.managementPhaseActive && !state.managementPhaseActiveLastStep

        syncToolCache(state, config, slog, output.messages)
        buildToolIdList(state, output.messages, slog)

        syncToolOrigins(state, slog, output.messages)

        // CP-ICM-cache-aware-operations (F4): gate ONLY the automatic-strategy NEW-mark detection
        // to cache-coherent moments. The guard wraps the three strategy calls regardless of each
        // strategy's own enabled flag (a disabled strategy no-ops internally either way).
        //
        // CP-ICM-strategy-logging (observability-only): emit one greppable "Strategy moment" line
        // per step recording the gate DECISION — on BOTH the eligible and the skipped paths, so the
        // deferred (skipped) half of F4 is visible (the existing per-strategy "Marked N" lines are
        // firing-only and carry no gate decision/reason/step). Per-strategy NEW-mark counts derive
        // from state.prune.toolIds.size snapshots taken around each call — the three strategies only
        // ADD callIDs to that Set (deduplication.ts:89, supersede-writes.ts:106, purge-errors.ts:83),
        // so each delta is the exact marks that strategy added this step. ALL snapshotting + emission
        // is gated on slog.enabled (the `debug` flag) → ZERO production cost; the F4 gate logic and
        // the strategy calls are byte-for-byte unchanged (behavior is identical with or without debug).
        if (strategyMomentEligible(state, config)) {
            const dbg = slog.enabled
            const beforeMarks = dbg ? state.prune.toolIds.size : 0
            deduplicate(state, slog, config, output.messages)
            const afterDedup = dbg ? state.prune.toolIds.size : 0
            supersedeWrites(state, slog, config, output.messages)
            const afterSupersede = dbg ? state.prune.toolIds.size : 0
            purgeErrors(state, slog, config, output.messages)
            if (dbg) {
                const afterPurge = state.prune.toolIds.size
                slog.debug("Strategy moment", {
                    eligible: true,
                    reason: strategyMomentReason(state, config),
                    applied: afterPurge - beforeMarks,
                    dedup: afterDedup - beforeMarks,
                    supersede: afterSupersede - afterDedup,
                    purgeErrors: afterPurge - afterSupersede,
                    step: state.currentStep,
                })
            }
        } else if (slog.enabled) {
            slog.debug("Strategy moment", { eligible: false, step: state.currentStep })
        }

        // UNGATED (F4): prune re-applies EXISTING stubs deterministically every step (byte-stable),
        // so it must always run — never inside the strategyMomentEligible guard above.
        prune(state, slog, config, output.messages)

        insertPruneToolContext(state, config, slog, output.messages)

        // CP-ICM-cache-injection-gating: remember the phase-active level for the NEXT step's
        // entry detection. Read AFTER inject — inject flips managementPhaseActive=false on the
        // cooldown/exit step, so the exit step is correctly NOT treated as an entry next step.
        state.managementPhaseActiveLastStep = state.contextAwareness.managementPhaseActive

        // CP-ICM-cache-injection-gating (audit M1/M2): consume the one-shot CLI-management status
        // signal AFTER inject has read it, so promote/reset surface status for exactly one step.
        state.managementStatusDueThisStep = false

        // Insert <icm-id> tags into each message (must come after all other injections)
        insertMessageIdContext(state, config, slog, output.messages)

        if (state.sessionId) {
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
