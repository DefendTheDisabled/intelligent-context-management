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
import { activeOutputFor, buildManagementActiveView } from "../messages/target-classification"
import { getFilePathsFromParameters, isProtected } from "../protected-file-patterns"
import type { ActiveOutput } from "../state/types"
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

const ABSENT_REJECT = (ref: string): string =>
    `${ref}: no matching tool part in the conversation — check the <icm-id> tag and compound ref (protected targets are not listed in <manageable-outputs>).`

/**
 * §4.15.5 — the promote result branch for a resolved occurrence.
 *
 * Promotion changes ONE BINARY AUTHORITY; it never restores hidden raw or promises a body
 * operation the active form cannot support. So the branch is chosen by the §2.13 variant, and
 * a form-qualifier clause is added only where the form limits what promotion opens — or where
 * the grant's value would otherwise be invisible, which is the whole point of the bodyless
 * forms: without the clause, "promoted" on a stub reads as an empty grant when compress can in
 * fact still fold the message it sits in.
 *
 * **"Is the containing message still active?" is derivable from the variant alone**, which is
 * why no second lookup is needed. AM-5 resolves compression visibility BEFORE every body
 * concern, so an occurrence whose parent was folded into a block can only ever surface as
 * `external-bodyless{compressed-parent}`. Every other variant reached this far therefore has a
 * live containing message by construction.
 */
type PromoteBranch =
    | { kind: "ordinary" }
    | { kind: "clause"; clause: string }
    | { kind: "reject"; message: string }

function promoteBranch(
    ref: string,
    active: ActiveOutput,
    flat: { distilled: boolean; pruned: boolean },
): PromoteBranch {
    const compressOnly = (form: string): PromoteBranch => ({
        kind: "clause",
        clause: ` (${form}) — compress can fold its containing message`,
    })

    switch (active.kind) {
        case "absent":
            return { kind: "reject", message: ABSENT_REJECT(ref) }
        case "nonterminal":
            return {
                kind: "reject",
                message: `${ref}: still ${active.status} — promote it once it has completed.`,
            }
        case "external-bodyless":
            return active.reason === "compressed-parent"
                ? {
                      kind: "reject",
                      message: `${ref}: nothing to promote — no live body, and its containing message is no longer active.`,
                  }
                : compressOnly("no live body")
        case "legacy-opaque-question":
        case "legacy-opaque-edit-write":
            return compressOnly("migrated form, not further refinable")
        case "journal-prune":
            switch (active.representation.kind) {
                case "ordinary-stub":
                    // Defect-2 fix: was a reject ("content was already removed — nothing to
                    // re-manage"). A pruned stub sits in a message compress can still fold, so
                    // refusing the grant withheld the one operation that remained.
                    return compressOnly("pruned stub")
                case "question-input-scrub":
                    return compressOnly("question, already reduced")
                case "question-error-input-scrub":
                case "error-input-scrub":
                    return compressOnly("error, already reduced")
            }
        // eslint-disable-next-line no-fallthrough -- every representation above returns
        case "journal-part-removed":
            return compressOnly(
                active.form.startsWith("edit") ? "edit part removed" : "write part removed",
            )
        case "journal-body":
            return { kind: "clause", clause: " — managed content re-eligible" }
        case "raw-terminal":
            switch (active.form) {
                case "ordinary-completed":
                    // The v3 flat store (`manage.toolIds` + `extractDistillReplacements`) still
                    // records managed outputs alongside the v4 journal, so a legacy-state
                    // occurrence can be genuinely distilled or pruned while its journal is
                    // empty and the matrix therefore reads it as raw. Bridging both keeps the
                    // line truthful across the migration boundary: without this, promoting a
                    // legacy stub would emit the plain ordinary line and imply a body that is
                    // not there. Scoped to the ordinary form, which is the only one the flat
                    // store's defect-2 language names.
                    if (flat.distilled) {
                        return { kind: "clause", clause: " — managed content re-eligible" }
                    }
                    if (flat.pruned) return compressOnly("pruned stub")
                    // The one branch kept verbatim: existing craft, not a defect.
                    return { kind: "ordinary" }
                case "question-completed":
                case "ordinary-error":
                case "question-error":
                    return {
                        kind: "clause",
                        clause: ` (${rawSpecialForm(active.form)}) — prune scrubs its inputs; extract-distill is unavailable for this form`,
                    }
                case "edit-completed":
                case "edit-error":
                case "write-completed":
                case "write-error":
                    return {
                        kind: "clause",
                        clause: ` (${active.form.startsWith("edit") ? "edit" : "write"}) — prune removes the whole part; extract-distill is unavailable for this form`,
                    }
            }
    }
}

function rawSpecialForm(form: "question-completed" | "ordinary-error" | "question-error"): string {
    if (form === "question-completed") return "question"
    return form === "question-error" ? "question error" : "error"
}

/**
 * Promote a single compound ref toward the full promoted state (§6.3): present in
 * manageableIdMap and registered in promotedCallIds (the compress-protection override, §5.5).
 * "Already eligible" fires only when the item is already in that complete state — not merely
 * from map membership.
 *
 * Resolves the callID via the frozen map first, then by scanning messages — so a managed
 * (extract-distilled / pruned) item is detected for re-eligibility (§10.4) even when a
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
        // Defect-1 fix: bare `ref not found` asserted a false identity — the ref may be
        // perfectly well-formed and name a real part that simply is not listed, which is the
        // ordinary case for a protected target.
        return { success: false, error: ABSENT_REJECT(ref) }
    }

    const entry = state.toolParameters.get(callID)
    if (!entry) {
        return { success: false, error: ABSENT_REJECT(ref) }
    }

    // Hard guards, which promote did not have at all. Promoting a protected file path or a
    // user message would grant management authority over content two other guards refuse; the
    // verb differs from §4.15.6's only because the failed action does.
    if (isProtected(getFilePathsFromParameters(entry.tool, entry.parameters), config.protectedFilePatterns)) {
        return { success: false, error: `${ref}: protected file path — not promotable.` }
    }
    if (config.protectedUserMessages) {
        const parsed = parseCompoundRef(ref)
        const rawId = parsed ? state.messageRefs.byRef.get(parsed.messageRef) : undefined
        const containing = rawId ? messages.find((m) => m.info.id === rawId) : undefined
        if (containing && containing.info.role === "user") {
            return { success: false, error: `${ref}: user message — not promotable.` }
        }
    }

    const active = activeOutputFor(buildManagementActiveView(state, messages, [callID]), callID)
    const distilledFlat = state.extractDistillReplacements.has(callID)
    const branch = promoteBranch(ref, active, {
        distilled: distilledFlat,
        // Managed in the flat store with no retained replacement IS the v3 shape of a pure
        // prune — the same condition the superseded reject keyed on.
        pruned: state.manage.toolIds.has(callID) && !distilledFlat,
    })
    if (branch.kind === "reject") {
        return { success: false, error: branch.message }
    }

    const fullyPromoted =
        state.manageableIdMap.has(ref) &&
        state.promotedCallIds.has(callID) &&
        !state.manage.toolIds.has(callID)
    if (fullyPromoted) {
        return { success: false, error: `${ref}: already eligible` }
    }

    // Grant the one binary authority. An extract-distilled item leaves the managed set so it
    // reappears in the display list — its distillation stays visible because rendering is keyed
    // on extractDistillReplacements, which is RETAINED. A pruned occurrence deliberately does
    // NOT: dropping it from manage.toolIds would re-inflate the original body, undoing the
    // prune as a side effect of granting authority. The matrix already governs what may then
    // act on it, so authority and representation stay separate concerns.
    if (state.manage.toolIds.has(callID) && state.extractDistillReplacements.has(callID)) {
        state.manage.toolIds.delete(callID)
    }
    state.manageableIdMap.set(ref, callID)
    state.promotedCallIds.add(callID)

    const description = formatToolDescription(entry)
    const hint = formatPositionHint(ref, state, messages, config)
    if (branch.kind === "ordinary") {
        const tokenStr = entry.tokenCount ? ` (~${entry.tokenCount} tokens)` : ""
        return { success: true, line: `${ref}: ${description}${tokenStr}${hint}` }
    }
    return { success: true, line: `${ref}: ${description}${branch.clause}${hint}` }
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
    // Both misses are one fact to the agent — no message carries that <icm-id> — so they
    // report as one truth rather than leaking which internal lookup failed.
    const rawId = state.messageRefs.byRef.get(msgRef)
    if (!rawId) {
        failures.push(`${msgRef}: no message with that <icm-id> — check the tag.`)
        return { successes, failures }
    }

    // Find the message in the array
    const msg = messages.find((m) => m.info.id === rawId)
    if (!msg) {
        failures.push(`${msgRef}: no message with that <icm-id> — check the tag.`)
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
        failures.push(`${msgRef}: no promotable tool parts in this message.`)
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
