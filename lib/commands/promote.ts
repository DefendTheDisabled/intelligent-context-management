/**
 * ICM promote CLI command handler.
 * Promotes protected items to eligible for management during the current phase.
 *
 * CLI command (NOT a registered tool) — requires deliberate, prompt-informed
 * invocation. Anti-eagerness by design (§8.1).
 *
 * Usage: icm-cmd promote <ref> [<ref> ...]
 *   - Compound ref (msgNNNN-NNNNNN): promote specific tool output
 *   - Message ref (msgNNNN): promote all protected tool parts in that message, OR — when the
 *     message is user-authored (CP-037 §3.2) — the message itself. The two meanings cannot
 *     collide: under any normal producer a user message carries no tool parts.
 *   - Block ref (bN): promote an active compressed block (CP-033 §4.1).
 *
 * Phase-scoped: promoted items return to protected on phase exit (§6.3).
 * Bridges both protection systems:
 *   - Extract-distill/prune: promoted callIDs added to manageableIdMap
 *   - Compress: promoted callIDs in promotedCallIds → treated as non-protected (§5.5)
 *   - CP-037: a user-authored MESSAGE grant is a namespaced `msg:<rawId>` key in that same
 *     single grant, read only by compress's user-role veto. It is compress-only, so it never
 *     enters manageableIdMap.
 *   - CP-033: a compressed-BLOCK grant is a namespaced `block:<id>` key in that same single
 *     grant. Both namespaces are minted from one site beside each other in `messages/utils.ts`
 *     — see `blockGrantKey` for why that co-homing is load-bearing rather than tidy.
 *   - CP-040: a classified async-callback REGION grant is a namespaced
 *     `region:<msgId>:<partId>:<tag>` key in that same single grant, minted at the same site.
 *     Promotion stays message-scale — `promote msgNNNN` grants the one region the classified
 *     envelope exposes (§4.2) — while the ref the result names is the addressable COMPOUND
 *     form, because that is the form a body tool takes.
 */

import type { CompressSummary, SessionState, WithParts, ToolParameterEntry } from "../state"
import type { PluginConfig } from "../config"
import type { Logger } from "../logger"
// sendIgnoredMessage removed — handlers called from IPC server (F46).
// Feedback via IPC JSON response + hook injection on next step.
import {
    isCompoundRef,
    isMessageRef,
    parseCompoundRef,
    extractParameterKey,
    formatPositionHint,
    getInstructionBeingExecuted,
    isUserAuthoredMessage,
    messageGrantKey,
    isBlockRef,
    parseBlockRef,
    blockGrantKey,
    regionGrantKey,
} from "../messages/utils"
import { mintCallIdFragment, resolveCallIdFragment } from "../ref-grammar"
import {
    classifyAsyncCallbacks,
    isClassifiedAsyncCallback,
    DECLINED_PRIOR_OUTPUT,
    asyncRegionKey,
    asyncRegionTargetFor,
    type ActiveAsyncRegion,
    type AsyncCallbackClassificationMap,
    type AsyncRegionBodylessReason,
    type AsyncTaskReturnClassification,
    type CooperativePluginWitness,
} from "../messages/async-task-return"
import {
    countInformational,
    resolveInformationalBasis,
    type CounterDecision,
} from "../messages/informational-basis"
import { isStepProtected, stepChronology } from "../state/utils"
import { deriveCurrentCompressionSnapshot } from "../messages/apply-management"
import type { CurrentCompressionSnapshot } from "../state/current-compression"
import type { AsyncRegionContext } from "../messages/target-classification"
import { admitManageableCallID } from "../messages/inject"
import {
    activeOutputFor,
    buildAsyncRegionContext,
    buildManagementActiveView,
    materializeRegionAt,
} from "../messages/target-classification"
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
        const message = "Promotion is disabled in this configuration."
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
    // Grants never mutate representation. One lazy certified view serves this synchronous
    // batch, including its delivery chronology; the next invocation derives from fresh raw.
    let compression: ReturnType<typeof deriveCurrentCompressionSnapshot> | undefined
    const compressionFor = () => compression ??= deriveCurrentCompressionSnapshot(state, messages)

    // CP-040 §4.3 — classify ONCE per command, not once per ref. The classifier walks the whole
    // snapshot and derives episode pairings across it, so calling it inside the loop would be
    // quadratic in a batched promote. Lazy because a command naming only compound or block refs
    // must not pay for it at all.
    let asyncCache: AsyncCallbackClassificationMap | null = null
    const asyncClassifications = (): AsyncCallbackClassificationMap => {
        if (!asyncCache) asyncCache = classifyAsyncCallbacks(messages)
        return asyncCache
    }

    // Lazy for the same reason the classifier is: both walk the WHOLE snapshot, so computing
    // either per-ref would be quadratic in a batched promote, and a command naming only
    // compound or block refs must not pay for either.
    let stepCache: Map<string, number> | null = null
    const deliverySteps = (): Map<string, number> => {
        if (!stepCache) {
            const omissions = compressionFor().view.omittedMessageIds
            stepCache = stepChronology(state, messages, omissions).stepAtMessage
        }
        return stepCache
    }

    let activeCache: ReturnType<typeof buildManagementActiveView> | undefined
    let regionCache: AsyncRegionContext | undefined
    let basisCache: CounterDecision | undefined
    const views: PromotionViews = {
        compression: compressionFor,
        active: () => {
            if (activeCache) return activeCache
            const snapshot = compressionFor()
            const ids = new Set<string>()
            for (const ref of args) {
                if (isBlockRef(ref)) continue
                const parsed = parseCompoundRef(ref)
                const mapped = state.manageableIdMap.get(ref)
                if (mapped) { ids.add(mapped); continue }
                const rawId = state.messageRefs.byRef.get(parsed?.messageRef ?? ref)
                const parent = rawId ? snapshot.raw.messagesById.get(rawId) : undefined
                // D-11: one shared resolver, so this pre-filter and `resolveRefToOccurrence` cannot
                // disagree about which output a typed fragment names. A bare message ref (no
                // `parsed`) still gathers every tool part; an ambiguous fragment gathers none,
                // which matches what the resolution below will conclude.
                const siblings: string[] = []
                for (const part of parent?.parts ?? []) {
                    if (part.type === "tool" && part.callID) siblings.push(part.callID)
                }
                if (!parsed) {
                    for (const id of siblings) ids.add(id)
                } else {
                    const hit = resolveCallIdFragment(parsed.fragment, siblings)
                    if (hit) ids.add(hit)
                }
            }
            return activeCache = buildManagementActiveView(state, messages, ids, undefined, snapshot)
        },
        regions: () => regionCache ??= buildAsyncRegionContext(state, messages, asyncClassifications(), compressionFor()),
        basis: () => basisCache ??= resolveInformationalBasis(state),
    }

    for (const ref of args) {
        if (isMessageRef(ref)) {
            const result = promoteMessageRef(
                ref,
                state,
                messages,
                config,
                asyncClassifications,
                deliverySteps,
                views,
            )
            successes.push(...result.successes)
            failures.push(...result.failures)
        } else if (isCompoundRef(ref)) {
            const result = promoteCompoundRef(ref, state, messages, config, views)
            if (result.success) {
                successes.push(result.line!)
            } else {
                failures.push(result.error!)
            }
        } else if (isBlockRef(ref)) {
            const result = promoteBlockRef(ref, state, compressionFor().view.activeBlocks, views.basis())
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

interface PromotionViews {
    compression: () => CurrentCompressionSnapshot
    active: () => ReturnType<typeof buildManagementActiveView>
    regions: () => AsyncRegionContext
    /**
     * CP-ctx-058 A4 — the ONE informational basis for this command's sizes.
     *
     * Memoized like its neighbours, and for the same reason stated one layer up: computed once per
     * command, not once per ref. A4 requires that "one report and its component estimates use that
     * same decision", and a batched `promote msg0004 b2 msg0009-01AbCd` IS one report — a run whose
     * three lines were sized under different bases would be exactly the mixed-basis reporting A4
     * closes, even though `state` cannot actually change between them within one synchronous call.
     */
    basis: () => CounterDecision
}

/**
 * Resolve a compound ref to its underlying callID by matching the
 * fragment portion against tool parts in the referenced message.
 */
interface ResolvedToolOccurrence {
    callID: string
    parentMessageId: string
}

function resolveRefToOccurrence(
    ref: string,
    state: SessionState,
    messages: WithParts[],
): ResolvedToolOccurrence | null {
    const parsed = parseCompoundRef(ref)
    if (!parsed) return null

    const rawId = state.messageRefs.byRef.get(parsed.messageRef)
    if (!rawId) return null

    const msg = messages.find((m) => m.info.id === rawId)
    if (!msg) return null

    // D-11: ANY unique prefix of at least six characters names the output, of the stripped or the
    // raw CallID. The retired form recomputed the mint at whatever length the agent typed and
    // compared for equality — which worked for prefixed IDs by coincidence and failed silently for
    // unprefixed ones, where the mint took a SUFFIX: the six- and seven-character forms of one
    // CallID are different strings, so typing seven characters of a ref displayed at six resolved
    // to nothing. An ambiguous fragment resolves to null rather than to its first match.
    const siblingCallIDs: string[] = []
    for (const part of Array.isArray(msg.parts) ? msg.parts : []) {
        if (part.type === "tool" && part.callID) siblingCallIDs.push(part.callID)
    }
    const callID = resolveCallIdFragment(parsed.fragment, siblingCallIDs)
    return callID ? { callID, parentMessageId: msg.info.id } : null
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
    `${ref}: no matching tool part in the conversation.`

const STEP_HELD_REJECT = (ref: string): string =>
    `${ref}: delivered too recently to manage — step protection clears on its own; no action needed.`

const UNCACHED_REJECT = (ref: string): string =>
    `${ref}: present in the conversation but not addressable by ref now; compress may still reach its containing message.`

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
    | { kind: "raw-ordinary" }
    | { kind: "raw-special"; form: string; clause: string }
    | { kind: "journal-body" }
    | { kind: "compress-only"; why: string }
    | { kind: "reject"; message: string }

function promoteBranch(
    ref: string,
    active: ActiveOutput,
): PromoteBranch {
    const compressOnly = (why: string): PromoteBranch => ({ kind: "compress-only", why })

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
            return { kind: "journal-body" }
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
                    return { kind: "raw-ordinary" }
                case "question-completed":
                case "ordinary-error":
                case "question-error":
                    return {
                        kind: "raw-special",
                        form: rawSpecialForm(active.form),
                        clause: `(${rawSpecialForm(active.form)}) — prune scrubs its inputs; extract-distill is unavailable for this form`,
                    }
                case "edit-completed":
                case "edit-error":
                case "write-completed":
                case "write-error":
                    return {
                        kind: "raw-special",
                        form: active.form.startsWith("edit") ? "edit" : "write",
                        clause: `(${active.form.startsWith("edit") ? "edit" : "write"}) — prune removes the whole part; extract-distill is unavailable for this form`,
                    }
            }
    }
}

function rawSpecialForm(form: "question-completed" | "ordinary-error" | "question-error"): string {
    if (form === "question-completed") return "question"
    return form === "question-error" ? "question error" : "error"
}

const compressStanding = (compressProtected: boolean): string =>
    compressProtected
        ? "this output no longer anchors its containing message against compress"
        : "this output did not anchor its containing message against compress"

function alreadyPromotedOutput(
    ref: string,
    branch: Exclude<PromoteBranch, { kind: "reject" }>,
): string {
    switch (branch.kind) {
        case "raw-ordinary":
            return `${ref}: already promoted in this phase — eligible for extract-distill and prune.`
        case "raw-special":
            return `${ref}: already promoted in this phase ${branch.clause}.`
        case "journal-body":
            return `${ref}: already promoted in this phase — managed content re-eligible.`
        case "compress-only":
            return `${ref}: already promoted in this phase (${branch.why}).`
    }
}

/**
 * Promote a single compound ref toward the full promoted state (§6.3): present in
 * manageableIdMap and registered in promotedCallIds (the compress-protection override, §5.5).
 * "Already eligible" fires only when the item is already in that complete state — not merely
 * from map membership.
 *
 * Resolves the callID via the frozen map first, then by scanning messages — so a managed
 * (extract-distilled / pruned) item is detected for re-eligibility (§10.4) even when a
 * rebuilt map in a later phase has filtered it out. Form comes from the current revision stream.
 */
function promoteCompoundRef(
    ref: string,
    state: SessionState,
    messages: WithParts[],
    config: PluginConfig,
    views: PromotionViews,
    resolved?: {
        activeView: ReturnType<typeof buildManagementActiveView>
        occurrence: ResolvedToolOccurrence
        parent: WithParts
        deliveryStep: () => number
    },
): { success: boolean; line?: string; error?: string } {
    // Resolve to callID: frozen map (authoritative this phase) then message scan. Retain the
    // occurrence proof so a real-but-uncached part earns a truthful cause.
    const occurrence = resolved?.occurrence ?? resolveRefToOccurrence(ref, state, messages)
    const callID = state.manageableIdMap.get(ref) ?? occurrence?.callID
    if (!callID) {
        // Defect-1 fix: bare `ref not found` asserted a false identity — the ref may be
        // perfectly well-formed and name a real part that simply is not listed, which is the
        // ordinary case for a protected target.
        return { success: false, error: ABSENT_REJECT(ref) }
    }

    const entry = state.toolParameters.get(callID)
    if (!entry) {
        if (occurrence?.callID === callID) {
            const deliveryStep = resolved ? resolved.deliveryStep() :
                stepChronology(state, messages, views.compression().view.omittedMessageIds)
                    .stepAtMessage.get(occurrence.parentMessageId) ?? 0
            return {
                success: false,
                error: isStepProtected(state, config, deliveryStep)
                    ? STEP_HELD_REJECT(ref)
                    : UNCACHED_REJECT(ref),
            }
        }
        return { success: false, error: ABSENT_REJECT(ref) }
    }

    // Hard guards, which promote did not have at all. Promoting a protected file path or a
    // user message would grant management authority over content two other guards refuse; the
    // verb differs from §4.15.6's only because the failed action does.
    if (
        isProtected(
            getFilePathsFromParameters(entry.tool, entry.parameters),
            config.protectedFilePatterns,
        )
    ) {
        return { success: false, error: `${ref}: protected file path — not promotable.` }
    }
    if (config.protectedUserMessages) {
        const parsed = parseCompoundRef(ref)
        const rawId = parsed ? state.messageRefs.byRef.get(parsed.messageRef) : undefined
        const containing = resolved?.parent ?? (rawId ? messages.find((m) => m.info.id === rawId) : undefined)
        if (containing && containing.info.role === "user") {
            // CP-037 F-10: this guard is unchanged and correct — it protects a tool PART inside
            // a user message, the class the other three `protectedUserMessages` guards own
            // (`inject.ts`, `distill.ts`, `prune-shared.ts`, each testing `role === "user"`).
            // But its old text — "user message — not promotable" — became false as a general
            // statement the moment CP-037 made the MESSAGE promotable, and it misled at exactly
            // the surface CP-037 changes. The redirect is the useful content.
            const messageRef = parsed?.messageRef
            const redirect = messageRef
                ? ` \`icm-cmd promote ${messageRef}\` promotes the message itself.`
                : ""
            return {
                success: false,
                error: `${ref}: a tool output inside a user message — not promotable.${redirect}`,
            }
        }
    }

    const active = activeOutputFor(resolved?.activeView ?? views.active(), callID)
    const branch = promoteBranch(ref, active)
    if (branch.kind === "reject") {
        return { success: false, error: branch.message }
    }

    // A duplicate grant is not ordinary eligibility. Key directly on the one authority datum
    // after form consultation so managed and compress-only forms cannot re-mint.
    if (state.promotedCallIds.has(callID)) {
        return { success: false, error: alreadyPromotedOutput(ref, branch) }
    }

    const bodyProtected = config.tools.settings.protectedTools.includes(entry.tool)
    const compressProtected = config.tools.compress.protectedTools.includes(entry.tool)
    const grantNeeded =
        branch.kind === "journal-body"
            ? true
            : branch.kind === "compress-only"
              ? compressProtected
              : bodyProtected || compressProtected

    if (!grantNeeded) {
        if (branch.kind === "raw-ordinary" || branch.kind === "raw-special") {
            // The output may have arrived after an optimize/reset map froze. Admit through the
            // same collision-aware path as list construction, but mint no protection grant and
            // emit no capacity delta from this decline.
            const admittedRef = admitManageableCallID(state, callID, messages) ?? ref
            return branch.kind === "raw-ordinary"
                ? {
                      success: false,
                      error: `${admittedRef}: already eligible for extract-distill and prune; this output does not anchor its containing message against compress — nothing to promote.`,
                  }
                : {
                      success: false,
                      error: `${admittedRef}: already eligible for prune (${branch.form}: extract-distill is unavailable for this form); this output does not anchor its containing message against compress — nothing to promote.`,
                  }
        }
        if (branch.kind === "compress-only") {
            return {
                success: false,
                error: `${ref}: nothing to promote — ${branch.why}; this output does not anchor its containing message against compress.`,
            }
        }
        throw new Error("ICM invariant: journal-body promotion always requires a grant")
    }

    // Grant the one binary authority. An extract-distilled item leaves the managed set so it
    // reappears in the display list — its distillation stays visible because rendering is keyed
    // on extractDistillReplacements, which is RETAINED. A pruned occurrence deliberately does
    // NOT: dropping it from manage.toolIds would re-inflate the original body, undoing the
    // prune as a side effect of granting authority. The matrix already governs what may then
    // act on it, so authority and representation stay separate concerns.
    state.manageableIdMap.set(ref, callID)
    state.promotedCallIds.add(callID)

    const description = formatToolDescription(entry)
    // CP-ctx-047 §3.6 — the position comes from the presented-order coordinate, never from this
    // handler's `messages`, which is the RAW IPC-fetched array and differs from what the model saw
    // by omitted parents, generated carriers and withheld bodies. An absent or stale coordinate
    // renders NOTHING (user ruling 2026-09-10): `hint` is suffix-final on all four branches below
    // and carries its own leading space, so omitting it leaves no stray separator, double space or
    // dangling punctuation on any of them.
    const hint = formatPositionHint(ref, state, config)
    const standing = compressStanding(compressProtected)
    switch (branch.kind) {
        case "raw-ordinary": {
            const tokenStr = entry.tokenCount ? ` (~${entry.tokenCount} tokens)` : ""
            return {
                success: true,
                line: `${ref}: ${description}${tokenStr} — ${bodyProtected ? "eligible" : "was already eligible"} for extract-distill and prune; ${standing}${hint}`,
            }
        }
        case "raw-special":
            return {
                success: true,
                line: `${ref}: ${description} ${branch.clause}; ${standing}${hint}`,
            }
        case "journal-body":
            return {
                success: true,
                line: `${ref}: ${description} — managed content re-eligible; ${standing}${hint}`,
            }
        case "compress-only":
            return {
                success: true,
                line: `${ref}: ${description} (${branch.why}) — ${standing}${hint}`,
            }
    }
}

/**
 * CP-037 §3.2/§3.3/§3.4 — the message-level promotion branch.
 *
 * `icm-cmd promote msgNNNN` gains a second, non-conflicting meaning: when the referenced
 * message is user-authored, promote the MESSAGE itself. The two meanings cannot collide —
 * under any normal producer a message is either a user message (carrying no tool parts) or an
 * assistant message (never subject to the user-role veto) — so there is no new ref grammar, no
 * typed prefix, and no parser-order change.
 *
 * The grant is the single existing one, written as a namespaced `msg:<rawId>` key (§3.3): no
 * second store, no new clear site. A promoted message is COMPRESS-ONLY — it never enters
 * `manageableIdMap`, which is compound-ref-keyed, callID-valued, and built only from tool
 * parameters (C-5), so extract-distill and prune cannot resolve it.
 */
function promoteUserAuthoredMessage(
    msgRef: string,
    msg: WithParts,
    state: SessionState,
    messages: WithParts[],
    basis: CounterDecision,
): { successes: string[]; failures: string[] } {
    // §3.4 — the instruction currently being executed can never be promoted. This is the one
    // guard that is NOT judgment-mediated, because compressing the instruction being executed
    // is incoherent rather than merely unwise. A direct comparison against the current raw
    // snapshot — no persisted frontier, no epoch counter, no capture-failure matrix.
    //
    // CP-040 §4.1 — SELECTS BY AUTHORSHIP, not by position. §3.4's contract is semantic ("the
    // user message *being executed*"); its former "latest genuine user message" wording named a
    // positional implementation that held only while every host-synthetic class was skipped.
    // CP-040 delivers async task returns into the last user-role POSITION, and the user ruled
    // 2026-08-26 that a delivered task return is not user direction or instruction — it is
    // protected by the protected-tool-output regime, which is a DIFFERENT regime from this
    // guard. Reading `getLastUserMessage` here would let a freshly-delivered callback displace
    // the real instruction and leave it promotable: a fail-open, not a refusal.
    //
    // `getInstructionBeingExecuted` cannot return null on this path: the caller reached here
    // through `isUserAuthoredMessage(msg)`, and `msg` came from `messages`, so the scan finds
    // at least `msg` itself. The optional chain is type discipline, not a live branch.
    const instruction = getInstructionBeingExecuted(messages)
    if (instruction?.info.id === msg.info.id) {
        return {
            successes: [],
            failures: [`${msgRef}: the instruction you are currently executing — not promotable.`],
        }
    }

    const key = messageGrantKey(msg.info.id)
    if (state.promotedCallIds.has(key)) {
        return { successes: [], failures: [`${msgRef}: already eligible`] }
    }
    state.promotedCallIds.add(key)

    const parts = Array.isArray(msg.parts) ? msg.parts : []
    // CP-ctx-058 A4 — the command's ONE basis; a withheld amount omits the size and leaves the
    // grant itself untouched, because promotion authority is independent of size.
    const tokens = countInformational(
        basis,
        parts.map((part: any) => (typeof part.text === "string" ? part.text : "")),
    )
    const tokenStr = tokens !== undefined && tokens > 0 ? ` (~${tokens} tokens)` : ""
    return { successes: [`${msgRef}: user-authored message${tokenStr}`], failures: [] }
}

/**
 * CP-033 §4.1 — the compressed-block promotion branch.
 *
 * `icm-cmd promote bN` makes an active block eligible for the current management phase through
 * the SAME protected->eligible grant that governs tool outputs. The inherited design's
 * `promotedBlockIds` — a separate store with its own expiry — is RETIRED, not implemented: it
 * violated CP-038 RA-1 ("no second store, no parallel grant, no conditional eligibility"), and
 * under one datum the "missed a clear site leaks promotion" defect class is unrepresentable.
 * The four existing clear sites already clear this key with everything else.
 *
 * `promoteCompoundRef` is deliberately NOT reused. It hard-gates on `state.toolParameters`, so
 * a block — which has no callID and no tool parameters — could never resolve through it; it
 * needs its own resolution, its own already-eligible and not-found errors, and its own result
 * line.
 *
 * Resolution uses the same certifying raw/graph view as compress and block prune. A cleared
 * or stale queue scratch array cannot withdraw a rendered block or grant a ghost block.
 *
 * `allPromoted` needs no branch here and gets none: it already means "every promotable
 * occurrence is promoted" (`state/types.ts` on the field), so a block enters its reach by
 * becoming promotable, not by a carve-out.
 */
function promoteBlockRef(
    ref: string,
    state: SessionState,
    activeBlocks: ReadonlyMap<number, CompressSummary>,
    basis: CounterDecision,
): { success: boolean; line?: string; error?: string } {
    const blockId = parseBlockRef(ref)
    if (blockId === null) {
        return { success: false, error: `${ref}: invalid ref format` }
    }

    const summary = activeBlocks.get(blockId)
    if (!summary) {
        return { success: false, error: `${ref}: no active compressed block with that ID.` }
    }

    const key = blockGrantKey(blockId)
    if (state.promotedCallIds.has(key)) {
        return { success: false, error: `${ref}: already eligible` }
    }
    state.promotedCallIds.add(key)

    // CP-ctx-058 A4 — the command's ONE basis. A withheld amount (`undefined`) omits the size and
    // leaves the grant line otherwise intact: promotion authority is independent of size, so a
    // count that cannot be produced must not cost the agent the result it asked for.
    const tokens = countInformational(basis, [summary.summary])
    const tokenStr = tokens !== undefined && tokens > 0 ? ` (~${tokens} tokens)` : ""
    return { success: true, line: `${ref}: compressed block${tokenStr}` }
}

/**
 * §4.15.5's REGION SIBLING — the SF-1 disposition applied to `ActiveAsyncRegion`.
 *
 * SF-1 (Tier A audit) fixed promotion handing back an address every consumer denies, by making
 * the success line state what the active form ACTUALLY supports; `promoteBranch` is that fix for
 * CallID-keyed occurrences. This is the same fix for regions, needed for the same reason: the
 * region line named `msgNNNN-<tag>` UNCONDITIONALLY, so a region whose active form is bodyless
 * advertised an address `classifyAsyncRegionOperation` rejects for BOTH body operations —
 * reproducing exactly the failure SF-1 closed, one class over. Native compaction is the ordinary
 * way in: `nativeCompactedMessageIds` is `isNativelyCompacted` per message, so after any native
 * compaction every pre-compaction callback resolves `bodyless{native-compacted}` while remaining
 * present in raw history and therefore still promotable.
 *
 * THE BODYLESS GATE ITSELF IS CORRECT AND IS NOT TOUCHED. Compacted or withheld content should
 * not be body-managed. Only the advertisement was wrong.
 *
 * WHY A BODYLESS REGION IS STILL WORTH GRANTING rather than refused outright: the grant is what
 * releases the callback's logical Task hold at compress's OWN decision surface, which reads
 * `regionGrantKey` and `continue`s without it (`compress.ts`, §4.6 steps 1-2). So on every
 * bodyless form whose containing message is still live, the grant buys a real reach that is
 * otherwise unavailable. `callback-parent-omitted` is the one exception — that message is
 * already folded into a block, so nothing remains for compress to fold and the grant would buy
 * nothing. That asymmetry is `promoteBranch`'s `compressed-parent` arm exactly, for the
 * identical reason, and it is why this returns a two-armed result rather than only a tail.
 *
 * Reason wording is BORROWED from `manage-rejects.ts`'s region arms rather than paraphrased: an
 * agent that promotes a withheld region and then tries to distill it should meet one vocabulary,
 * not two sentences for one condition.
 */
type RegionPromoteBranch =
    | { kind: "grant"; tail: string }
    | { kind: "decline"; message: string }
    | { kind: "reject"; message: string }

function regionPromoteBranch(
    msgRef: string,
    regionRef: string,
    region: string,
    active: ActiveAsyncRegion,
    bodyProtected: boolean,
    compressProtected: boolean,
): RegionPromoteBranch {
    const anchorStanding = compressProtected
        ? "this return no longer anchors its message against compress."
        : "this return did not anchor its message against compress."
    const bodyless = (reasonPhrase: string): RegionPromoteBranch =>
        compressProtected
            ? { kind: "grant", tail: ` (no live body: ${reasonPhrase}) — ${anchorStanding}` }
            : {
                  kind: "decline",
                  message: `${msgRef}: nothing to promote — ${region} has no live body (${reasonPhrase}), and this return does not anchor its message against compress.`,
              }

    switch (active.kind) {
        case "absent":
            // Defensive, not expected: this runs only on a CLASSIFIED callback, so resolution
            // located the part moments ago. Kept because the mapping must be TOTAL — an `absent`
            // that did occur must not fall through to an advertised address.
            return {
                kind: "reject",
                message: `${msgRef}: its region is no longer resolvable in this snapshot.`,
            }
        case "bodyless": {
            // Bound before switching, matching `regionMatrixReject`: exhausting the four reasons
            // narrows `active` itself to `never`, so a later `active.reason` would fail on the
            // property access rather than on the exhaustiveness it is there to assert.
            const reason: AsyncRegionBodylessReason = active.reason
            switch (reason) {
                case "callback-parent-omitted":
                    return {
                        kind: "reject",
                        message: `${msgRef}: nothing to promote — no live body, and its message is already folded into a compressed block.`,
                    }
                case "native-compacted":
                    return bodyless("removed by native compaction")
                case "overflow-withheld":
                    return bodyless("withheld to keep the request sendable")
                case "storage-only":
                    return bodyless("in storage only")
            }
        }
        // eslint-disable-next-line no-fallthrough -- every reason above returns
        case "journal-prune":
            return compressProtected
                ? { kind: "grant", tail: ` (already a stub) — ${anchorStanding}` }
                : {
                      kind: "decline",
                      message: `${msgRef}: nothing to promote — ${region} is already a stub, and this return does not anchor its message against compress.`,
                  }
        case "journal-body":
            return {
                kind: "grant",
                tail: ` — manage it as \`${regionRef}\` (managed content re-eligible); ${anchorStanding}`,
            }
        case "raw":
            if (!bodyProtected && !compressProtected) {
                return {
                    kind: "decline",
                    message: `${msgRef}: already eligible — manage ${region} as \`${regionRef}\`; this return does not anchor its message against compress.`,
                }
            }
            return {
                kind: "grant",
                tail:
                    !bodyProtected && compressProtected
                        ? ` — its returned content was already eligible as \`${regionRef}\`; ${anchorStanding}`
                        : ` — manage it as \`${regionRef}\`; ${anchorStanding}`,
            }
    }
}

function alreadyPromotedRegion(
    msgRef: string,
    regionRef: string,
    region: string,
    active: ActiveAsyncRegion,
): string {
    switch (active.kind) {
        case "raw":
            return `${msgRef}: already promoted in this phase — manage ${region} as \`${regionRef}\`.`
        case "journal-body":
            return `${msgRef}: already promoted in this phase — manage ${region} as \`${regionRef}\` (managed content re-eligible).`
        case "journal-prune":
            return `${msgRef}: already promoted in this phase — ${region} is already a stub.`
        case "bodyless": {
            const phrases: Record<
                Exclude<AsyncRegionBodylessReason, "callback-parent-omitted">,
                string
            > = {
                "native-compacted": "removed by native compaction",
                "overflow-withheld": "withheld to keep the request sendable",
                "storage-only": "in storage only",
            }
            if (active.reason === "callback-parent-omitted") {
                return `${msgRef}: nothing to promote — no live body, and its message is already folded into a compressed block.`
            }
            return `${msgRef}: already promoted in this phase — ${region} has no live body (${phrases[active.reason]}).`
        }
        case "absent":
            return `${msgRef}: its region is no longer resolvable in this snapshot.`
    }
}

/**
 * CP-040 §4.2/§4.4 — the async-callback promotion branch.
 *
 * `icm-cmd promote msgNNNN` on a classified callback grants THE ONE REGION the envelope
 * exposes. Promotion stays message-scale because the deliberation it exists to force is about
 * the message the agent is reaching into, not about which slice of it (§4.2); the result line
 * nevertheless names the COMPOUND ref, because that is the form a body tool takes and naming it
 * here is what teaches the addressable shape.
 *
 * THE C-2 INTERACTION RESOLVES TO NOTHING, AND THAT IS A RESULT RATHER THAN AN OVERSIGHT.
 * CP-040 anticipated that widening message-ref promotion would make CP-037's current-turn guard
 * reachable for a new class. It does not, because this class takes its own branch rather than
 * being routed through `promoteUserAuthoredMessage` — and routing it there would be wrong on the
 * merits: the user ruled 2026-08-26 that a delivered task return is NOT user direction or
 * instruction, so it is governed by the protected-tool-output regime, a different regime from
 * the current-turn guard. The structural fact underwriting this is CP-040 4a-close's authorship
 * selector: `getInstructionBeingExecuted` returns the last `isUserAuthoredMessage`, which
 * requires `parts.some(p => !p.ignored && !p.synthetic)`. A pure callback is all-synthetic, so
 * it can never BE the instruction being executed — in either direction. It cannot be refused as
 * one, and it cannot displace the real one. Pinned by test, because the safety here is a
 * property of another function and would break silently if that function widened.
 *
 * A DECORATED CALLBACK GRANTS THE REGION ONLY, NEVER ALSO THE MESSAGE. When a callback is
 * co-located with genuine typed user text the message is BOTH classified and user-authored. This
 * branch runs first — matching §4.4's order, where step 3 (Task protection) precedes step 4
 * (`protectedUserMessages`) — and returns having minted exactly one `region:` key. Minting a
 * `msg:` key too would release the step-4 anchor, contradicting §4.6's required outcome that a
 * non-synthetic co-part anchors the parent "regardless of promotion". The user's actual
 * instruction therefore stays protected while the callback's returned content becomes reachable,
 * which is precisely the separation the ruling draws.
 */
function promoteAsyncCallbackMessage(
    msgRef: string,
    msg: WithParts,
    classification: AsyncTaskReturnClassification,
    witness: CooperativePluginWitness,
    state: SessionState,
    config: PluginConfig,
    regionContext: AsyncRegionContext,
    deliveryStep: number,
    basis: CounterDecision,
): { successes: string[]; failures: string[] } {
    // CP-040 wave-end fix 3 — EVERY line below is keyed on `msgRef`, the ref the agent actually
    // typed, and NEVER on a synthesized `msgNNNN-<tag>`.
    //
    // An earlier revision keyed all four on that compound form. It is a handle no body tool can
    // resolve: a region has no callID, so it is absent from `manageableIdMap`, and the reject
    // it earns used to send the agent to a list that could never contain it.
    // Promotion therefore SUCCEEDED while handing back an address every consumer denies, with a
    // denial that read as a typo. `already eligible` was the worst of the four, because it
    // asserts the ref is good.
    //
    // Lane 4c's intent is preserved, not reversed. It reported the region so the agent learns
    // what the grant just made reachable without a second lookup, and that justification is
    // independent of any display surface: the tag, the size, and the reach are all still
    // named. What is withdrawn is only the part that was never usable: the address.
    const region = `its ${classification.regionTag} region`

    // §4.4 STEP PROTECTION — and it is checked FIRST, mirroring `syncToolCache`, where the step
    // gate precedes the protected-tool determination entirely (a step-protected part never
    // reaches the cache, so its protection status is never consulted). Recency is the more
    // fundamental axis: `promote` grants eligibility over PROTECTION, never over RECENCY, so a
    // callback delivered moments ago is not promotable whatever `task`'s protection says.
    //
    // The age is measured from CALLBACK DELIVERY, not from the earlier Task start — the
    // distinction §4.4 draws, and the reason no source-Task pseudo-age is stored anywhere. A
    // just-delivered callback has age 0 and is held; the hold clears on its own as the
    // conversation advances, exactly as it does for a fresh tool output.
    if (isStepProtected(state, config, deliveryStep)) {
        const age = state.currentStep - deliveryStep
        return {
            successes: [],
            failures: [
                `${msgRef}: ${region} was delivered too recently to manage (${age} step${age === 1 ? "" : "s"} ago). Step protection clears on its own — no action needed.`,
            ],
        }
    }

    // Consult the active form before deciding whether either relation needs a grant. This makes
    // S=0/C=0 raw content a truthful no-op while journal bodies remain re-refinement-gated and
    // bodyless forms can still release a C anchor without advertising body reach.
    const regionRef = `${msgRef}-${classification.regionTag}`
    const { active } = materializeRegionAt(
        regionContext,
        msg.info.id,
        classification.regionTag,
        regionRef,
    )
    const bodyProtected = config.tools.settings.protectedTools.includes("task")
    const compressProtected = config.tools.compress.protectedTools.includes("task")
    const branch = regionPromoteBranch(
        msgRef,
        regionRef,
        region,
        active,
        bodyProtected,
        compressProtected,
    )
    if (branch.kind === "reject") {
        return { successes: [], failures: [branch.message] }
    }

    // Keyed over durable host identity. Check the one authority datum only after form
    // consultation, so duplicate feedback stays form-aware.
    const key = regionGrantKey(msg.info.id, witness.partId, classification.regionTag)
    if (state.promotedCallIds.has(key)) {
        return {
            successes: [],
            failures: [alreadyPromotedRegion(msgRef, regionRef, region, active)],
        }
    }
    if (branch.kind === "decline") {
        return { successes: [], failures: [branch.message] }
    }

    state.promotedCallIds.add(key)

    // The region's OWN token count, not the whole part's: the envelope survives every body
    // operation, so what a grant makes reachable is the interior between the validated offsets.
    const parts = Array.isArray(msg.parts) ? msg.parts : []
    const part = parts.find((p: any) => p.id === witness.partId)
    const text: string = typeof (part as any)?.text === "string" ? (part as any).text : ""
    // CP-ctx-058 A4 — the command's ONE basis, shared with every other line this run emits.
    const tokens = countInformational(basis, [
        text.slice(classification.bodyStart, classification.bodyEnd),
    ])
    const tokenStr = tokens !== undefined && tokens > 0 ? ` (~${tokens} tokens)` : ""

    // CP-040 §4.2 - APPEND THE ENUMERATION. This is the one write that closes the asymmetry:
    // a region has no callID and is absent from `manageableIdMap`, so without a sibling
    // enumeration a promoted region would have no membership record at all.
    //
    // WHAT CONSUMES IT, since step 6 retired the capacity delta: `eligibleBodyPopulation`
    // walks this map to count the body targets the starvation footer reports, reaching each
    // entry's `regionKey` through `regionListMembership`. The entry's `description` and
    // `tokens` slots are minted but currently unread, the capacity delta having been their
    // only renderer. They are retained for enumeration's region rows rather than removed
    // here, because step 6 changes no persisted or structural shape. Do not read them as live.
    //
    // The description is read from the CORRELATED SOURCE TASK, not from the callback: it is the
    // same `description` parameter a synchronous `task` output's line shows, so the two classes
    // render identically. A source Task aged out of the tool cache yields `""` and the line falls
    // back to the bare tool name — the same degradation a synchronous `task` call with no
    // description already has.
    const regionTarget = asyncRegionTargetFor({
        parentMessageId: msg.info.id,
        partId: witness.partId,
        region: classification.regionTag,
    })
    if (regionTarget) {
        const sourceTask = state.toolParameters.get(classification.sourceTaskCallId)
        state.asyncRegionListMap.set(`${msgRef}-${classification.regionTag}`, {
            regionKey: asyncRegionKey(regionTarget),
            messageRef: msgRef,
            description: sourceTask ? extractParameterKey("task", sourceTask.parameters) : "",
            tokens,
        })
    }
    // CP-040 lane B2 — THE ADDRESS RETURNS, because it is now usable.
    //
    // Wave-end fix 3 withdrew the compound form from these lines and said exactly why: it was
    // "a handle no body tool can resolve", and "what is withdrawn is only the part that was
    // never usable: the address." That condition has ended — prune and extract-distill now
    // dispatch region refs to the sibling domain — so the withdrawal's own stated reason no
    // longer holds and the address comes back.
    //
    // `not body-addressable` had to go regardless: this lane makes it FALSE, and a success line
    // that denies a reach the agent has just been granted is worse than silence.
    //
    // THIS LINE IS WHERE THE SCALE ASYMMETRY IS TAUGHT CONCRETELY (§6.1 S40-2). Promotion is
    // message-scale and management is region-scale, so the agent types `msg0042` to grant and
    // `msg0042-task_result` to manage. S40-2 states that asymmetry in standing prose; here it is
    // shown with the two real refs, at the moment the agent needs the second one.
    //
    // SF-1 QUALIFIES THAT, IT DOES NOT REVERSE IT. The tail now comes from `regionPromoteBranch`,
    // so the address is still shown wherever a body tool can take it — the live `raw` form, which
    // is the overwhelmingly common case and the one the teaching is for — and is withheld only on
    // the forms the matrix rejects. Naming an address there taught the shape with an instance that
    // fails, which teaches the shape and then falsifies it.
    return {
        successes: [`${msgRef}: task return, ${region}${tokenStr}${branch.tail}`],
        failures: [],
    }
}

/**
 * Promote all promotable tool parts in a message (DD-3): protected outputs (UNION of
 * settings + compress protection lists, A2/§6.3) AND extract-distilled outputs eligible
 * for re-refinement (§10.4). Normal unprotected/unmanaged parts are already eligible and
 * need no promotion. Builds a compound ref for each and delegates to promoteCompoundRef.
 * Handles 6-char fragment collisions by extending to 8 chars.
 *
 * CP-037: a user-authored message takes the message-level branch above instead (§3.2).
 * CP-040: a classified async callback takes the region branch above instead (§4.2).
 */
function promoteMessageRef(
    msgRef: string,
    state: SessionState,
    messages: WithParts[],
    config: PluginConfig,
    asyncClassifications: () => AsyncCallbackClassificationMap,
    deliverySteps: () => Map<string, number>,
    views: PromotionViews,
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

    // CP-040 §4.4 — the async-callback region branch runs FIRST, because §4.4's protection
    // order puts step 3 (logical Task protection) ahead of step 4 (`protectedUserMessages`).
    // For a DECORATED callback — one co-located with genuine typed user text — both predicates
    // hold, and this ordering is what makes the region promotable while leaving the user's own
    // instruction anchored. See `promoteAsyncCallbackMessage` for why that is the required
    // outcome rather than a convenient one.
    //
    // The three non-classified outcomes teach three different corrections and must stay
    // textually distinct: a DECLINE is not a failure (§4.3 — the target keeps its <icm-id>, is
    // accounted, and stays message-scale compressible), and a RETRYABLE is not a permanent
    // "no" (the correlating Task start simply has not finalized yet in this snapshot).
    const asyncOutcome = asyncClassifications().get(msg.info.id)
    if (isClassifiedAsyncCallback(asyncOutcome)) {
        return promoteAsyncCallbackMessage(
            msgRef,
            msg,
            asyncOutcome.value,
            asyncOutcome.witness,
            state,
            config,
            // Needed for the SF-1 active-form check: the region context is derived from the
            // live snapshot, so the branch cannot advertise an address against a stale view.
            views.regions(),
            // Re-derived from the current snapshot every time, never stored (§4.4). A message
            // absent from the chronology was compacted away, and 0 is the correct floor: the
            // whole pre-compaction span is old, not recent.
            deliverySteps().get(msg.info.id) ?? 0,
            views.basis(),
        )
    }
    if (asyncOutcome?.kind === "retryable") {
        return {
            successes: [],
            failures: [
                `${msgRef}: this task has not finalized yet — its return exposes no region until it does.`,
            ],
        }
    }
    if (asyncOutcome?.kind === "not-classified" && asyncOutcome.reason === DECLINED_PRIOR_OUTPUT) {
        return {
            successes: [],
            failures: [
                `${msgRef}: this task return carries prior output alongside its outcome — it exposes no region. It is still compressible as a whole message.`,
            ],
        }
    }

    // CP-037 C-2 — a user-authored message promotes as a WHOLE MESSAGE, not through its parts.
    // Gated on the configuration that creates the protection: under `protectedUserMessages:
    // false` a user message is already compressible with no promotion act, so a grant would
    // buy nothing (T-10), and this falls through to the unchanged tool-part path.
    if (config.protectedUserMessages && isUserAuthoredMessage(msg)) {
        return promoteUserAuthoredMessage(msgRef, msg, state, messages, views.basis())
    }

    const parts = Array.isArray(msg.parts) ? msg.parts : []

    // Collect promotable tool parts: protected (union) OR extract-distilled (re-eligible).
    const promotableParts: Array<{ part: any }> = []
    // D-11: the mint's uniqueness domain is the MESSAGE's outputs — every tool part here, not the
    // promotable subset collected below. Scoping it to the subset is one of the two disagreements
    // the shared rule retires: this site saw only what it deemed promotable while admission saw
    // only what it had admitted, so one output could be minted two different refs by two paths.
    const siblingCallIDs: string[] = []
    for (const part of parts) {
        if (part.type === "tool" && part.callID) siblingCallIDs.push(part.callID)
    }
    const activeParts = views.active()
    // Grant changes do not change active representation. Resolve this message's exceptional
    // uncached age only once, lazily; no per-part transcript/prefix work in the inner loop.
    let delivered: number | undefined
    const deliveryStep = () => delivered ??= stepChronology(state, messages,
        views.compression().view.omittedMessageIds).stepAtMessage.get(msg.info.id) ?? 0
    for (const part of parts) {
        if (part.type !== "tool" || !part.callID) continue
        const isProtectedPart = protectedTools.has(part.tool)
        const isExtractDistilled = activeParts.get(part.callID)?.kind === "journal-body"
        if (isProtectedPart || isExtractDistilled) {
            promotableParts.push({ part })
        }
    }

    if (promotableParts.length === 0) {
        failures.push(`${msgRef}: no promotable tool parts in this message.`)
        return { successes, failures }
    }

    // Build compound ref and promote each promotable tool part via the unified logic.
    // D-11: no collision pass. `mintCallIdFragment` lengthens the prefix only as far as the
    // message's own outputs require, so the retired count-then-extend-to-eight step — which gave
    // BOTH colliders eight here while admission gave six and eight — has nothing left to do.
    for (const { part } of promotableParts) {
        const compoundRef = `${msgRef}-${mintCallIdFragment(part.callID, siblingCallIDs)}`

        const result = promoteCompoundRef(compoundRef, state, messages, config, views, {
            activeView: activeParts, occurrence: { callID: part.callID, parentMessageId: msg.info.id },
            parent: msg, deliveryStep,
        })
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
