/**
 * ICM Sweep command handler.
 * Removes tool outputs since the last user message, or the last N tools.
 *
 * Usage:
 *   /icm sweep        - Remove all tools since the previous user message
 *   /icm sweep 10     - Remove the last 10 tools
 */

import { buildManagementActiveView } from "../messages/target-classification"
import { configuredTool } from "../host/tool-binding"
import { activeManagedCallIds } from "../state/output-authority-candidate-render"
import { prepareSweepCandidateAtBoundary } from "../state/output-authority-sweep-candidate"
import { validateOutputAuthorityCandidateGraph } from "../state/output-authority-candidate-graph"
import { buildRawMessageIndex, classifyOperation } from "../messages/active-representation"
import type { Logger } from "../logger"
import type { SessionState, WithParts, ToolParameterEntry } from "../state"
import type { PluginConfig } from "../config"
import { sendIgnoredMessage } from "../ui/notification"
import { formatManagedItemsList } from "../ui/utils"
import { getCurrentParams, calculateToolTokenReductions } from "../token-utils"
import { buildToolIdList, isIcmTurnBoundaryMessage } from "../messages/utils"
import { markPersistPending, saveSessionState } from "../state/persistence"
import { recordAccumulationZeroing } from "../state/accumulation-zeroing"
import {
    armPostManagementBaseline,
    findLastAssistantMessage,
} from "../state/post-management-baseline"
import { isMessageOutsideModelView, getLastUserMessage, getDisplayCeiling } from "../shared-utils"
import { deriveCurrentCompressionSnapshot } from "../messages/apply-management"
import { getFilePathsFromParameters, isProtected } from "../protected-file-patterns"
import { syncToolCache } from "../state/tool-cache"
import { isStepProtected } from "../state/utils"
import { selectProviderReading } from "../messages/sync"
import {
    rekeyOrdinaryEpochState,
    prepareStatsForPositiveCredit,
    logOrdinaryEpochObservation,
} from "../state/ordinary-counter-epoch"
import {
    observeReadingCurrency,
    owningRequestMatchesReading,
    sameAcceptedReadingBinding,
} from "../state/reading-provenance"
import { setContextCount } from "../state/context-count"
import { recomposeStagedPlan } from "../state/bind"
import { resolveQueueCurrencyIdentity } from "../messages/overflow-protection"
import { prepareOrdinaryDependencies } from "../state/ordinary-accounting"
import { checkSession } from "../state/state"
import { isUnfinishedCompactionSummary } from "../state/compaction-timestamp"

export interface SweepCommandContext {
    client: any
    state: SessionState
    config: PluginConfig
    logger: Logger
    sessionId: string
    messages: WithParts[]
    args: string[]
    workingDirectory: string
}

interface SweepSkippedCounts {
    managed: number
    protectedTool: number
    protectedFile: number
    userMessage: number
    inoperable: number
    unknown: number
    inFlight: number
}

// CP-040 §4.1 — sweep's own turn boundary, routed to the explicit predicate rather than to a
// negated visibility test. This is a LOCAL selector: it does not go through
// `getLastUserMessage`, so routing it reaches none of the current-turn protection guards
// (`promote.ts` C-2, `compress.ts` C-4) that share the module-level selector. Sweep's targets
// stay tool-only; only the boundary it scans back from changes.
function findLastUserMessageIndex(messages: WithParts[]): number {
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (isIcmTurnBoundaryMessage(msg)) {
            return i
        }
    }

    return -1
}

function collectToolIdsAfterIndex(
    state: SessionState,
    messages: WithParts[],
    afterIndex: number,
    compressionOmittedMessageIds: ReadonlySet<string>,
): string[] {
    const toolIds: string[] = []

    for (let i = afterIndex + 1; i < messages.length; i++) {
        const msg = messages[i]
        if (isMessageOutsideModelView(state, msg, compressionOmittedMessageIds)) {
            continue
        }
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        if (parts.length > 0) {
            for (const part of parts) {
                if (part.type === "tool" && part.callID && part.tool) {
                    toolIds.push(part.callID)
                }
            }
        }
    }

    return toolIds
}

function formatNoUserMessage(): string {
    const lines: string[] = []

    lines.push("╭───────────────────────────────────────────────────────────╮")
    lines.push("│                      ICM Sweep                            │")
    lines.push("╰───────────────────────────────────────────────────────────╯")
    lines.push("")
    lines.push("Nothing swept: no user message found.")

    return lines.join("\n")
}

function appendSkippedSummary(lines: string[], skipped: SweepSkippedCounts): void {
    const skippedParts = [
        skipped.managed > 0 ? `${skipped.managed} already managed` : "",
        skipped.protectedTool > 0 ? `${skipped.protectedTool} protected tool(s)` : "",
        skipped.protectedFile > 0 ? `${skipped.protectedFile} protected file path(s)` : "",
        skipped.userMessage > 0 ? `${skipped.userMessage} in user message(s)` : "",
        skipped.inoperable > 0 ? `${skipped.inoperable} inoperable` : "",
        skipped.unknown > 0 ? `${skipped.unknown} unknown (recent or uncached)` : "",
        skipped.inFlight > 0 ? `${skipped.inFlight} in the running step` : "",
    ].filter((part) => part !== "")
    if (skippedParts.length > 0) {
        lines.push(`(skipped: ${skippedParts.join(", ")})`)
    }
    if (skipped.unknown > 0) {
        lines.push(
            "Unknown outputs are skipped rather than swept: their metadata is not cached yet (within step protection) or was evicted, so their protection could not be checked.",
        )
    }
    if (skipped.inoperable > 0) {
        lines.push("Inoperable outputs have no manageable body or are not terminal; sweep leaves them unchanged.")
    }
}

export function formatSweepMessage(
    toolCount: number,
    tokensSaved: number,
    mode: "since-user" | "last-n",
    toolIds: string[],
    toolMetadata: Map<string, ToolParameterEntry>,
    workingDirectory?: string,
    skipped: SweepSkippedCounts = {
        managed: 0,
        protectedTool: 0,
        protectedFile: 0,
        userMessage: 0,
        inoperable: 0,
        unknown: 0,
        inFlight: 0,
    },
): string {
    const lines: string[] = []

    lines.push("╭───────────────────────────────────────────────────────────╮")
    lines.push("│                      ICM Sweep                            │")
    lines.push("╰───────────────────────────────────────────────────────────╯")
    lines.push("")

    if (toolCount === 0) {
        if (mode === "since-user") {
            lines.push("No tools found since the previous user message.")
        } else {
            lines.push(`No tools found to sweep.`)
        }
    } else {
        if (mode === "since-user") {
            lines.push(`Swept ${toolCount} tool(s) since the previous user message.`)
        } else {
            lines.push(`Swept the last ${toolCount} tool(s).`)
        }
        lines.push(`Tokens managed: ~${tokensSaved.toLocaleString()}`)
    }

    appendSkippedSummary(lines, skipped)

    if (toolCount > 0) {
        lines.push("")
        const itemLines = formatManagedItemsList(toolIds, toolMetadata, workingDirectory)
        lines.push(...itemLines)
    }

    return lines.join("\n")
}

/** The detached candidate both entries build: graph, stats and awareness are copied, so nothing
 * reaches live state before the candidate is durable. */
export function detachSweepState(live: SessionState): SessionState {
    const state = { ...live, outputAuthority: structuredClone(live.outputAuthority),
        stats: { ...live.stats }, contextAwareness: { ...live.contextAwareness } }
    // CP-ctx-053/054 integration: this isolated candidate executes ordinary body arithmetic
    // (`calculateToolTokenReductions` below, in the selected currency since L6b). The registry is
    // deliberately non-enumerable, so the spread above cannot carry it; copy the process capability
    // explicitly, just as the restore projection does. It remains absent from persistence and
    // structural comparisons.
    Object.defineProperty(state, "ordinaryCounters", {
        value: live.ordinaryCounters,
        writable: true,
        configurable: true,
        enumerable: false,
    })
    return state
}

export type SweepSelection =
    | { kind: "report"; message: string; skipped?: SweepSkippedCounts }
    | {
          kind: "selected"
          mode: "since-user" | "last-n"
          newToolIds: string[]
          skipped: SweepSkippedCounts
          compression: ReturnType<typeof deriveCurrentCompressionSnapshot>
          active: ReturnType<typeof buildManagementActiveView>
      }

export async function handleSweepCommand(ctx: SweepCommandContext): Promise<void> {
    const { client, config, logger, sessionId, args, workingDirectory } = ctx
    const response = await client.session.messages({ path: { id: sessionId } })
    const messages: WithParts[] = response.data
    if (!Array.isArray(messages)) throw new Error("Sweep refused: fresh raw messages unavailable")
    // CP-ctx-068 R3 step 4 — process a completed compaction on the state sweep was GIVEN, before
    // the detached candidate, its views and its eligibility are built. Sweep's save point is the
    // raw tail, so without this an older-style sweep run after a new compaction and before any
    // model request would save the pre-compaction state together with marks dated after the
    // summary — a mixed state restore would read as processed. Every return below, the no-target
    // one and each refusal included, therefore also processes the compaction.
    await checkSession(ctx.state, logger, messages)
    const state = detachSweepState(ctx.state)

    // CP-ctx-058 L1b-ii — SWEEP INGRESS. `handleSweepCommand` is async, but everything from
    // `syncToolCache` below is synchronous, and sweep is the one ingress that can be a session's
    // FIRST actual use — reaching counting through neither `updateContextUsage` nor
    // `preflightOverflowAccounting`. Prepare what the DETACHED clone names: it carries the epoch
    // copied above, and the registry is process-shared, so the work is not repeated per sweep.
    // F-E — the detached clone's reading is prepared too: sweep can be a session's FIRST actual
    // use, so a self-qualified or class-proxy selection from the raw reading has had no earlier
    // ingress to prepare it.
    await prepareOrdinaryDependencies(state, selectProviderReading(messages))
    const params = getCurrentParams(state, messages, logger)
    const selection = selectSweepTargets(state, config, logger, messages, args)
    if (selection.kind === "report") {
        await sendIgnoredMessage(client, sessionId, selection.message, params, logger)
        return
    }
    const { mode, newToolIds, skipped } = selection
    const selected = selectProviderReading(messages)
    const currency = selected ? observeReadingCurrency(state, messages, selected) : null
    const identity = currency?.identity
    const owner = findLastAssistantMessage(messages)
    const latestUser = getLastUserMessage(messages)
    const userAfterOwner =
        latestUser &&
        owner &&
        (latestUser.info.time.created > owner.info.time.created ||
            (latestUser.info.time.created === owner.info.time.created &&
                latestUser.info.id > owner.info.id))
    // CP-ctx-068 Sweep admission. When the owner IS the selected reading, both owner checks run
    // against the binding and epoch sweep is about to install, not the saved one. Under R1 an
    // unrecorded resumed reading carries the inferred API model, and the saved binding names an
    // OLDER message, so `hasKnownOwningRequestMismatch` would refuse a sweep the running process
    // admits. A shallow projection: the owner checks read only the binding, the epoch, the
    // session ID and the (shared) request-observation map. Explicit execute's guards unchanged.
    const ownerAuthority =
        currency && owner && selected && owner.info.id === selected.info.id
            ? {
                  ...state,
                  acceptedReadingBinding: currency.binding,
                  ordinaryCounterEpoch: currency.epoch,
              }
            : state
    if (
        !selected ||
        !currency ||
        !identity ||
        !owner ||
        // A new request can be admitted before its processor/params exists. The older
        // completed assistant is not the owner of that request, even if its observation survives.
        userAfterOwner ||
        // Sweep can precede params, unlike an invoking tool. Without forward evidence a
        // newer unmeasured anchor could later become exact and invalidate this in-response apply.
        (!state.ordinaryRequestObservations.has(owner.info.id) &&
            owner.info.id !== selected.info.id) ||
        !owningRequestMatchesReading(ownerAuthority, owner.info.id, owner, identity)
    ) {
        await sendIgnoredMessage(
            client,
            sessionId,
            "Nothing swept: the current request has no accepted provider reading in the same ordinary counter epoch.",
            params,
            logger,
        )
        logger.info("Sweep command declined during ordinary model mismatch")
        return
    }
    // CP-ctx-068 — refuse while a compaction is still RUNNING, before anything is installed or
    // saved. OpenCode stores the summary before the compaction request runs, and a command's
    // plugin hook is not held behind that request, so a commit on the unfinished summary would
    // save the pre-compaction state with a mark dated after the summary — which restore would read
    // as processed (closure C4-M1). The boundary is the newest message (the after-part commit's
    // message); the owner is the newest assistant, so the refusal still holds once this command's
    // own ignored line has become the newest message. A finished summary was processed by the
    // `checkSession` above; a failed one (`error`) is no compaction; a crash-left one stops
    // blocking once a newer assistant exists.
    if (
        isUnfinishedCompactionSummary(messages.at(-1)) ||
        isUnfinishedCompactionSummary(owner)
    ) {
        await sendIgnoredMessage(
            client,
            sessionId,
            "Nothing swept: a compaction is in progress; run /icm sweep again when it finishes.",
            params,
            logger,
        )
        logger.info("Sweep command declined during unfinished compaction")
        return
    }

    const { epoch: nextEpoch, relation, preserveLegacyBaseline } = currency
    const previousEpoch = state.ordinaryCounterEpoch
    if (relation === "refinement" && previousEpoch !== null) {
        rekeyOrdinaryEpochState(state, previousEpoch, nextEpoch)
    } else {
        state.ordinaryCounterEpoch = nextEpoch
    }
    state.ordinaryReadingIdentity = identity
    const bindingChanged = !sameAcceptedReadingBinding(
        state.acceptedReadingBinding,
        currency.binding,
    )
    state.acceptedReadingBinding = currency.binding
    if (relation === "transition" || (relation === "unestablished" && !preserveLegacyBaseline)) {
        const tokens = selected.info.tokens
        const rawCount =
            (tokens?.input ?? 0) +
            (tokens?.cache?.read ?? 0) +
            (tokens?.cache?.write ?? 0) +
            (tokens?.output ?? 0)
        const displayCeiling = getDisplayCeiling(state)
        setContextCount(state, {
            count: rawCount,
            usagePct: displayCeiling > 0 ? Math.round((rawCount / displayCeiling) * 100) : 0,
            provenance: "measured",
            // R1 — the producer is a genuine provider measurement on sweep's detached state, so it
            // establishes its own lineage. Never carry here: sweep can run as a session's FIRST
            // use, and inheriting whatever a previous step left would attribute this reading's
            // number to a producer that had no part in it.
            basis: { kind: "establish" },
        })
        state.contextAwareness.postManagementBaseline = null
        state.postManagementBaselineNeedsValidation = false
        state.contextAwareness.overflowReasoningCarry = tokens?.reasoning ?? 0
        state.accumulationCounter = 0
        state.accumulationAnchor = rawCount
        state.accumulationNeedsDerive = false
        state.accumulationAnchorNeedsReset = false
        recordAccumulationZeroing(state, "currency-transition")
    } else if (relation === "unestablished") {
        // Matching legacy baselines remain valid, but their accumulation anchor has no proved
        // epoch. Preserve the held estimate and arm a clean-reading capture exactly as ordinary
        // reconciliation does; the sweep below may then replace the baseline atomically.
        state.postManagementBaselineNeedsValidation = false
        state.accumulationCounter = 0
        state.accumulationAnchor = undefined
        state.accumulationNeedsDerive = false
        state.accumulationAnchorNeedsReset = true
        recordAccumulationZeroing(state, "currency-transition")
    } else if (state.contextAwareness.lastTokenCount === null) {
        // CP-ctx-068 Sweep count. `same`/`refinement` with no count yet - a cold `/icm` state
        // with no restored hold, which before R1 was `unestablished` and seeded itself. Set the
        // count from the selected reading as the establish branch does, WITHOUT touching the
        // accumulation fields (R2's restored anchor and pending rebuild stay as restored), so
        // the post-sweep hold below arms.
        const tokens = selected.info.tokens
        const rawCount =
            (tokens?.input ?? 0) +
            (tokens?.cache?.read ?? 0) +
            (tokens?.cache?.write ?? 0) +
            (tokens?.output ?? 0)
        const displayCeiling = getDisplayCeiling(state)
        setContextCount(state, {
            count: rawCount,
            usagePct: displayCeiling > 0 ? Math.round((rawCount / displayCeiling) * 100) : 0,
            provenance: "measured",
            basis: { kind: "establish" },
        })
    }
    if (relation !== "same" || bindingChanged) {
        markPersistPending(state, `ordinary-counter-epoch-${relation}`)
    }
    if (relation !== "same") {
        recomposeStagedPlan(
            state,
            messages,
            resolveQueueCurrencyIdentity(state, config, messages),
        )
    }
    logOrdinaryEpochObservation(logger, {
        source: "sweep",
        relation,
        requestMismatch: false,
        identity,
        counterEpoch: nextEpoch,
    })

    const { tokensSaved, toolMetadata } = creditSweepCandidate(state, messages, selection, logger)

    // Arm the sticky post-management baseline (CP-ICM-sticky-baseline-accounting). Sweep is a
    // separate handler that writes no post-op estimate today, so it self-arms via the same
    // helper (the shared tool path does NOT cover it). The existing save below already sits
    // after this block → atomic (§2.5/§2.6). Display ceiling (limit.input || contextLimit)
    // matches updateContextUsage and the three tool sites — NOT raw contextLimit — so the
    // post-management % cannot flip denominators vs a clean step.
    const lastTokens = state.contextAwareness.lastTokenCount
    const ctxLimit = state.modelContextLimit
    if (lastTokens !== null && ctxLimit && ctxLimit > 0) {
        const approxNewTokens = Math.max(0, lastTokens - tokensSaved)
        const approxNewPct = Math.round((approxNewTokens / getDisplayCeiling(state)) * 100)
        // CP-ctx-058 L6b — the second base and its "Sweep has no legacy-path base" throw are gone
        // with `currentLegacyPathCount`. `lastTokens - tokensSaved` above is the base, in the one
        // selected currency, from the same certified valuation pass that produced `tokensSaved`.
        armPostManagementBaseline(state, messages, approxNewTokens, approxNewPct)
    }

    // Persist state. Awaited + checked (CP-038 §2.14 / DD-61 `required` half): sweep is a
    // durable-candidate class mutation, and `saveSessionState` never rejects, so the former
    // `.catch()` was dead code that let a failed write diverge from disk permanently.
    if (!(await saveSessionState(state, logger, messages))) {
        logger.error("Failed to persist state after sweep", { sessionId: state.sessionId })
        throw new Error("Sweep candidate could not be persisted; nothing applied")
    }
    Object.assign(ctx.state, state)

    const message = formatSweepMessage(
        newToolIds.length,
        tokensSaved,
        mode,
        newToolIds,
        toolMetadata,
        workingDirectory,
        skipped,
    )
    await sendIgnoredMessage(client, sessionId, message, params, logger)

    logger.info("Sweep command completed", {
        toolsSwept: newToolIds.length,
        tokensSaved,
        skipped,
        mode,
        tools: Array.from(toolMetadata.entries()).map(([id, entry]) => ({
            id,
            tool: entry.tool,
        })),
    })
}

/** Selection and protection, shared by the v1 handler and the native v2 sweep. A `report`
 * result is v1's own no-target text; nothing is mutated except the detached tool cache. */
export function selectSweepTargets(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
    args: string[],
    inFlight?: (callID: string) => boolean,
): SweepSelection {
    const compression = deriveCurrentCompressionSnapshot(state, messages)
    const compressionOmittedMessageIds = compression.view.omittedMessageIds
    const active = buildManagementActiveView(state, messages,
        compression.raw.orderedToolCallIds, undefined, compression)
    syncToolCache(state, config, logger, messages, compressionOmittedMessageIds, active)
    const protectedTools = config.commands.protectedTools

    // Parse optional numeric argument
    const numArg = args[0] ? parseInt(args[0], 10) : null
    const isLastNMode = numArg !== null && !isNaN(numArg) && numArg > 0

    let toolIdsToSweep: string[]
    let mode: "since-user" | "last-n"

    if (isLastNMode) {
        // Mode: Sweep last N tools
        mode = "last-n"
        const allToolIds = buildToolIdList(state, messages, logger, compressionOmittedMessageIds)
        const startIndex = Math.max(0, allToolIds.length - numArg!)
        toolIdsToSweep = allToolIds.slice(startIndex)
        logger.info(`Sweep command: last ${numArg} mode, found ${toolIdsToSweep.length} tools`)
    } else {
        // Mode: Sweep since last user message
        mode = "since-user"
        const lastUserMsgIndex = findLastUserMessageIndex(messages)

        if (lastUserMsgIndex === -1) {
            // No user message found - show message and return
            logger.info("Sweep command: no user message found")
            return { kind: "report", message: formatNoUserMessage() }
        } else {
            toolIdsToSweep = collectToolIdsAfterIndex(
                state,
                messages,
                lastUserMsgIndex,
                compressionOmittedMessageIds,
            )
            logger.info(
                `Sweep command: found last user at index ${lastUserMsgIndex}, sweeping ${toolIdsToSweep.length} tools`,
            )
        }
    }

    const userMessageToolIds = new Set<string>()
    if (config.protectedUserMessages) {
        for (const message of messages) {
            if (message.info.role !== "user") continue
            const parts = Array.isArray(message.parts) ? message.parts : []
            for (const part of parts) {
                if (part.type === "tool" && part.callID) userMessageToolIds.add(part.callID)
            }
        }
    }

    const skipped: SweepSkippedCounts = {
        managed: 0,
        protectedTool: 0,
        protectedFile: 0,
        userMessage: 0,
        inoperable: 0,
        unknown: 0,
        inFlight: 0,
    }
    const newToolIds: string[] = []
    const managed = activeManagedCallIds(active)
    // Supplying currentStep asks the shared predicate only whether the governing hold is active
    // (including reset lift); cache admission already decided each occurrence's chronology.
    const missingMetadataNeedsFailClosed =
        protectedTools.length > 0 ||
        config.protectedFilePatterns.length > 0 ||
        isStepProtected(state, config, state.currentStep)

    // Classify each candidate exactly once. Cache admission carries the governing step-hold
    // decision: a recent output has no entry until the hold expires (or reset lifts it).
    for (const id of toolIdsToSweep) {
        if (managed.has(id)) {
            skipped.managed++
            continue
        }
        // CP-ctx-074 R-40 (v2 only): Core binds an operator commit to its newest durable row, so a
        // running step's outputs are left out and reported rather than refusing the whole batch.
        if (inFlight?.(id)) {
            skipped.inFlight++
            continue
        }
        const entry = state.toolParameters.get(id)
        if (entry && configuredTool(protectedTools, entry.tool)) {
            logger.debug(`Sweep: skipping protected tool ${entry.tool} (${id})`)
            skipped.protectedTool++
            continue
        }
        const filePaths = entry ? getFilePathsFromParameters(entry.tool, entry.parameters) : []
        if (entry && isProtected(filePaths, config.protectedFilePatterns)) {
            logger.debug(`Sweep: skipping protected file path(s) ${filePaths.join(", ")} (${id})`)
            skipped.protectedFile++
            continue
        }
        if (userMessageToolIds.has(id)) {
            logger.debug(`Sweep: skipping tool output in user message (${id})`)
            skipped.userMessage++
            continue
        }
        const form = active.get(id)
        if (form && classifyOperation(form, "prune").kind === "reject") {
            skipped.inoperable++
            continue
        }
        if (!form || (!entry && missingMetadataNeedsFailClosed)) {
            logger.debug(`Sweep: skipping output with unknown metadata (${id})`)
            skipped.unknown++
            continue
        }
        newToolIds.push(id)
    }

    if (newToolIds.length === 0) {
        logger.info("Sweep command: no new tools to sweep", { skipped })
        return {
            kind: "report",
            message: formatSweepMessage(0, 0, mode, [], new Map(), undefined, skipped),
            skipped,
        }
    }
    return { kind: "selected", mode, newToolIds, skipped, compression, active }
}

/** Value and author the selected sweep on the DETACHED candidate: one certified valuation pass,
 * the after-part revisions, v1's graph validation and the positive credit. */
export function creditSweepCandidate(
    state: SessionState,
    messages: WithParts[],
    selection: Extract<SweepSelection, { kind: "selected" }>,
    logger: Logger,
): { tokensSaved: number; toolMetadata: Map<string, ToolParameterEntry> } {
    const { newToolIds, compression, active } = selection
    const compressionOmittedMessageIds = compression.view.omittedMessageIds
    // Count every target in both BODY currencies before any representation/stat mutation.
    // The certified before-view is handed over (CP-ctx-054): one snapshot per invocation, so the
    // valued body is the same population the manageable list and active stats were built from.
    const reductions = calculateToolTokenReductions(
        state,
        messages,
        newToolIds,
        compressionOmittedMessageIds,
        { compression, active },
    )
    const tokensSaved = Object.values(reductions).reduce((sum, value) => sum + value, 0)

    // Add to manage list and record origins
    const originMessageId = getLastUserMessage(messages)?.info.id || ""
    const prepared = prepareSweepCandidateAtBoundary(() => messages, newToolIds)
    if (prepared.status === "refused") throw new Error(`Sweep refused: ${prepared.reason}`)

    // `tokensSaved` is already computed above from the SAME certified before-view, so
    // CP-ctx-054's separate `calculateTokensSaved` call is not repeated here: one valuation pass,
    // and since L6b retired the twin, one currency.
    for (const [id, revision] of prepared.revisions) {
        const stream = state.outputAuthority.outputs.revisions[id]
        if (stream) stream.revisions.push(revision)
        else state.outputAuthority.outputs.revisions[id] = { renderFrom: 0, revisions: [revision] }
    }
    validateOutputAuthorityCandidateGraph(state.outputAuthority, buildRawMessageIndex(messages), { rawMode: "historical" })
    logger.debug("Sweep boundary captured", { boundary: prepared.boundary, lastUserOriginMessageId: originMessageId })
    // Credit the selected path — since L6b there is no sibling count to distinguish it from.
    prepareStatsForPositiveCredit(state, tokensSaved)
    state.stats.manageTokenCounter += tokensSaved
    state.stats.totalManageTokens += state.stats.manageTokenCounter
    state.stats.manageTokenCounter = 0

    // Collect metadata for logging
    const toolMetadata: Map<string, ToolParameterEntry> = new Map()
    for (const id of newToolIds) {
        const entry = state.toolParameters.get(id)
        if (entry) {
            toolMetadata.set(id, entry)
        }
    }
    return { tokensSaved, toolMetadata }
}
