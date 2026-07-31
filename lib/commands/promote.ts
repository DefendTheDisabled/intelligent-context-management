/**
 * ICM promote CLI command handler.
 * Promotes protected items to eligible for management during the current phase.
 *
 * CLI command (NOT a registered tool) — requires deliberate, prompt-informed
 * invocation. Anti-eagerness by design (§8.1).
 *
 * Usage: icm-cmd promote <ref> [<ref> ...]
 *   - Compound ref (msgNNNN-NNNNNN): promote specific tool output
 *   - Message ref (msgNNNN): promote all protected tool parts in that message
 *
 * Phase-scoped: promoted items return to protected on phase exit (§6.3).
 * Bridges both protection systems:
 *   - Extract-distill/prune: promoted callIDs added to manageableIdMap
 *   - Compress: promoted callIDs in promotedCallIds → treated as non-protected (§5.5)
 */

import type { SessionState, WithParts, ToolParameterEntry } from "../state"
import type { PluginConfig } from "../config"
import type { Logger } from "../logger"
// sendIgnoredMessage removed — handlers called from IPC server (F46).
// Feedback via IPC JSON response + hook injection on next step.
import {
    isCompoundRef,
    isMessageRef,
    parseCompoundRef,
    extractFragment,
    extractParameterKey,
    formatPositionHint,
} from "../messages/utils"
import type { CommandResult } from "./types"

export interface PromoteContext {
    client: any
    state: SessionState
    config: PluginConfig
    logger: Logger
    sessionId: string
    messages: WithParts[]
    args: string[]
}

export async function handlePromote(ctx: PromoteContext): Promise<CommandResult> {
    const { state, config, logger, messages, args } = ctx

    // === Whole-command validation (§E.9) ===
    if (!state.contextAwareness.managementPhaseActive) {
        const message = "Promotion requires active management phase."
        logger.info("promote rejected — not in management phase")
        return { success: false, message }
    }

    if (!config.contextAwareness.promotion.enabled) {
        state.turnHasUnresolvedManagementRetry = true
        const message = "Promotion is disabled in the current configuration."
        logger.info("promote rejected — promotion disabled")
        return { success: false, message }
    }

    if (args.length === 0) {
        state.turnHasUnresolvedManagementRetry = true
        const message = "No refs provided. Usage: icm-cmd promote <ref> [<ref> ...]"
        logger.info("promote rejected — no refs provided")
        return { success: false, message }
    }

    // === Process each ref ===
    const successes: string[] = []
    const failures: string[] = []

    for (const ref of args) {
        if (isMessageRef(ref)) {
            const result = promoteMessageRef(ref, state, messages, config)
            successes.push(...result.successes)
            failures.push(...result.failures)
        } else if (isCompoundRef(ref)) {
            const result = promoteCompoundRef(ref, state, messages, config)
            if (result.success) {
                successes.push(result.line!)
            } else {
                failures.push(result.error!)
            }
        } else {
            failures.push(`${ref}: invalid ref format`)
        }
    }

    // === Format batched result (§E.9) ===
    const output = formatBatchedResult(successes, failures)

    // C1 (§3.5): a successful promote (≥1 item) is active management work. Signal the
    // exit evaluation (consumed next step) to reset the within-turn sunset counter so the
    // agent is not forced to exit before reaching extract-distill/prune/compress. This does
    // NOT set lastStepHadManagementTool/phaseHadManagementTool — promote changes eligibility,
    // not token count, and does not count as a completed management cycle.
    if (successes.length >= 1) {
        state.managementActivityGeneration++
        state.cliManagementOccurredLastStep = true
        // CP-ICM-cache-injection-gating (audit M1): make the status line accompany this CLI
        // management event on the next transform. cliManagementOccurredLastStep cannot do this —
        // updateContextUsage consumes/clears it before inject runs. Separate flag keeps the
        // sunset-reset accounting (cliManagementOccurredLastStep) untouched.
        state.managementStatusDueThisStep = true
    }
    if (failures.length > 0) {
        state.turnHasUnresolvedManagementRetry = true
    }

    logger.info("promote command completed", {
        successes: successes.length,
        failures: failures.length,
    })
    return { success: failures.length === 0, message: output }
}

// === Internal helpers ===

/**
 * Resolve a compound ref to its underlying callID by matching the
 * fragment portion against tool parts in the referenced message.
 */
function resolveRefToCallID(
    ref: string,
    state: SessionState,
    messages: WithParts[],
): string | null {
    const parsed = parseCompoundRef(ref)
    if (!parsed) return null

    const rawId = state.messageRefs.byRef.get(parsed.messageRef)
    if (!rawId) return null

    const msg = messages.find((m) => m.info.id === rawId)
    if (!msg) return null

    const parts = Array.isArray(msg.parts) ? msg.parts : []
    for (const part of parts) {
        if (part.type === "tool" && part.callID) {
            // Match at the fragment's actual length (6 default, 8 for collision extension)
            const fragment = extractFragment(part.callID, parsed.fragment.length)
            if (fragment === parsed.fragment) {
                return part.callID
            }
        }
    }
    return null
}

/**
 * Format a tool description for the success message.
 * task → "task return"; others → "<tool>, <key>" or just "<tool>".
 */
function formatToolDescription(entry: ToolParameterEntry): string {
    if (entry.tool === "task") return "task return"
    const key = extractParameterKey(entry.tool, entry.parameters)
    return key ? `${entry.tool}, ${key}` : entry.tool
}

/**
 * Promote a single compound ref toward the full promoted state (§6.3): present in
 * manageableIdMap, NOT in the managed set, and registered in promotedCallIds
 * (the compress-protection override, §5.5). "Already eligible" fires only when the item
 * is already in that complete state — not merely from map membership.
 *
 * Resolves the callID via the frozen map first, then by scanning messages — so a managed
 * (extract-distilled / removed) item is detected for re-eligibility (§10.4) even when a
 * rebuilt map in a later phase has filtered it out (it lives in manage.toolIds).
 */
function promoteCompoundRef(
    ref: string,
    state: SessionState,
    messages: WithParts[],
    config: PluginConfig,
): { success: boolean; line?: string; error?: string } {
    // Resolve to callID: frozen map (authoritative this phase) then message scan.
    const callID = state.manageableIdMap.get(ref) ?? resolveRefToCallID(ref, state, messages)
    if (!callID) {
        return { success: false, error: `${ref}: ref not found` }
    }

    const entry = state.toolParameters.get(callID)
    if (!entry) {
        return { success: false, error: `${ref}: ref not found` }
    }

    // CASE 1 — managed item (in manage.toolIds): re-eligibility per §10.4.
    if (state.manage.toolIds.has(callID)) {
        if (state.extractDistillReplacements.has(callID)) {
            // Extract-distilled: remove from the managed set so it reappears in the display
            // list; the distillation stays visible (applyExtractDistillReplacements is keyed
            // on extractDistillReplacements, which is RETAINED). Re-add to the map so the
            // tools can target it, and add the compress override.
            state.manage.toolIds.delete(callID)
            state.manageableIdMap.set(ref, callID)
            state.promotedCallIds.add(callID)
            return {
                success: true,
                line: `${ref}: re-eligible (managed content) — re-distill to concentrate further${formatPositionHint(ref, state, messages, config)}`,
            }
        }
        // Removed with no retained replacement: un-managing would re-inflate the original.
        return {
            success: false,
            error: `${ref}: content was already removed — nothing to re-manage`,
        }
    }

    // CASE 2 — already in the map (unmanaged): compress override or already in full state.
    if (state.manageableIdMap.has(ref)) {
        if (!state.promotedCallIds.has(callID)) {
            // In the map but no compress override yet (e.g. a compress-only-protected tool:
            // present in the map because the map's protected check uses settings.protectedTools).
            // Adding it to promotedCallIds lets compress consume it; extract-distill/prune already can.
            state.promotedCallIds.add(callID)
            return {
                success: true,
                line: `${ref}: promoted (compress eligibility)${formatPositionHint(ref, state, messages, config)}`,
            }
        }
        // Already in the full promoted state.
        return { success: false, error: `${ref}: already eligible` }
    }

    // CASE 3 — protected item not yet promoted: standard promote into map + compress override.
    state.manageableIdMap.set(ref, callID)
    state.promotedCallIds.add(callID)
    const description = formatToolDescription(entry)
    const tokenStr = entry.tokenCount ? ` (~${entry.tokenCount} tokens)` : ""
    return {
        success: true,
        line: `${ref}: ${description}${tokenStr}${formatPositionHint(ref, state, messages, config)}`,
    }
}

/**
 * Promote all promotable tool parts in a message (DD-3): protected outputs (UNION of
 * settings + compress protection lists, A2/§6.3) AND extract-distilled outputs eligible
 * for re-refinement (§10.4). Normal unprotected/unmanaged parts are already eligible and
 * need no promotion. Builds a compound ref for each and delegates to promoteCompoundRef.
 * Handles 6-char fragment collisions by extending to 8 chars.
 */
function promoteMessageRef(
    msgRef: string,
    state: SessionState,
    messages: WithParts[],
    config: PluginConfig,
): { successes: string[]; failures: string[] } {
    const successes: string[] = []
    const failures: string[] = []
    // A2 (§5.5/§6.3): union of both protection systems — a message ref bridges
    // settings-protected (extract-distill/prune) and compress-protected items.
    const protectedTools = new Set([
        ...config.tools.settings.protectedTools,
        ...config.tools.compress.protectedTools,
    ])

    // Resolve message ref to raw message ID
    const rawId = state.messageRefs.byRef.get(msgRef)
    if (!rawId) {
        failures.push(`${msgRef}: message ref not found`)
        return { successes, failures }
    }

    // Find the message in the array
    const msg = messages.find((m) => m.info.id === rawId)
    if (!msg) {
        failures.push(`${msgRef}: message not found`)
        return { successes, failures }
    }

    const parts = Array.isArray(msg.parts) ? msg.parts : []

    // Collect promotable tool parts: protected (union) OR extract-distilled (re-eligible).
    const promotableParts: Array<{ part: any; fragment6: string }> = []
    for (const part of parts) {
        if (part.type !== "tool" || !part.callID) continue
        const isProtectedPart = protectedTools.has(part.tool)
        const isExtractDistilled = state.extractDistillReplacements.has(part.callID)
        if (isProtectedPart || isExtractDistilled) {
            promotableParts.push({
                part,
                fragment6: extractFragment(part.callID, 6),
            })
        }
    }

    if (promotableParts.length === 0) {
        failures.push(`${msgRef}: no promotable tool parts found in message`)
        return { successes, failures }
    }

    // Detect 6-char fragment collisions — extend to 8 chars when needed
    const fragmentCounts = new Map<string, number>()
    for (const { fragment6 } of promotableParts) {
        fragmentCounts.set(fragment6, (fragmentCounts.get(fragment6) || 0) + 1)
    }

    // Build compound ref and promote each promotable tool part via the unified logic
    for (const { part, fragment6 } of promotableParts) {
        const hasCollision = (fragmentCounts.get(fragment6) || 0) > 1
        const fragment = hasCollision ? extractFragment(part.callID, 8) : fragment6
        const compoundRef = `${msgRef}-${fragment}`

        const result = promoteCompoundRef(compoundRef, state, messages, config)
        if (result.success) {
            successes.push(result.line!)
        } else {
            failures.push(result.error!)
        }
    }

    return { successes, failures }
}

/**
 * Format the batched result message per §E.9.
 * Groups successes and failures into visually separated sections.
 */
function formatBatchedResult(successes: string[], failures: string[]): string {
    const parts: string[] = []
    if (successes.length > 0) {
        parts.push(`Promoted for management:\n${successes.join("\n")}`)
    }
    if (failures.length > 0) {
        parts.push(`Not promoted:\n${failures.join("\n")}`)
    }
    return parts.join("\n\n")
}
