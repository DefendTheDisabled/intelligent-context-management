import type { SessionState, ToolStatus, WithParts } from "./index"
import type { Logger } from "../logger"
import { PluginConfig } from "../config"
import { extractToolContent } from "../token-utils"
import { isStepProtected, stepChronology } from "./utils"
import { buildManagementActiveView } from "../messages/target-classification"
import type { ActiveOutput, ActiveRepresentationTable, ToolParameterEntry } from "./types"
import {
    presentedFormIdentity,
    resolveInformationalBasis,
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
 * WHY THIS IS SHARED RATHER THAN WRITTEN TWICE. `syncToolCache` and `refreshToolCacheValuation`
 * valued outputs with textually identical expressions before A4, and the two are the SAME
 * question asked at two moments in a transform. Two copies of an invalidation rule is how one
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
        // null is the transform's admission-only pass. Its renderer owns the final
        // post-queue table and refreshes valuation from that same table below.
        const active = requestActiveTable === null ? null : requestActiveTable ?? buildManagementActiveView(state, messages, chronology.toolOccurrences.map(({ part }) => part.callID))
        // CP-ctx-058 A4 — ONE decision for this whole pass, resolved before the loop.
        //
        // Not per output: A4 requires that "one report and its component estimates use that same
        // decision", and the cache IS one report's component estimates. Resolving inside the loop
        // would also pay the decision cost once per cached output for an answer that cannot vary
        // within a single sync.
        const decision = resolveInformationalBasis(state)
        for (const { part, step: deliveryStep } of chronology.toolOccurrences) {
            if (!part.callID) continue

            // §13.5.3: Step protection bypassed during reset — recent content must be manageable
            const isProtectedByStep = isStepProtected(state, config, deliveryStep)

            const form = active?.get(part.callID)
            const existing = state.toolParameters.get(part.callID)
            if (existing) {
                if (state.icmPopulation) {
                    existing.parameters = part.state.input
                    existing.status = part.state.status
                    existing.error = part.state.status === "error" ? part.state.error : undefined
                    existing.step = deliveryStep
                }
                if (active) applyValuation(existing, valueOutput(decision, form, existing))
                continue
            }

            if (isProtectedByStep) {
                continue
            }

            // Valued AFTER the protection gate rather than before it. A step-protected output is
            // not cached at all, so the pre-A4 order counted a body whose result was then always
            // discarded — free under Claude-2 arithmetic, a real WASM crossing under a modern one.
            const valued = valueOutput(decision, form, undefined)
            state.toolParameters.set(part.callID, {
                tool: part.tool,
                parameters: part.state?.input ?? {},
                status: part.state.status as ToolStatus | undefined,
                error: part.state.status === "error" ? part.state.error : undefined,
                step: deliveryStep,
                tokenCount: valued.tokens,
                tokenBasisId: valued.basisId,
                tokenFormId: valued.formId,
            })
            logger.info(
                `Cached tool id: ${part.callID} (step ${deliveryStep}${valued.tokens !== undefined ? `, ~${valued.tokens} tokens` : ""})`,
            )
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
 * Re-value the whole cache against the post-management table.
 *
 * CP-ctx-058 A4 — one decision for the pass, and every entry reuses its cached amount unless its
 * basis or its presented form moved. Before A4 this recounted EVERY cached output on EVERY
 * transform: free enough under in-process Claude-2 arithmetic, but under a modern profile it is
 * up to `MAX_TOOL_CACHE_SIZE` crossings per step for amounts that overwhelmingly did not change.
 * The invalidation rule is what makes this a cache rather than a per-step recount.
 */
export function refreshToolCacheValuation(state: SessionState, active: ActiveRepresentationTable): void {
    const decision = resolveInformationalBasis(state)
    for (const [callId, entry] of state.toolParameters) {
        applyValuation(entry, valueOutput(decision, active.get(callId), entry))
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
