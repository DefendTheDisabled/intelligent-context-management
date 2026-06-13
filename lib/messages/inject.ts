import type { SessionState, WithParts, PhaseReason, ManagementMode } from "../state"
import type { Logger } from "../logger"
import type { PluginConfig } from "../config"
import type { UserMessage } from "@opencode-ai/sdk/v2"
import { renderNudge } from "../prompts"
import {
    extractParameterKey,
    extractFragment,
    createSyntheticTextPart,
    createSyntheticToolPart,
    isIgnoredUserMessage,
    formatPositionHint,
} from "./utils"
import { getFilePathsFromParameters, isProtected } from "../protected-file-patterns"
import { getLastUserMessage } from "../shared-utils"
import { exitManagementPhase } from "../state/phase-lifecycle"
import { markPersistPending } from "../state/persistence"

// Utility: format raw token counts for display (e.g., 168432 → "168K")
export const formatTokenCount = (tokens: number): string => {
    if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`
    return `${tokens}`
}

// Compute thresholdPct (against usableCapacity) for internal gating decisions.
// This is separate from displayPct (against contextLimit) which is what the model sees.
const getThresholdPct = (state: SessionState): number => {
    if (state.contextAwareness.lastTokenCount === null) return 0
    if (state.modelContextLimit === undefined || state.modelContextLimit === 0) return 0
    const usable = state.contextAwareness.usableCapacity ?? state.modelContextLimit
    return Math.round((state.contextAwareness.lastTokenCount / usable) * 100)
}

// Compute remaining usable tokens before auto-compaction may trigger.
// Uses usableCapacity (contextLimit - output budget) as the ceiling.
export const getRemainingBeforeCompaction = (state: SessionState): number | null => {
    if (state.contextAwareness.lastTokenCount === null) return null
    const usable = state.contextAwareness.usableCapacity ?? state.modelContextLimit
    if (!usable || usable === 0) return null
    return Math.max(0, usable - state.contextAwareness.lastTokenCount)
}

// Format the "before compaction" suffix for context status strings.
const formatCompactionSuffix = (state: SessionState): string => {
    const remaining = getRemainingBeforeCompaction(state)
    if (remaining === null) return ""
    const estimateNote = state.lastStepHadManagementTool ? ", post-management estimate" : ""
    return ` | ~${formatTokenCount(remaining)} before compaction${estimateNote}`
}

// Build context status string. Uses displayPct (contextLimit) for model-facing text,
// but thresholdPct (usableCapacity) for threshold comparisons.
const buildContextStatus = (
    state: SessionState,
    config: PluginConfig,
    thresholdPct: number,
): string => {
    if (!config.contextAwareness.enabled) return ""
    if (
        state.contextAwareness.lastTokenCount === null ||
        state.contextAwareness.lastUsagePct === null
    )
        return ""
    if (state.modelContextLimit === undefined || state.modelContextLimit === 0) return ""

    const isPostManagement = state.lastStepHadManagementTool
    const approx = isPostManagement ? "~" : ""
    const displayPct = state.contextAwareness.lastUsagePct
    const used = `${approx}${formatTokenCount(state.contextAwareness.lastTokenCount)}`
    const limit = formatTokenCount(state.modelContextLimit)
    const compactionSuffix = formatCompactionSuffix(state)
    const advisoryThreshold = config.contextAwareness.thresholds.advisory

    // Phase suffix for context status line (§3.7)
    let phaseSuffix = ""
    if (state.assessmentCheckpointActive) {
        phaseSuffix = " — ASSESSMENT CHECKPOINT"
    } else if (state.contextAwareness.managementPhaseActive) {
        // H6: count increments at exit; during phase, +1 gives current cycle (§3.7)
        const cycleN = state.contextAwareness.managementCycleCount + 1
        phaseSuffix = ` — MANAGEMENT PHASE (cycle ${cycleN})`
    }
    const managementPhaseThreshold = config.contextAwareness.thresholds.managementPhase
    const criticalThreshold = config.contextAwareness.thresholds.critical

    // Near-limit notice (uses thresholdPct for threshold check, displayPct for model-facing text)
    // Highest priority — fires first, subsumes lower tiers
    if (criticalThreshold > 0 && thresholdPct >= criticalThreshold) {
        state.contextAwareness.advisoryShown = true
        // Only suppress managementPhaseShown if NOT in active management cycle
        if (!state.contextAwareness.managementPhaseActive) {
            state.contextAwareness.managementPhaseShown = true
        }
        if (!state.contextAwareness.criticalShown) {
            state.contextAwareness.criticalShown = true
            return `[context: ${used}/${limit} tokens (${approx}${displayPct}%)${compactionSuffix} — near usable context limit. If auto-compaction triggers, some earlier detail will be summarized by the system (some detail may be lost). If you want specific material preserved verbatim, consider whether any completed work can be distilled or compressed now. Otherwise, continue with your task.]`
        }
        // Near-limit already shown this crossing — just show status
        return `[context: ${used}/${limit} tokens (${approx}${displayPct}%)${compactionSuffix}${phaseSuffix}]`
    }

    // Management-phase notice (uses thresholdPct for threshold check)
    if (
        managementPhaseThreshold > 0 &&
        thresholdPct >= managementPhaseThreshold &&
        !state.contextAwareness.managementPhaseShown
    ) {
        state.contextAwareness.managementPhaseShown = true
        state.contextAwareness.advisoryShown = true // suppress advisory if management-phase fires

        return `[context: ${used}/${limit} tokens (${approx}${displayPct}%)${compactionSuffix} — MANAGEMENT PHASE. At a natural pause in your current work, review the manageable-items list and refine your context for the work ahead — immediate task, expected follow-on, session/project goals.\n\nIf you cannot state the work ahead, defer management. If you're mid-task, continue — management is most productive at breakpoints.\n\n- Prune what dilutes signal (build outputs, confirmations, file listings)\n- Distill what informs your decisions into coherent synthesis\n- Compress trajectory-complete ranges into forward-serving synthesis\n- Preserve what you will need\n\nIf everything already serves the work ahead, no management needed.]`
    }

    // Advisory notice (uses thresholdPct for threshold check)
    if (
        advisoryThreshold > 0 &&
        thresholdPct >= advisoryThreshold &&
        !state.contextAwareness.advisoryShown
    ) {
        state.contextAwareness.advisoryShown = true
        const remaining = getRemainingBeforeCompaction(state)
        const remainingStr =
            remaining !== null
                ? formatTokenCount(remaining)
                : formatTokenCount(state.modelContextLimit - state.contextAwareness.lastTokenCount)
        return `[context: ${used}/${limit} tokens (${approx}${displayPct}%)${compactionSuffix} — context approaching advisory threshold. Remaining usable capacity: ${remainingStr} tokens. Auto-compaction may occur when usable capacity is exhausted, replacing older content with a lossy representation. Consider whether context allocation serves your current goals.]`
    }

    return `[context: ${used}/${limit} tokens (${approx}${displayPct}%)${compactionSuffix}${phaseSuffix}]`
}

// XML wrappers
export const wrapManageableItems = (
    content: string,
    inManagementCycle: boolean,
    phaseReason?: PhaseReason,
    mode?: ManagementMode | string,
): string => {
    let header: string
    if (inManagementCycle) {
        if (phaseReason === "in-session-reset") {
            // E.12b: In-session reset management phase header
            header = `MANAGEMENT PHASE (in-session reset). All context eligible. Hard floor suspended.`
        } else if (phaseReason === "optimization-checkpoint") {
            // E.2: Optimization-checkpoint entry
            header = `MANAGEMENT PHASE. Orient to your trajectory — what you are working on, what follows, and what the session serves. With care and circumspection, *thoughtfully* plan your context refinement for the work ahead.`
        } else if (phaseReason === "capacity-threshold" && mode === "optimize") {
            // E.2: Capacity-threshold entry in mode-optimize
            header = `MANAGEMENT PHASE — capacity threshold reached. Orient to your trajectory — what you are working on, what follows, and what the session serves. With care and circumspection, *thoughtfully* plan your context refinement for the work ahead.`
        } else {
            // Existing mode-cyclic header (or null phaseReason for v1 compat)
            header = `MANAGEMENT PHASE. Review remaining items against the work ahead. Orient to purpose before managing.`
        }
    } else {
        header = `The following tool outputs are in your context. No action is needed unless context management would serve your current work. If you do manage, batch for efficiency.`
    }
    return `<manageable-items>\n${header}\n${content}\n</manageable-items>`
}

export const wrapCooldownMessage = (cycleCount: number): string => {
    return `<context-info>
Management cycle ${cycleCount} complete. Context refined for the work ahead.
WORK PHASE. Respect phase boundaries.
</context-info>`
}

// getCooldownMessage removed — wrapCooldownMessage now takes cycleCount directly

function getItemHint(tool: string, tokenCount?: number): string | null {
    if (tool === "bash" && (tokenCount ?? 0) < 200) return "build/command output"
    if (tool === "glob") return "file listing"
    if (tool === "grep" || tool === "mcp_grep") return "search results"
    if (tool === "read" || tool === "mcp_read") return "file content"
    if (tool === "mcp_session_read") return "session data"
    // Items created by ICM management tools:
    if (tool === "extract-distill") return "prior extract-distill"
    return null
}

/**
 * Find the message ref (msgNNNN) for a given callID by looking up the message
 * that contains the tool part with that callID.
 */
function findMessageRefForCallID(
    state: SessionState,
    callID: string,
    messages: WithParts[],
): string | null {
    for (const msg of messages) {
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        for (const part of parts) {
            if (part.type === "tool" && part.callID === callID) {
                const rawId = msg.info.id
                return state.messageRefs.byRawId.get(rawId) ?? null
            }
        }
    }
    return null
}

/**
 * Build the frozen manageable-items ID map (§13.4).
 * Called ONCE at the first injection after management phase entry.
 * The map provides stable compound-ref resolution for the full phase.
 * Only promotions (via `icm promote`) modify the map after initial build.
 */
function buildManageableIdMap(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
): void {
    const fragmentsByMessage = new Map<string, Map<string, string>>()

    state.toolParameters.forEach((entry, callID) => {
        // Skip pruned
        if (state.prune.toolIds.has(callID)) return

        // Skip protected tools — honor promotedCallIds and allPromoted (C1 fix)
        if (
            !state.allPromoted &&
            config.tools.settings.protectedTools.includes(entry.tool) &&
            !state.promotedCallIds.has(callID)
        )
            return

        // Skip protected file paths
        const filePaths = getFilePathsFromParameters(entry.tool, entry.parameters)
        if (isProtected(filePaths, config.protectedFilePatterns)) return

        // Skip if not in current toolIdList (step protection already applied)
        if (!state.toolIdList.includes(callID)) {
            logger.warn(`Tool in cache but not in toolIdList - possible stale entry`, {
                toolCallId: callID,
                tool: entry.tool,
            })
            return
        }

        // M5 fix: skip user-message tool outputs at list construction, not just execution
        if (config.protectedUserMessages) {
            const containingMessage = messages.find((msg) =>
                (Array.isArray(msg.parts) ? msg.parts : []).some(
                    (part: any) => part.type === "tool" && part.callID === callID,
                ),
            )
            if (containingMessage && containingMessage.info.role === "user") return
        }

        // Find which message this callID belongs to (for compound ref)
        const messageRef = findMessageRefForCallID(state, callID, messages)
        if (!messageRef) return

        // Build fragment from callID
        let fragment = extractFragment(callID)

        // Collision detection within same message — extend to 8 chars if needed
        if (!fragmentsByMessage.has(messageRef)) {
            fragmentsByMessage.set(messageRef, new Map())
        }
        const messageFragments = fragmentsByMessage.get(messageRef)!
        if (messageFragments.has(fragment)) {
            fragment = extractFragment(callID, 8)
        }
        messageFragments.set(fragment, callID)

        const compoundRef = `${messageRef}-${fragment}`
        state.manageableIdMap.set(compoundRef, callID)

        logger.debug(
            `Manageable item mapped — Ref: ${compoundRef}, Tool: ${entry.tool}, Call ID: ${callID}`,
        )
    })

    // C3: authoritative summary + membership snapshot for log-based verification.
    // Pairs with the per-item "Manageable item mapped" lines above so a verifier
    // can cross-check counts. Interpreting a mismatch: per-item lines < count ⇒ a
    // DROPPED log line (the S78 false-diagnosis failure mode); per-item lines >
    // count ⇒ a compound-ref COLLISION (a later set() overwrote an earlier entry —
    // one map slot, two log lines), NOT a drop.
    // `count` uses the data object → renders as "| count=N". The refs list is built
    // INTO the message string (R3): formatData slices arrays to 3 elements, which
    // would silently truncate a refs data-array.
    logger.debug("Manageable map built", { count: state.manageableIdMap.size })
    logger.debug(`Manageable map refs | [${[...state.manageableIdMap.keys()].join(", ")}]`)
}

const buildManageableItemsList = (
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
): string => {
    // §13.4: Freeze map at management phase entry. Build once per phase;
    // only promotions (icm promote) modify the map afterward.
    // Uses explicit flag to distinguish "not yet built" from "built and legitimately empty."
    if (!state.manageableIdMapFrozen) {
        buildManageableIdMap(state, config, logger, messages)
        state.manageableIdMapFrozen = true
    }

    // Generate display list from frozen map (§13.4 display list filtering)
    // Filter out items managed during this phase (added to prune.toolIds)
    const lines: string[] = []
    for (const [compoundRef, callID] of state.manageableIdMap) {
        // Skip items managed during this phase
        if (state.prune.toolIds.has(callID)) continue

        // Skip items no longer in toolIdList (safety — unlikely but defensive)
        if (!state.toolIdList.includes(callID)) continue

        const entry = state.toolParameters.get(callID)
        if (!entry) continue

        const paramKey = extractParameterKey(entry.tool, entry.parameters)
        const description = paramKey ? `${entry.tool}, ${paramKey}` : entry.tool
        const tokenSuffix = entry.tokenCount !== undefined ? ` (~${entry.tokenCount} tokens)` : ""
        const hint = getItemHint(entry.tool, entry.tokenCount)
        const hintSuffix = hint ? ` [${hint}]` : ""
        // F3a (CP-ICM-cache-aware-operations): continuous context-depth cost signal, appended.
        const posSuffix = formatPositionHint(compoundRef, state, messages, config)
        lines.push(`${compoundRef}: ${description}${tokenSuffix}${hintSuffix}${posSuffix}`)
    }

    if (lines.length === 0) {
        // H1/E.5: Starvation guard — feedback when list is empty during management
        if (state.contextAwareness.managementPhaseActive) {
            const promotionHint = config.contextAwareness.promotion.enabled
                ? " Use the `icm promote <ref>` CLI command to make protected items eligible, or use compress for message-range management."
                : " Use compress for message-range management."
            return `<manageable-items>\nNo unprotected items currently eligible for extract-distill or prune.${promotionHint}\n</manageable-items>`
        }
        return ""
    }

    return wrapManageableItems(
        lines.join("\n"),
        state.contextAwareness.managementPhaseActive,
        state.phaseReason,
        state.resolvedMode ?? config.contextAwareness.mode,
    )
}

/**
 * E.12 reset-availability firing condition (§13.5.2), side-effect-free. Extracted
 * (CP-ICM-cache-injection-gating) so the status-injection event predicate and the E.12
 * injection block share ONE definition — the predicate must keep the status line on the step
 * E.12 fires, and duplicating this multi-branch condition would risk drift. Mirrors the prior
 * inline logic exactly: reset.enabled/!resetNoticeShown/!resetActive gate, "auto" resolution,
 * optimize vs cyclic branch.
 */
function isResetNoticeDue(state: SessionState, config: PluginConfig): boolean {
    if (!config.contextAwareness.reset.enabled || state.resetNoticeShown || state.resetActive) {
        return false
    }
    // Defense-in-depth: resolve "auto" inline (same pattern as updateContextUsage). If
    // state.resolvedMode is unresolved, "auto" → optimize/cyclic by model context limit.
    let effectiveMode = state.resolvedMode ?? config.contextAwareness.mode
    if (effectiveMode === "auto") {
        effectiveMode =
            (state.modelContextLimit ?? 0) >= config.contextAwareness.modeAutoThreshold
                ? "optimize"
                : "cyclic"
    }
    if (effectiveMode === "optimize") {
        // mode-optimize: after first capacity-triggered cycle, at next management-triggering
        // event (capacity or assessment-checkpoint fire).
        return (
            state.capacityManagementOccurred &&
            (state.contextAwareness.managementPhaseActive ||
                (state.assessmentCheckpointActive && state.assessmentStepCounter === 1))
        )
    }
    // mode-cyclic: when cycle count reaches threshold, at management phase.
    return (
        state.contextAwareness.managementCycleCount >=
            config.contextAwareness.reset.cyclicTriggerCount &&
        state.contextAwareness.managementPhaseActive
    )
}

export const insertPruneToolContext = (
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
): void => {
    // === ACTIVATION GATE ===
    // If ICM has not activated, no operational injection of any kind
    if (!state.contextAwareness.activated) {
        return
    }

    // Host permissions: respect per-agent tool deny from opencode.json
    // ("most restrictive wins" — if host denies a tool for this agent, ICM respects that)
    const agentPerms = state.agentName
        ? config.hostPermissions.agentToolPermissions.get(state.agentName)
        : undefined
    const hostDenies = (toolName: string) => agentPerms?.deny?.includes(toolName) ?? false
    const pruneEnabled = config.tools.prune.permission !== "deny" && !hostDenies("prune")
    const distillEnabled =
        config.tools.distill.permission !== "deny" && !hostDenies("extract-distill")
    const compressEnabled = config.tools.compress.permission !== "deny" && !hostDenies("compress")
    const anyToolEnabled = pruneEnabled || distillEnabled || compressEnabled

    if (!anyToolEnabled && !config.contextAwareness.enabled) {
        return
    }

    // === THRESHOLD-AWARE GATING ===
    // Modes set default thresholds; user overrides always respected.
    // Injection occurs when ANY user-configured threshold is met.
    // "Dormant" behavior emerges from thresholds being unmet, not hard gates.
    const thresholdPct = getThresholdPct(state)
    const thresholds = config.contextAwareness.thresholds

    const shouldInjectCritical = thresholds.critical > 0 && state.contextAwareness.criticalActive
    const shouldInjectManagementPhase =
        thresholds.managementPhase > 0 && state.contextAwareness.managementPhaseActive
    const shouldInjectAdvisory = thresholds.advisory > 0 && thresholdPct >= thresholds.advisory

    // If no configured thresholds are met, check for management phase or pending cooldown.
    // H5 fix: work phase still injects context status (§3.7) — no early return.
    // Management-related injection gates handle their own state checks below.
    if (!shouldInjectCritical && !shouldInjectManagementPhase && !shouldInjectAdvisory) {
        // managementPhaseActive = true → continue injection below normal thresholds
        // cooldownPending = true → allow cooldown message to fire (one-shot)
        // assessmentCheckpointActive = true → inject assessment checkpoint notice
        // assessmentCompletePending = true → inject assessment complete notice
        // None of above = work phase — context status only (fall through)
    }

    // === CP-ICM-cache-injection-gating: event-gated status injection ===
    // The bare ambient [context: N%] status line is the only per-step injection surface; on
    // ordinary in-loop steps it poisons OpenCode's tail cache-breakpoints (no durable boundary
    // forms → zero-read regime → full-context rewrites; S85). Gate it to meaningful events so
    // silent steps inject NOTHING (cache-clean), while every notice is preserved.
    //
    // CRITICAL (must-have #1, audit H1): the advisory/management-phase/critical notices are
    // emitted BY buildContextStatus, which is BRANCH-PRIORITIZED (first matching tier returns)
    // and sets the *Shown latches as a side-effect. `thresholdStatusDue` mirrors that first-match
    // branch order — NOT a flat disjunction. A flat OR mis-fires on a direct-to-critical jump
    // while managementPhaseActive=true: the critical branch never sets managementPhaseShown (it
    // only does so when !managementPhaseActive, ~inject.ts:90), so a `!managementPhaseShown`
    // disjunct would stay true every step at >=critical and reintroduce per-step injection (the
    // exact regression H1). Branch-priority yields `!criticalShown` at >=critical → silent once
    // the critical notice has fired; the management-phase notice still fires later when
    // utilization settles into [managementPhase, critical) (managementPhaseShown never consumed).
    // (Below critical this is equivalent to the prior disjunction in all reachable states, since
    // buildContextStatus sets advisoryShown whenever the mgmt/critical notice fires, so
    // managementPhaseShown=true ⟹ advisoryShown=true — the only divergent case is unreachable.)
    // buildContextStatus is called ONLY when injecting — never call-and-discard (which would
    // consume a one-shot latch without emitting its notice).
    const ca = state.contextAwareness
    const thresholdStatusDue =
        thresholds.critical > 0 && thresholdPct >= thresholds.critical
            ? !ca.criticalShown
            : thresholds.managementPhase > 0 && thresholdPct >= thresholds.managementPhase
              ? !ca.managementPhaseShown
              : thresholds.advisory > 0 && thresholdPct >= thresholds.advisory
                ? !ca.advisoryShown
                : false

    const statusInjectThisStep =
        config.contextAwareness.statusInjection === "every-step" ||
        state.isNewTurnThisStep || // turn start (cache-free position)
        state.managementPhaseEntryThisStep || // management phase entry (list + nudge accompany)
        state.cooldownPending || // phase exit / cooldown (E.4 / E.4b / E.7)
        (state.assessmentCheckpointActive && state.assessmentStepCounter === 1) || // E.1
        state.assessmentCompletePending || // E.3
        state.lastStepHadManagementTool || // post-management-op (writeback estimate)
        state.managementStatusDueThisStep || // CLI management event: promote / reset (audit M1/M2)
        thresholdStatusDue || // threshold notices (branch-prioritized; mirrors buildContextStatus first-match)
        isResetNoticeDue(state, config) // E.12 reset-availability notice

    const contentParts: string[] = []

    // Context status leads (when this step qualifies). Build it ONLY inside the gate so the
    // *Shown latch side-effects never fire on a suppressed step.
    if (statusInjectThisStep) {
        const contextStatus = buildContextStatus(state, config, thresholdPct)
        if (contextStatus) {
            contentParts.push(contextStatus)
            logger.debug("Context status injected", {
                status: contextStatus,
                statusInjection: config.contextAwareness.statusInjection,
            })
        }
    }

    // === ASSESSMENT CHECKPOINT NOTICE (E.1) ===
    // Injected once when checkpoint fires (assessmentStepCounter === 1 = first step)
    if (state.assessmentCheckpointActive && state.assessmentStepCounter === 1) {
        contentParts.push(
            `<context-info>\nASSESSMENT CHECKPOINT.\n\nMetacognitive check-in. You have been and are mapping this problem space — transforming information into understanding. Reflect on your cognitive arc: from where you started, through your current orientation, to where you project you are heading. Assess your context against that trajectory and the project's evolution — would constructive refinement strengthen your capacity for the work ahead? Initiate management with the \`icm init-management\` CLI command, continue working, or plan to manage at a later stage.\n</context-info>`,
        )
        logger.info("Assessment checkpoint notice injected", {
            epoch: state.checkpointEpoch,
            stepCounter: state.assessmentStepCounter,
        })
    }

    // === ASSESSMENT COMPLETE NOTICE (E.3) ===
    if (state.assessmentCompletePending) {
        contentParts.push(
            `<context-info>\nAssessment complete. If you identified optimization opportunities for a later stage, the \`icm init-management\` CLI command is available until the next checkpoint. WORK PHASE.\n</context-info>`,
        )
        state.assessmentCompletePending = false
        logger.info("Assessment complete notice injected")
    }

    // === RESET AVAILABILITY NOTICE (E.12) — ONE-SHOT (§13.5.2) ===
    // Injected once when trigger criteria are met at a management-triggering event.
    // mode-optimize: after capacity-triggered management, at next capacity or assessment trigger.
    // mode-cyclic: when managementCycleCount >= cyclicTriggerCount, at management entry.
    // Firing condition is isResetNoticeDue (shared with the status-injection event predicate
    // above, so the status line always accompanies this notice).
    if (isResetNoticeDue(state, config)) {
        contentParts.push(
            `<context-info>\nIN-SESSION RESET AVAILABLE. Your context has undergone multiple optimization cycles and\nmay have reached the optimization-plateau — further management within normal parameters\nmay not reduce context sufficiently.\n\nYou may perform a full in-session reset by running the \`icm reset\` CLI command via Bash. Before initiating:\n- You MUST persist state-worthy context (SAMS entries, state files) — reset manages away\n  content that may be needed for state persistence\n- Review your context and plan what to preserve, extract-distill, compress, and prune\n- Plan management in batches for cognitive organization, execute in close sequence\n\nThis is an option for your assessment, not a directive.\n</context-info>`,
        )
        state.resetNoticeShown = true
        // Own flag-set (CP A1): E.12 is OUTSIDE the cooldown block and reachable on a
        // non-flushing step (e.g. an assessment-checkpoint step), so the cooldown-block
        // flag would miss it — leaving DD-3's anti-re-injection guarantee a reachable hole.
        markPersistPending(state, "reset-notice-shown-e12")
        logger.info("Reset availability notice injected (E.12)", {
            mode: config.contextAwareness.mode,
            capacityManagementOccurred: state.capacityManagementOccurred,
            managementCycleCount: state.contextAwareness.managementCycleCount,
        })
    }

    if (anyToolEnabled) {
        if (state.cooldownPending) {
            if (state.resetActive) {
                // Full reset completion (§13.5.5)
                const cycleCount = state.contextAwareness.managementCycleCount
                const exitPct = getThresholdPct(state)

                // Reset-specific cleanup
                state.allPromoted = false
                state.resetActive = false
                state.resetCount++
                state.accumulationCounter = 0
                // DD-1/B5: re-anchor on the next non-writeback step (kept uniform with the
                // compaction path). Accepted narrow edge (audit F7): a restart in the one-step
                // window after this reset but before the next-step capture restores the OLD
                // (pre-reset) anchor with needsDerive=true. The max(0, count - anchor) clamp covers
                // the common case (post-reset count usually drops below the old anchor → 0); the
                // residual is a rare one-step overestimate → at most one premature checkpoint that
                // self-heals at the next zeroing — homologous to the management-path underestimate.
                // Not inlined here (would couple the reset anchor to lastTokenCount/writeback
                // semantics); documented-accept keeps reset and compaction on one mechanism.
                state.accumulationAnchorNeedsReset = true
                state.contextAwareness.managementCycleCount = 0
                state.capacityManagementOccurred = false
                state.initManagementUsedThisEpoch = false
                state.assessmentCheckpointActive = false // belt-and-suspenders
                state.resetNoticeShown = false // allow re-trigger after reset

                // Shared phase-exit cleanup (D2) — see exitManagementPhase
                exitManagementPhase(state)

                // E.4: Management complete notice (uses pre-reset cycle count)
                contentParts.push(wrapCooldownMessage(cycleCount))
                logger.info("Reset complete", {
                    resetCount: state.resetCount,
                    cycleCount,
                    exitPct,
                })
            } else {
                // Normal cooldown — one-shot mechanism. Fire cooldown + work phase transition.

                // Capture before any reset — drives both cycle accounting and the C2 notice.
                const hadManagementTool = state.phaseHadManagementTool

                // H6 fix: increment cycle count at exit, only if management tools were used (§3.6)
                if (hadManagementTool) {
                    state.contextAwareness.managementCycleCount++
                }
                const cycleCount = state.contextAwareness.managementCycleCount
                const exitPct = getThresholdPct(state)

                // Track capacity management for reset trigger (§13.5.2)
                if (state.phaseReason === "capacity-threshold") {
                    state.capacityManagementOccurred = true
                }

                // H2: Hard-floor exit notice (E.7) vs normal cooldown (E.4).
                // Capture exitTier BEFORE the shared cleanup nulls lastExitTier.
                const exitTier = state.lastExitTier

                // Shared phase-exit cleanup (D2) — see exitManagementPhase
                exitManagementPhase(state)

                if (exitTier === 1) {
                    // E.7: Hard-floor exit — distinct notice per SPEC E.7
                    // No cycle count (implies agent chose to finish — inaccurate for forced exit)
                    // No "Respect phase boundaries" (system terminated, not agent — reads as rebuke)
                    contentParts.push(
                        `<context-info>\nManagement phase has reached the per-cycle retention floor. Context refined for the work ahead. WORK PHASE.\n</context-info>`,
                    )
                } else if (!hadManagementTool) {
                    // C2 / E.4b: No-tool exit — agent entered management (init-management or
                    // capacity) but no management tool succeeded. Neutral close; no cycle count
                    // (managementCycleCount did not increment, §3.6) — "cycle 0 complete" is invalid.
                    contentParts.push(
                        `<context-info>\nManagement phase closed. WORK PHASE.\n</context-info>`,
                    )
                } else {
                    // E.4: Normal management complete notice
                    contentParts.push(wrapCooldownMessage(cycleCount))
                }
                logger.info("Management cycle complete", {
                    cycleCount,
                    exitPct,
                    hadManagementTool,
                })
            }

            // Both cooldown sub-branches (reset-completion and normal) mutate persisted
            // fields (resetCount / managementCycleCount / capacityManagementOccurred / gates).
            // Flag once here — the final statement INSIDE the cooldownPending true-branch.
            // NEVER in the `else` below: it runs every management-phase step (per-step nudge /
            // manageable-list injection), so a flag-set there would fire a write every step,
            // violating §3.9.
            markPersistPending(state, "phase-exit-cooldown")
        } else {
            // §E.6 Nudge co-injection: when advisory = 0 and capacity threshold
            // triggered management, inject nudge as preliminary priming before
            // the manageable-items list.
            if (
                config.contextAwareness.thresholds.advisory === 0 &&
                state.contextAwareness.managementPhaseActive &&
                state.phaseReason === "capacity-threshold" &&
                !state.nudgePrimedThisPhase
            ) {
                const nudgeFlags = {
                    prune: pruneEnabled,
                    distill: distillEnabled,
                    compress: compressEnabled,
                }
                contentParts.push(renderNudge(nudgeFlags))
                state.nudgePrimedThisPhase = true
            }

            const pruneOrDistillEnabled = pruneEnabled || distillEnabled

            // §3.7/§13.4 (B4): Manageable-items list injected ONCE at management phase entry,
            // not re-injected each step. The frozen map supports compound-ref resolution for the
            // whole phase; `icm promote` confirmations supplement the list when items are added.
            // The starvation guard (E.5) likewise fires once at entry — it lives inside
            // buildManageableItemsList, so gating the whole call+push covers it.
            if (
                pruneOrDistillEnabled &&
                state.contextAwareness.managementPhaseActive &&
                !state.managementListInjected
            ) {
                const manageableItemsList = buildManageableItemsList(
                    state,
                    config,
                    logger,
                    messages,
                )
                if (manageableItemsList) {
                    contentParts.push(manageableItemsList)
                }
                state.managementListInjected = true
            }
        }
    }

    // CP-ICM-cache-injection-gating invariant (debug): in event-gated mode, every separate
    // notice should ride a step where the predicate already injected the status line — each
    // notice condition is a predicate disjunct, so this holds by construction. A notice present
    // without the status line signals predicate undercoverage; surface it for diagnosis.
    // (Direct-call unit tests that bypass the hooks.ts flag plumbing can trip this benignly.)
    if (
        config.contextAwareness.statusInjection !== "every-step" &&
        !statusInjectThisStep &&
        contentParts.length > 0
    ) {
        logger.debug(
            "INVARIANT: notice injected without accompanying status line (event predicate undercoverage)",
            {
                cooldownPending: state.cooldownPending,
                managementPhaseEntryThisStep: state.managementPhaseEntryThisStep,
                assessmentCheckpointActive: state.assessmentCheckpointActive,
            },
        )
    }

    if (contentParts.length === 0) {
        return
    }

    // === DEBUG INVARIANT CHECKS ===
    // cooldownPending should always be consumed by the cooldown block above.
    // If it survives, something prevented the cooldown path from executing.
    if (state.cooldownPending) {
        logger.warn("INVARIANT: cooldownPending not consumed by inject pipeline", {
            anyToolEnabled,
            cooldownPending: state.cooldownPending,
        })
    }

    const combinedContent = "\n" + contentParts.join("\n")

    const lastUserMessage = getLastUserMessage(messages)
    if (!lastUserMessage) {
        return
    }

    const userInfo = lastUserMessage.info as UserMessage

    const lastNonIgnoredMessage = messages.findLast(
        (msg) => !(msg.info.role === "user" && isIgnoredUserMessage(msg)),
    )

    if (!lastNonIgnoredMessage) {
        return
    }

    // User messages get text parts. For all other messages (assistant), always use
    // synthetic tool parts — they work across all models without disrupting behavior.
    // DCP's proven pattern: no model-specific text/tool gating for assistant messages.
    // (Session 30's rejectsTextParts gate caused Anthropic API "tool_use without tool_result"
    // errors because empty modelID fell through to text parts for Claude sessions.)
    if (lastNonIgnoredMessage.info.role === "user") {
        const textPart = createSyntheticTextPart(
            lastNonIgnoredMessage,
            combinedContent,
            `${lastNonIgnoredMessage.info.id}:context`,
        )
        lastNonIgnoredMessage.parts.push(textPart)
    } else {
        const modelID = userInfo.model?.modelID || ""
        const toolPart = createSyntheticToolPart(
            lastNonIgnoredMessage,
            combinedContent,
            modelID,
            `${lastNonIgnoredMessage.info.id}:context`,
        )
        lastNonIgnoredMessage.parts.push(toolPart)
    }
}
