import { configuredTool, semanticToolInList, hostToolIs } from "../host/tool-binding"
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
import { isContextNoticeMessage } from "../messages/notice"
import { isReplayExcluded } from "../shared-utils"
// sendIgnoredMessage removed — handlers called from IPC server (F46).
// Feedback via IPC JSON response + hook injection on next step.
import {
    isCompoundRef,
    isMessageRef,
    extractParameterKey,
    getInstructionBeingExecuted,
    isProtectedUserMessage,
    messageGrantKey,
    isBlockRef,
    parseBlockRef,
    blockGrantKey,
    regionGrantKey,
} from "../messages/utils"
// CP-ctx-060 DD-3 — the size helper `enumerate` and the `<context-topology>` grid already
// share, so one occurrence renders `~1.1K` identically on every surface that names it.
import { formatTopologyTokens } from "../messages/topology-surface"
import { mintCallIdFragment, unambiguousFragment } from "../ref-grammar"
import {
    createToolOutputRefResolver,
    type ToolOutputRefResolver,
} from "../messages/tool-output-ref-resolution"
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
import { refreshToolEntryAmount } from "../state/tool-cache"
import { toolOutputStep } from "../messages/step-hold"
import { stepHeldReject } from "../tools/manage-rejects"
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
import { compressedBlocksProtected, reRefinementGrantRequired } from "../messages/body-protected"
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
    //
    // CP-ctx-066 P6(b) — ONE walk per command, with tool parts, serves both hold decisions: a
    // callback's delivery step is its message's, and a tool output's is its own call's, as the
    // tool cache ages it.
    let chronologyCache: ReturnType<typeof stepChronology> | null = null
    const chronology = (): ReturnType<typeof stepChronology> => {
        if (!chronologyCache) {
            const omissions = compressionFor().view.omittedMessageIds
            chronologyCache = stepChronology(state, messages, omissions, { includeToolParts: true })
        }
        return chronologyCache
    }
    const deliverySteps = (): Map<string, number> => chronology().stepAtMessage

    let activeCache: ReturnType<typeof buildManagementActiveView> | undefined
    let regionCache: AsyncRegionContext | undefined
    let basisCache: CounterDecision | undefined
    // CP-ctx-061 §3.1/DD-1 — ONE resolver instance for the WHOLE command, over the one raw index
    // the compression snapshot already built. Lazy for the same reason its neighbours are: a
    // command naming only block refs must not pay for it. Every consumer below shares this
    // instance, so a parent named by several refs — and by a message-ref expansion — decodes its
    // sibling list exactly once, and the cache dies when the command does.
    let refsCache: ToolOutputRefResolver | undefined
    const refsFor = (): ToolOutputRefResolver =>
        refsCache ??= createToolOutputRefResolver({
            messageIdsByRef: state.messageRefs.byRef,
            raw: compressionFor().raw,
        })
    const views: PromotionViews = {
        compression: compressionFor,
        refs: refsFor,
        chronology,
        active: () => {
            if (activeCache) return activeCache
            const snapshot = compressionFor()
            const resolver = refsFor()
            const ids = new Set<string>()
            for (const ref of args) {
                if (isBlockRef(ref)) continue
                const mapped = state.manageableIdMap.get(ref)
                if (mapped) { ids.add(mapped); continue }
                // D-11 / CP-ctx-061 §3.1: ONE shared resolver, so this pre-filter and
                // `resolveRefToOccurrence` cannot disagree about which output a typed fragment
                // names — they now run the same code rather than two copies of it. Concrete
                // CallID lookup still precedes any grammar-kind reading, so a region-shaped
                // minted fragment (`task_result`, `task_r`) reaches the output that minted it.
                // An ambiguous fragment gathers none, matching what resolution will conclude.
                const parent = resolver.resolveParent(ref)
                if (parent.kind === "parent") {
                    const output = resolver.resolveOutput(parent.target)
                    if (output.kind === "resolved") ids.add(output.callID)
                    continue
                }
                // A well-formed compound ref whose message is gone gathers nothing. Anything that
                // is not a compound ref at all may still be a bare MESSAGE ref, which gathers
                // every tool part in its message.
                if (parent.kind === "unknown-message") continue
                const rawId = state.messageRefs.byRef.get(ref)
                if (rawId) for (const id of resolver.siblingCallIds(rawId)) ids.add(id)
            }
            return activeCache = buildManagementActiveView(state, messages, ids, undefined, snapshot)
        },
        regions: () => regionCache ??= buildAsyncRegionContext(state, messages, asyncClassifications(), compressionFor()),
        basis: () => basisCache ??= resolveInformationalBasis(state),
    }

    // Promotion's gates all follow identity, so it may ask the output question here: an opaque
    // fragment is a compound ref only if its message holds an output it names.
    const namesAnOutput = (ref: string): boolean => {
        const parent = views.refs().resolveParent(ref)
        return parent.kind === "parent" && views.refs().resolveOutput(parent.target).kind !== "invalid-ref"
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
        } else if (
            isCompoundRef(ref) ||
            (isMessageRef(ref.slice(0, Math.max(0, ref.indexOf("-")))) && namesAnOutput(ref))
        ) {
            // The second arm is CP-ctx-061's lookup-before-kind at the parse: a minted fragment
            // the grammar cannot classify (`acf_3_`) is still a compound ref when its message holds
            // the output it names. A genuine miss still falls through to the invalid-format cause.
            // The message-prefix check keeps block refs and malformed input off the lazy resolver.
            const result = promoteCompoundRef(ref, state, messages, config, views)
            if (result.success) {
                successes.push(result.line!)
            } else {
                failures.push(result.error!)
            }
        } else if (isBlockRef(ref)) {
            const result = promoteBlockRef(ref, state, config, compressionFor().view.activeBlocks, views.basis())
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
    /** CP-ctx-061 §3.1 — the command's single tool-output identity resolver and sibling cache. */
    refs: () => ToolOutputRefResolver
    /**
     * CP-ctx-066 P6(b) — the command's ONE step chronology, walked with tool parts, so an uncached
     * output's hold is decided from its own call's step, as the tool cache ages it.
     */
    chronology: () => ReturnType<typeof stepChronology>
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
    resolver: ToolOutputRefResolver,
): ResolvedToolOccurrence | null {
    // CP-ctx-061 §3.1 — the private parent/sibling implementation this function used to carry is
    // gone; it and the active-view pre-filter now share one resolver, so they cannot drift.
    //
    // D-11 semantics are unchanged and live in that resolver: ANY unique prefix of at least six
    // characters names the output, of the stripped or the raw CallID. The retired form recomputed
    // the mint at whatever length the agent typed and compared for equality — which worked for
    // prefixed IDs by coincidence and failed silently for unprefixed ones, where the mint took a
    // SUFFIX: the six- and seven-character forms of one CallID are different strings, so typing
    // seven characters of a ref displayed at six resolved to nothing. An ambiguous fragment still
    // yields null rather than its first match, and a region-SHAPED fragment that names a real
    // synchronous output still resolves to it — kind is never dispatch authority.
    const parent = resolver.resolveParent(ref)
    if (parent.kind !== "parent") return null
    const output = resolver.resolveOutput(parent.target)
    return output.kind === "resolved"
        ? { callID: output.callID, parentMessageId: parent.target.parentMessageId }
        : null
}

/**
 * Format a tool description for the success message.
 * task → "task return"; others → "<tool>, <key>" or just "<tool>".
 */
function formatToolDescription(entry: ToolParameterEntry): string {
    if (hostToolIs(entry.tool, "task")) return "task return"
    const key = extractParameterKey(entry.tool, entry.parameters)
    return key ? `${entry.tool}, ${key}` : entry.tool
}

const ABSENT_REJECT = (ref: string): string =>
    `${ref}: no matching tool part in the conversation.`

/**
 * The refusal of an identity-ambiguous compound ref, or null when the ref is not ambiguous.
 *
 * It uses compress `preserve`'s form, `ambiguous, N candidates`. When exactly one sibling minted
 * the fragment, that sibling is the output `enumerate` listed under the ref, and an exact-raw
 * capture has made its minted ref unusable. The refusal then also names the ref that resolves to
 * that output alone, when `unambiguousFragment` finds one. Identical stripped twins have two
 * minters, and a typed fragment no sibling minted has none, so neither names one.
 */
function ambiguousRefReject(ref: string, resolver: ToolOutputRefResolver): string | null {
    const parent = resolver.resolveParent(ref)
    if (parent.kind !== "parent") return null
    const output = resolver.resolveOutput(parent.target)
    if (output.kind !== "output-ambiguous") return null
    const head = `${ref}: ambiguous, ${output.candidateCount} candidates`
    const siblings = resolver.siblingCallIds(parent.target.parentMessageId)
    const minters = siblings.filter((id) => mintCallIdFragment(id, siblings) === parent.target.fragment)
    const fragment = minters.length === 1 ? unambiguousFragment(minters[0], siblings) : null
    return fragment
        ? `${head}; ${parent.target.messageRef}-${fragment} names the output listed under that ref.`
        : `${head}.`
}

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
    | { kind: "raw-special"; pruneOnly: string }
    | { kind: "journal-body" }
    | { kind: "compress-only" }
    | { kind: "reject"; message: string }

function promoteBranch(
    ref: string,
    active: ActiveOutput,
): PromoteBranch {
    // CP-ctx-060 §11 sweep — `why` lost its last consumer to §2's action-changing ruling (no
    // cause renders) and to audit finding 060-B1 (which ended the test use). It reaches no
    // rendered line, no log channel — `promote.ts`'s only logging is a `{ successes, failures }`
    // count — and no test, so the parameter and all seven cause literals are deleted. Provenance
    // for a code reader lives in the `case` labels, which name each condition exactly and cannot
    // drift from the branch they select the way a hand-written phrase can.
    const compressOnly = (): PromoteBranch => ({ kind: "compress-only" })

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
                : compressOnly()
        case "legacy-opaque-question":
        case "legacy-opaque-edit-write":
            return compressOnly()
        case "journal-prune":
            switch (active.representation.kind) {
                case "ordinary-stub":
                    // Defect-2 fix: was a reject ("content was already removed — nothing to
                    // re-manage"). A pruned stub sits in a message compress can still fold, so
                    // refusing the grant withheld the one operation that remained.
                    return compressOnly()
                case "question-input-scrub":
                    return compressOnly()
                case "question-error-input-scrub":
                case "error-input-scrub":
                    return compressOnly()
            }
        // eslint-disable-next-line no-fallthrough -- every representation above returns
        case "journal-part-removed":
            return compressOnly()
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
                    return { kind: "raw-special", pruneOnly: "prune only" }
                case "edit-completed":
                case "edit-error":
                case "write-completed":
                case "write-error":
                    return { kind: "raw-special", pruneOnly: "prune only (removes the part)" }
            }
    }
}

function alreadyPromotedOutput(
    ref: string,
    branch: Exclude<PromoteBranch, { kind: "reject" }>,
): string {
    switch (branch.kind) {
        // `raw-ordinary` and `journal-body` collapse onto ONE line, and that is intended
        // rather than an oversight: the default operation set and the re-refinement lifecycle
        // are both stated by the standing prompt, so once those narrations go the two arms say
        // the same thing. Do not "restore" a difference here — the form distinction lives in
        // the prompt, not on the line (CP-ctx-060 BLOCKS 4, 6; §7 T-4).
        case "raw-ordinary":
        case "journal-body":
            return `${ref}: already promoted`
        case "raw-special":
            return `${ref}: already promoted; ${branch.pruneOnly}`
        case "compress-only":
            return `${ref}: already promoted; compress only`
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
        deliveryStep: () => number | undefined
    },
): { success: boolean; line?: string; error?: string } {
    // CP-ctx-101 S1 / review R3-S1: an output in a row Core sends nothing of (`isReplayExcluded`) is in no tool part of
    // the agent's conversation. Answered first, from the ref's resolved parent, before ambiguity, the admission map, the
    // tool cache or the active form, so no hidden sibling is described and no cached entry can mint a grant or a ref.
    const parentTarget = resolved ? undefined : views.refs().resolveParent(ref)
    const parentId = resolved?.parent.info.id ?? (parentTarget?.kind === "parent" ? parentTarget.target.parentMessageId : undefined)
    const parentRow = resolved?.parent ?? (parentId ? messages.find((m) => m.info.id === parentId) : undefined)
    if (parentRow && isReplayExcluded(parentRow)) {
        return { success: false, error: ABSENT_REJECT(ref) }
    }
    // An identity-ambiguous compound ref is refused before the admission map is read, so promotion
    // answers it the way `preserve` and the body tools do. The map's binding cannot decide it: for
    // identical stripped forms that binding is arbitrary. A message-scale expansion supplies its
    // occurrence (`resolved`) and is not a submitted ref.
    if (!resolved) {
        const ambiguity = ambiguousRefReject(ref, views.refs())
        if (ambiguity) return { success: false, error: ambiguity }
    }
    // Resolve to callID: frozen map (authoritative this phase) then message scan. Retain the
    // occurrence proof so a real-but-uncached part earns a truthful cause.
    //
    // A message-scale expansion hands over the occurrence it is processing, and that occurrence
    // decides. Identical stripped twins mint one ref, and the map holds one binding for it, so
    // map-first would answer every twin with the same output: one grant, then "already promoted".
    const occurrence = resolved?.occurrence ?? resolveRefToOccurrence(ref, views.refs())
    const callID = resolved ? resolved.occurrence.callID : (state.manageableIdMap.get(ref) ?? occurrence?.callID)
    // The ref an agent can use for this output where promotion mints no grant below. It is the first
    // key the output holds that resolves back to it by identity. When none does, the submitted ref is
    // admitted if it named this output uniquely. An exact-raw capture (`resolveCallIdFragmentDetailed`)
    // leaves the minted key one every body tool refuses as ambiguous. Without this, a duplicate grant
    // or an ordinary decline would leave no body-tool route to an output the agent's own ref singles
    // out, or would hand back the refused key.
    const usableRef = (): string | null => {
        if (resolved || !callID) return null
        for (const [key, mapped] of state.manageableIdMap) {
            if (mapped === callID && resolveRefToOccurrence(key, views.refs())?.callID === callID) return key
        }
        if (occurrence?.callID !== callID || state.manageableIdMap.has(ref)) return null
        state.manageableIdMap.set(ref, callID)
        return ref
    }
    if (!callID) {
        // Defect-1 fix: bare `ref not found` asserted a false identity — the ref may be
        // perfectly well-formed and name a real part that simply is not listed, which is the
        // ordinary case for a protected target.
        return { success: false, error: ABSENT_REJECT(ref) }
    }
    // The map can name an output whose parent the grammar did not resolve; its occurrence parent answers the same way.
    if (!parentRow && occurrence?.parentMessageId) {
        const mapped = messages.find((m) => m.info.id === occurrence.parentMessageId)
        if (mapped && isReplayExcluded(mapped)) return { success: false, error: ABSENT_REJECT(ref) }
    }

    const entry = state.toolParameters.get(callID)
    if (!entry) {
        if (occurrence?.callID === callID) {
            // CP-ctx-066 P6(b) — the tool call's OWN step, as the tool cache ages it, not the step
            // standing when its message began: the two differ by the step starts earlier in that
            // message, so at the hold's last step the message's step called a still-held output
            // "not addressable". An UNKNOWN step is not a hold — the retired fallback of 0 counted
            // as held for a session's first four steps — so it gets the not-addressable text.
            const deliveryStep = resolved
                ? resolved.deliveryStep()
                : toolOutputStep(views.chronology(), occurrence.parentMessageId, callID)
            return {
                success: false,
                error:
                    deliveryStep !== undefined && isStepProtected(state, config, deliveryStep)
                        ? stepHeldReject(ref)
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
        // The containing message comes from the identity resolver, not the grammar: a ref whose
        // fragment the grammar cannot classify resolves through it too, and a parse-only lookup
        // would find no container and so skip this guard for exactly that ref.
        const parent = views.refs().resolveParent(ref)
        const parsed = parent.kind === "parent" ? parent.target : null
        const rawId = parsed?.parentMessageId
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
        if (branch.kind !== "compress-only") usableRef()
        return { success: false, error: alreadyPromotedOutput(ref, branch) }
    }

    const bodyProtected = configuredTool(config.tools.settings.protectedTools, entry.tool)
    const compressProtected = configuredTool(config.tools.compress.protectedTools, entry.tool)
    // CP-ctx-067 Part A — a journal body needs a grant for re-refinement only while
    // `protectedDistilledOutputs` is on (the one predicate). Otherwise it answers the SAME name
    // relations a raw ordinary output does: the retired invariant "journal-body promotion always
    // requires a grant" no longer holds, and the decline below admits it exactly as the raw arm.
    const grantNeeded =
        branch.kind === "journal-body"
            ? reRefinementGrantRequired(active, config) || bodyProtected || compressProtected
            : branch.kind === "compress-only"
              ? compressProtected
              : bodyProtected || compressProtected

    if (!grantNeeded) {
        if (branch.kind === "compress-only") {
            return {
                success: false,
                error: ref,
            }
        }
        // The output may have arrived after an optimize/reset map froze — or, for a journal body
        // under an unprotected configuration, been left out of an entry map built while a grant
        // was still required. Admit through the same collision-aware path as list construction,
        // but mint no protection grant and emit no capacity delta from this decline.
        const admitted = admitManageableCallID(state, callID, messages)
        const admittedRef = usableRef() ?? admitted ?? ref
        return branch.kind === "raw-special"
            ? {
                  success: false,
                  error: `${admittedRef}: already eligible; ${branch.pruneOnly}`,
              }
            : {
                  success: false,
                  error: `${admittedRef}: already eligible`,
              }
    }

    // Grant the one binary authority. An extract-distilled item leaves the managed set so it
    // reappears in the display list — its distillation stays visible because rendering is keyed
    // on extractDistillReplacements, which is RETAINED. A pruned occurrence deliberately does
    // NOT: dropping it from manage.toolIds would re-inflate the original body, undoing the
    // prune as a side effect of granting authority. The matrix already governs what may then
    // act on it, so authority and representation stay separate concerns.
    state.manageableIdMap.set(ref, callID)
    state.promotedCallIds.add(callID)

    // CP-ctx-060 §4.1 — ONE composition for every branch, in `enumerate`'s occurrence-row
    // grammar: a two-space head, the size through the helper `enumerate` already calls, and
    // `; `-joined fields pushed ONLY when true. Stating the grammar in a single place is what
    // stops the four branches drifting apart. The branch kinds are mutually exclusive by
    // construction (`promoteBranch` returns exactly one), so at most one exception field can
    // render — a second would be a composition defect.
    //
    // Position is deliberately NOT a field here (BLOCK 2a). `enumerate` pushes `pos ~N%`
    // because browsing is where position is weighed; a promote confirmation answers a call the
    // agent made AFTER weighing it, and promotion changes nothing about position.
    const label = formatToolDescription(entry)
    // Cost fix D2b: the size is valued here, on demand, from the output's current form under this
    // command's informational basis; the sync no longer values every cached output.
    refreshToolEntryAmount(entry, views.basis(), active)
    const size = entry.tokenCount ? `  ~${formatTopologyTokens(entry.tokenCount)}` : ""
    const fields = [`${ref}  ${label}${size}`]
    if (branch.kind === "raw-special") fields.push(branch.pruneOnly)
    else if (branch.kind === "compress-only") fields.push("compress only")
    return { success: true, line: fields.join("; ") }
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
    // `getInstructionBeingExecuted` CAN return null on this path (CP-ctx-065 §4.3). The caller
    // reaches here through `isProtectedUserMessage(msg)`, which also admits a `"context"` notice —
    // SAMS's stored session-start state — and no notice is authored. In a view holding only that
    // notice and no authored message the scan finds nothing, and the optional chain below is then
    // a live branch: with no instruction there is nothing to refuse on behalf of, and the veto
    // correctly stands down. When an authored message IS present, the veto still fires only for
    // the instruction being executed, which a notice never is.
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
    const tokenStr = tokens !== undefined && tokens > 0 ? ` (~${formatTopologyTokens(tokens)})` : ""
    return { successes: [`${msgRef}: ${isContextNoticeMessage(msg) ? "stored notice" : "user-authored message"}${tokenStr}`], failures: [] }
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
    config: PluginConfig,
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

    // CP-ctx-067 Part A — no block relation is configured, so there is nothing to lift. Decline
    // with the existing line and mint no grant; resolution above still runs first, so a ghost or
    // consumed block keeps its own truthful refusal.
    if (!compressedBlocksProtected(config)) {
        return { success: false, error: `${ref}: already eligible` }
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
    const tokenStr = tokens !== undefined && tokens > 0 ? ` (~${formatTopologyTokens(tokens)})` : ""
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
    // CP-ctx-060 BLOCK 10 — a grant carries an ADDRESS and FIELDS, never a pre-joined tail.
    // `address: string | null` makes SF-1 structural rather than a review catch: an arm the
    // matrix rejects for body operations passes `null` and therefore CANNOT compose an address
    // the agent must not use. Widening this back to `string` removes a safety property.
    | { kind: "grant"; address: string | null; fields: string[] }
    | { kind: "decline"; message: string }
    | { kind: "reject"; message: string }

function regionPromoteBranch(
    msgRef: string,
    regionRef: string,
    active: ActiveAsyncRegion,
    bodyProtected: boolean,
    compressProtected: boolean,
    distilledProtected: boolean,
): RegionPromoteBranch {
    // CP-ctx-060 BLOCKS 10, 10a, 11 — the standing anchor sentence is deleted on BOTH arms with
    // NO successor field. `compress only` survives on the grant because the standing prompt
    // promises a body reach this form does not have, so a bare grant would leave the agent
    // expecting an operation the matrix refuses. The CAUSE inside it does not survive: the
    // agent's next call is the same whichever condition produced the refusal.
    //
    // This grant is byte-identical to the journal-prune arm below, and the decline is
    // byte-identical to that arm's decline. The convergence is INTENDED — one consequence, one
    // line — and must not be "fixed" apart. §7 T-8.1 gives each arm a distinct fixture so all
    // are separately exercised, and records why nothing can establish which branch produced a
    // given line: within the converged set the arms are observationally equivalent.
    const bodyless = (): RegionPromoteBranch =>
        compressProtected
            ? { kind: "grant", address: null, fields: ["compress only"] }
            : { kind: "decline", message: msgRef }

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
                // All four members stay NAMED so the exhaustiveness guard above still narrows
                // `active` to `never`. The three live arms converge on one call because no
                // cause renders; `storage-only` remains reserved with no producer.
                case "native-compacted":
                    return bodyless()
                case "overflow-withheld":
                    return bodyless()
                case "storage-only":
                    return bodyless()
            }
        }
        // eslint-disable-next-line no-fallthrough -- every reason above returns
        case "journal-prune":
            // Byte-identical to `bodyless`'s two arms above, deliberately (BLOCKS 10b, 12).
            return compressProtected
                ? { kind: "grant", address: null, fields: ["compress only"] }
                : { kind: "decline", message: msgRef }
        case "journal-body":
            // CP-ctx-060 BLOCK 13 — the concrete region address survives (CP-040 §4.2 makes this
            // line the moment that teaches the message-ref/region-ref asymmetry, and no agent can
            // derive the second from the first). What goes is the METHOD wrapped around it:
            // `manage it as` is an instruction the standing prompt already gives; the ref is the
            // fact. `managed content re-eligible` goes with it — the prompt states that lifecycle
            // outright, and the agent that typed this ref just performed that step.
            //
            // CP-ctx-067 Part A — only while re-refinement is a configured protection. Otherwise a
            // journal-body region answers the SAME name relations as a raw one, so it falls
            // through to the raw arm and declines `already eligible` when neither list holds `task`.
            if (distilledProtected) {
                return {
                    kind: "grant",
                    address: `\`${regionRef}\``,
                    fields: [],
                }
            }
        // eslint-disable-next-line no-fallthrough -- an unprotected journal body takes the raw arm
        case "raw":
            if (!bodyProtected && !compressProtected) {
                // BLOCK 14 — the address does NOT survive here. On a grant ICM MINTED something:
                // an address that was not usable a moment ago and is now. Nothing is minted on
                // this path — the ref the agent typed resolved to a region that was already
                // eligible — and the region-ref construction rule is in the standing prompt.
                return {
                    kind: "decline",
                    message: `${msgRef}: already eligible`,
                }
            }
            // BLOCK 15 — the `!bodyProtected && compressProtected` ternary is removed entirely:
            // once `was already eligible` (a narration of non-change) and the standing sentence
            // both go, all three grant configurations say the same thing, so one address and an
            // empty field list serve every case.
            return {
                kind: "grant",
                address: `\`${regionRef}\``,
                fields: [],
            }
    }
}

function alreadyPromotedRegion(
    msgRef: string,
    active: ActiveAsyncRegion,
): string {
    switch (active.kind) {
        // CP-ctx-060 BLOCK 39 — converges byte-for-byte on BLOCK 6's sync duplicate grammar.
        // Without it one batch could print `already promoted` on a compound ref and `already
        // promoted in this phase` on a message ref three lines apart. `in this phase` is
        // structural: these lines render only inside a management phase, and a grant has no
        // other scope. `raw` and `journal-body` collapse for BLOCK 6's reason — do not
        // "restore" a difference here (§7 T-4).
        case "raw":
        case "journal-body":
            return `${msgRef}: already promoted`
        case "journal-prune":
            return `${msgRef}: already promoted; compress only`
        case "bodyless": {
            if (active.reason === "callback-parent-omitted") {
                return `${msgRef}: nothing to promote — no live body, and its message is already folded into a compressed block.`
            }
            // Byte-identical to the journal-prune arm above, deliberately: both forms have no
            // body operation available, so `compress only` is the whole of what an agent needs
            // beyond the duplicate verdict. No cause renders on either arm.
            return `${msgRef}: already promoted; compress only`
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
                `${msgRef}: ${region} was delivered too recently to manage (${age} step${age === 1 ? "" : "s"} ago). Step protection clears on its own, and promotion does not lift it.`,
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
    const bodyProtected = semanticToolInList(config.tools.settings.protectedTools, "task")
    const compressProtected = semanticToolInList(config.tools.compress.protectedTools, "task")
    const branch = regionPromoteBranch(
        msgRef,
        regionRef,
        active,
        bodyProtected,
        compressProtected,
        reRefinementGrantRequired(active, config),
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
            failures: [alreadyPromotedRegion(msgRef, active)],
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
    const size = tokens !== undefined && tokens > 0 ? `  ~${formatTopologyTokens(tokens)}` : ""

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
            description: sourceTask ? extractParameterKey(sourceTask.tool, sourceTask.parameters) : "",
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
    // CP-ctx-060 BLOCK 15a — the head is BRANCH-DEPENDENT, and `${region}` is gone from both
    // shapes. On an address arm it merely restated the tag the ref already spells; on a ref-less
    // arm no naming is wanted at all, because naming a region where no region operation is
    // available is a step TOWARD the SF-1 defect, not away from it. `task return` is
    // `formatToolDescription`'s own label for a `task` output, so the sync and async surfaces
    // name the tool identically.
    const head = branch.address
        ? `${msgRef}  task return, ${branch.address}${size}`
        : `${msgRef}  task return${size}`
    return {
        successes: [[head, ...branch.fields].join("; ")],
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
    const protectedTools = [
        ...config.tools.settings.protectedTools,
        ...config.tools.compress.protectedTools,
    ]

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
    // CP-ctx-101 reviews R3-S1, R4-S2: Core sends none of a refused row's own content, so promotion can make nothing in it
    // eligible; answered before any expansion names its hidden outputs. Not "no message with that <icm-id>": Core can
    // put the row's number on its own snapshot-recovery note, so the tag may be one the agent saw.
    if (isReplayExcluded(msg)) {
        failures.push(`${msgRef}: nothing in this message has protection that promotion lifts.`)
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
    // CP-ctx-065 §4.3 / P24 — the grant follows the HOLD, so it asks the same protected-message
    // class compress holds: authored messages plus `"context"` notices. An `"event"` notice is
    // never held, so it is not granted here; it falls through to the tool-part path below, which
    // finds no tool parts and reports so.
    if (config.protectedUserMessages && isProtectedUserMessage(msg)) {
        return promoteUserAuthoredMessage(msgRef, msg, state, messages, views.basis())
    }

    const parts = Array.isArray(msg.parts) ? msg.parts : []

    // Collect promotable tool parts: protected (union) OR extract-distilled (re-eligible).
    const promotableParts: Array<{ part: any }> = []
    // D-11: the mint's uniqueness domain is the MESSAGE's outputs — every tool part here, not the
    // promotable subset collected below. Scoping it to the subset is one of the two disagreements
    // the shared rule retires: this site saw only what it deemed promotable while admission saw
    // only what it had admitted, so one output could be minted two different refs by two paths.
    // CP-ctx-061 §3.1 — the message-ref EXPANSION reuses the command's one sibling cache rather
    // than decoding this parent again. That is what makes "one decode per reached parent" true
    // for a whole promote command instead of only for its compound refs.
    const siblingCallIDs: readonly string[] = views.refs().siblingCallIds(msg.info.id)
    const activeParts = views.active()
    // Grant changes do not change active representation. An uncached part's age comes from the
    // command's one chronology, walked lazily and at most once, where each part reads its OWN
    // call's step (CP-ctx-066 P6(b)); no per-part transcript work in the inner loop.
    for (const part of parts) {
        if (part.type !== "tool" || !part.callID) continue
        const isProtectedPart = configuredTool(protectedTools, part.tool)
        // CP-ctx-067 Part A — a distilled part is promotable only while re-refinement is a
        // configured protection; otherwise it is already eligible and the expansion skips it.
        const isExtractDistilled = reRefinementGrantRequired(activeParts.get(part.callID), config)
        if (isProtectedPart || isExtractDistilled) {
            promotableParts.push({ part })
        }
    }

    if (promotableParts.length === 0) {
        // CP-ctx-087 C4: true whenever this branch is reached (no user-message hold to release,
        // and no tool call held by a protection a grant lifts). It does not claim the outputs
        // exist or are eligible: step and file holds are not promotion's to lift, and only the
        // compound path checks them.
        failures.push(`${msgRef}: nothing in this message has protection that promotion lifts.`)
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
            parent: msg,
            deliveryStep: () => toolOutputStep(views.chronology(), msg.info.id, part.callID),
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
