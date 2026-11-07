import type { SessionState, ToolStatus, WithParts } from "./index"
import type { Logger } from "../logger"
import { PluginConfig } from "../config"
import { extractToolContent } from "../token-utils"
import { isStepProtected, stepChronology } from "./utils"
import type { ActiveOutput, ActiveRepresentationTable, ToolParameterEntry } from "./types"
import {
    presentedFormIdentity,
    revalueCachedAmount,
    WITHHELD_AMOUNT,
    type CachedInformationalAmount,
    type CounterDecision,
} from "../messages/informational-basis"

const MAX_TOOL_CACHE_SIZE = 1000

/**
 * CP-ctx-058 A4 — value ONE output under the report's basis, reusing the cached amount when
 * neither the counter descriptor nor the presented form has changed.
 *
 * WHY THIS IS SHARED RATHER THAN WRITTEN TWICE. `syncToolCache` and v1's post-render
 * `refreshToolCacheValuation` valued outputs with textually identical expressions before A4, and
 * the two were the SAME question asked at two moments in a transform. On the 3.x line the only
 * valuer is `refreshToolEntryAmount`, called by promote when it shows a size (cost fix D2b; the sync
 * valued every pass until then, and the re-valuation left with v1's renderer, necessity recheck N4);
 * the rule stays single-homed here. Two copies of an invalidation rule is how one
 * copy gains a key the other lacks — and the divergence would surface only as an amount that is
 * stale on one path and correct on the other, which is exactly the class this rule closes.
 *
 * An output with no live body yields the withheld triple, NOT zero: `journal-part-removed`,
 * `external-bodyless`, `nonterminal` and `absent` expose no `canonicalPart`, and there is no
 * quantity to report for a body that is not in the request.
 */
function valueOutput(
    decision: CounterDecision,
    form: ActiveOutput | undefined,
    cached: ToolParameterEntry | undefined,
): CachedInformationalAmount {
    if (!form || !("canonicalPart" in form)) return WITHHELD_AMOUNT
    const spans = extractToolContent(form.canonicalPart)
    return revalueCachedAmount(
        decision,
        cached === undefined
            ? undefined
            : { tokens: cached.tokenCount, basisId: cached.tokenBasisId, formId: cached.tokenFormId },
        presentedFormIdentity(form.kind, spans),
        spans,
    )
}

/** Write a valuation onto an entry. All three fields move together, or a hole reads as a count. */
function applyValuation(entry: ToolParameterEntry, valued: CachedInformationalAmount): void {
    entry.tokenCount = valued.tokens
    entry.tokenBasisId = valued.basisId
    entry.tokenFormId = valued.formId
}

/**
 * Cost fix D2b (director, 2026-11-07) - value ONE cached output's informational amount when a
 * consumer is about to show it, under the decision that consumer resolved for its report.
 *
 * WHY ON DEMAND. The amount is a diagnostic (`informational-basis.ts`: "a number nobody asked for
 * must not take down a request"), and its only reader is promote's size field. `syncToolCache`
 * used to value every cached output on every policy read: on a cold restore that meant
 * tokenizing every in-view output of the session, about a third of ICM's CPU in a 50-session
 * restart burst, for a number almost never displayed. The valuation rule itself is unchanged and
 * still single-homed in `valueOutput`: the same basis/form identities, the same reuse when
 * neither has changed (the entry's own cached triple is the memo, keyed by the counter
 * descriptor and the presented form's digest), and the same withholding on failure. What moved
 * is when it runs: at display time, with the CURRENT output text and the session's CURRENT
 * informational basis.
 */
export function refreshToolEntryAmount(
    entry: ToolParameterEntry,
    decision: CounterDecision,
    form: ActiveOutput | undefined,
): ToolParameterEntry {
    // An amount with no basis identity was not produced by this valuer, which always writes the
    // three facts together; on the 3.x line the cache is process-only, so only a caller that
    // supplied the amount itself holds one. It is shown as supplied, as before D2b.
    if (entry.tokenCount !== undefined && entry.tokenBasisId === undefined) return entry
    applyValuation(entry, valueOutput(decision, form, entry))
    return entry
}

/**
 * Sync tool parameters from OpenCode's session.messages() API.
 */
export function syncToolCache(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
    compressionOmittedMessageIds: ReadonlySet<string>,
    requestActiveTable?: ActiveRepresentationTable | null,
    preparedChronology?: ReturnType<typeof stepChronology>,
): void {
    try {
        logger.info("Syncing tool parameters from OpenCode messages")

        // CP-ctx-054 §4.6 — one absolute walk supplies both callback delivery age and this
        // cache's mid-message tool age. `toolOccurrences` preserves the incumbent ordering and
        // `[step-start, tool]` assignment; only the counter's home changed.
        const chronology = preparedChronology ?? stepChronology(state, messages, compressionOmittedMessageIds, {
            includeToolParts: true,
        })
        // Cost fix D2b: the sync no longer values outputs, so it needs neither an active table nor
        // an informational decision. `requestActiveTable` is accepted for call-site compatibility
        // only. The amount is valued on demand by `refreshToolEntryAmount` (promote's size field).
        void requestActiveTable
        for (const { part, step: deliveryStep } of chronology.toolOccurrences) {
            if (!part.callID) continue

            // §13.5.3: Step protection bypassed during reset — recent content must be manageable
            const isProtectedByStep = isStepProtected(state, config, deliveryStep)

            const existing = state.toolParameters.get(part.callID)
            if (existing) {
                if (state.icmPopulation) {
                    existing.parameters = part.state.input
                    existing.status = part.state.status
                    existing.error = part.state.status === "error" ? part.state.error : undefined
                    existing.step = deliveryStep
                }
                continue
            }

            if (isProtectedByStep) {
                continue
            }

            // Cost fix D2b: cached unvalued. Its amount is valued when promote shows it.
            state.toolParameters.set(part.callID, {
                tool: part.tool,
                parameters: part.state?.input ?? {},
                status: part.state.status as ToolStatus | undefined,
                error: part.state.status === "error" ? part.state.error : undefined,
                step: deliveryStep,
            })
            logger.info(`Cached tool id: ${part.callID} (step ${deliveryStep})`)
        }

        logger.info(
            `Synced cache - size: ${state.toolParameters.size}, currentStep: ${state.currentStep}`,
        )
        trimToolParametersCache(state)
    } catch (error) {
        logger.warn("Failed to sync tool parameters from OpenCode", {
            error: error instanceof Error ? error.message : String(error),
        })
    }
}

/**
 * Trim the tool parameters cache to prevent unbounded memory growth.
 * Uses FIFO eviction - removes oldest entries first.
 */
export function trimToolParametersCache(state: SessionState): void {
    if (state.toolParameters.size <= MAX_TOOL_CACHE_SIZE) {
        return
    }

    const keysToRemove = Array.from(state.toolParameters.keys()).slice(
        0,
        state.toolParameters.size - MAX_TOOL_CACHE_SIZE,
    )

    for (const key of keysToRemove) {
        state.toolParameters.delete(key)
    }
}
