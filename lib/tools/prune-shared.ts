import type { ToolParameterEntry, WithParts, ManageOrigin, ManageOriginSource } from "../state"
import type { ManageToolContext } from "./types"
import { syncToolCache } from "../state/tool-cache"
import { PruneReason, sendPruneNotification } from "../ui/notification"
import { ensureSessionInitialized } from "../state"
import { getLastUserMessage } from "../shared-utils"
import { markPersistPending, saveSessionState } from "../state/persistence"
import { calculateTokensSaved, getCurrentParams } from "../token-utils"
import { getFilePathsFromParameters, isProtected } from "../protected-file-patterns"
import { formatTokenCount } from "../messages/inject"
import { resolveAuthoredKey, stageOperation } from "../state/staged-queue"
import { recomposeStagedPlan } from "../state/bind"
import { resolveQueueCurrencyIdentity } from "../messages/overflow-protection"
import {
    buildQueuedProjectionLines,
    formatInlineManagedTargets,
    formatQueuedCompressSubsumptionNotes,
    formatSupersessionNotes,
} from "./queue-result"
import { activeOutputFor, buildManagementActiveView } from "../messages/target-classification"
import {
    authorityReject,
    identityReject,
    matrixReject,
    protectedFileReject,
    userMessageReject,
} from "./manage-rejects"

// Shared logic for executing prune operations.
export async function executePruneOperation(
    ctx: ManageToolContext,
    // `messageID` widens the former `{ sessionID }` narrowing so the §2.14 authored key can
    // be resolved from the authoring message. The sole caller (prune.ts) passes the real
    // plugin `ToolContext`, where both fields are required.
    toolCtx: { sessionID: string; messageID: string },
    ids: string[],
    reason: PruneReason,
    toolName: string,
    distillation?: string[],
): Promise<string> {
    const { client, config, workingDirectory } = ctx
    const sessionId = toolCtx.sessionID
    // Session-scoped logger (DD-1/R1): prune-operation logs land in this session's
    // per-session daily file. Self-scoping here covers its only caller (the prune tool).
    const logger = ctx.logger.forSession(sessionId)
    const state = ctx.getState(sessionId)

    // Phase-based tool gating: management tools only during management phase
    if (!state.contextAwareness.managementPhaseActive) {
        throw new Error("Invalid ICM tool use; respect phase boundaries.")
    }

    // Assume failure until successful processing proves otherwise
    state.lastManagementSucceeded = false

    logger.info(`${toolName} tool invoked`)
    logger.info(JSON.stringify(reason ? { ids, reason } : { ids }))

    if (!ids || ids.length === 0) {
        logger.debug(`${toolName} tool called but ids is empty or undefined`)
        throw new Error(
            `No IDs provided. Check the <manageable-outputs> list for available compound refs to ${toolName.toLowerCase()}.`,
        )
    }

    const validRefs = ids.filter((id) => id && typeof id === "string" && id.trim() !== "")

    if (validRefs.length === 0) {
        logger.debug(`No valid compound refs provided for ${toolName}: ` + JSON.stringify(ids))
        throw new Error(`No valid compound refs provided. Format: ids: ["msg0005-01NFqK", ...]`)
    }

    // Fetch messages to calculate tokens and find current agent
    const messagesResponse = await client.session.messages({
        path: { id: sessionId },
    })
    const messages: WithParts[] = messagesResponse.data || messagesResponse

    await ensureSessionInitialized(state, sessionId, logger, messages)
    syncToolCache(state, config, logger, messages)

    const currentParams = getCurrentParams(state, messages, logger)

    const manageableIdMap = state.manageableIdMap

    const validCallIds: string[] = []
    // §4.15.6: reasons "accumulated per target rather than one batch verdict". The former
    // `skippedIds: string[]` could only ever produce a batch verdict, because by the time the
    // list was read every cause had been discarded — the loop below knew exactly which guard
    // fired and then threw that away. Carrying the reason with the ref is the whole change;
    // the batch remains a batch of EXECUTION, never of verdicts.
    const skipped: Array<{ ref: string; message: string }> = []
    const refsByCallID = new Map<string, string>()

    // §2.11/§2.13 — one materialization for the whole call (AM-7). Prune consulted neither
    // form nor status before this: it staged any ref that survived the authority guards, so a
    // nonterminal part, an absent occurrence, or an already-minimal one all queued silently.
    const activeView = buildManagementActiveView(
        state,
        messages,
        validRefs
            .map((ref) => manageableIdMap.get(ref))
            .filter((callId): callId is string => typeof callId === "string"),
    )

    // Validate and filter IDs — compound refs resolved via Map lookup
    for (const ref of validRefs) {
        const callId = manageableIdMap.get(ref)

        if (!callId) {
            logger.debug(
                `Rejecting ${toolName.toLowerCase()} request - compound ref not in map: ${ref}`,
            )
            skipped.push({ ref, message: identityReject(ref) })
            continue
        }

        const metadata = state.toolParameters.get(callId)

        // Validate that the callID still exists in cache
        // (manageableIdMap entries are pre-filtered, but defend against stale maps)
        if (!metadata) {
            logger.debug("Rejecting request - callID not in cache (stale manageableIdMap entry)", {
                ref,
                callId,
            })
            skipped.push({ ref, message: identityReject(ref) })
            continue
        }

        // Defense-in-depth: re-check protection even though manageableIdMap is pre-filtered
        // C1 fix: honor allPromoted (reset) and promotedCallIds (promotion)
        const allProtectedTools = config.tools.settings.protectedTools
        if (
            allProtectedTools.includes(metadata.tool) &&
            !state.allPromoted &&
            !state.promotedCallIds.has(callId)
        ) {
            logger.debug("Rejecting request - protected tool", {
                ref,
                callId,
                tool: metadata.tool,
            })
            skipped.push({ ref, message: authorityReject(ref) })
            continue
        }

        const filePaths = getFilePathsFromParameters(metadata.tool, metadata.parameters)
        if (isProtected(filePaths, config.protectedFilePatterns)) {
            logger.debug("Rejecting request - protected file path", {
                ref,
                callId,
                tool: metadata.tool,
                filePaths,
            })
            skipped.push({ ref, message: protectedFileReject(ref) })
            continue
        }

        // Protected user messages: skip tool outputs in user-role messages
        if (config.protectedUserMessages) {
            const containingMessage = messages.find((msg) =>
                (Array.isArray(msg.parts) ? msg.parts : []).some(
                    (part) => part.type === "tool" && part.callID === callId,
                ),
            )
            if (containingMessage && containingMessage.info.role === "user") {
                logger.debug("Rejecting request - tool output in protected user message", {
                    ref,
                    callId,
                    tool: metadata.tool,
                })
                skipped.push({ ref, message: userMessageReject(ref) })
                continue
            }
        }

        // §2.11 gate. `idempotent` is reported here rather than staged: queueing a prune of
        // an occurrence already in its minimal form would spend the agent's execution on a
        // no-op and report a planned reduction it cannot deliver.
        const active = activeOutputFor(activeView, callId)
        const rejection = matrixReject(ref, active, "prune")
        if (rejection !== null) {
            logger.debug("Rejecting request - matrix verdict", {
                ref,
                callId,
                variant: active.kind,
            })
            skipped.push({ ref, message: rejection })
            continue
        }

        validCallIds.push(callId)
        if (!refsByCallID.has(callId)) {
            refsByCallID.set(callId, ref)
        }
    }

    if (validCallIds.length === 0) {
        // Header borrowed from extract-distill's existing all-failed line with the tool name
        // swapped — the same restore-the-sibling move §4.15.6 uses for `hard-guarded`, rather
        // than a second shape for one situation. The per-ref reasons follow it verbatim.
        const errorMsg =
            skipped.length > 0
                ? [`${toolName} failed for all targets:`, ...skipped.map((s) => `Failed: ${s.message}`)].join(
                      "\n",
                  )
                : `No valid IDs provided to ${toolName.toLowerCase()}.`
        throw new Error(errorMsg)
    }

    // At least one ID validated — mark as successful
    state.lastManagementSucceeded = true

    const pruneToolIds: string[] = validCallIds
    const originMessageId = getLastUserMessage(messages)?.info.id || ""
    const originSource = toolName.toLowerCase() as ManageOriginSource
    const origins = new Map<string, ManageOrigin>()
    for (const id of pruneToolIds) {
        if (originMessageId) {
            origins.set(id, { source: originSource, originMessageId })
        }
    }

    const toolMetadata = new Map<string, ToolParameterEntry>()
    for (const id of pruneToolIds) {
        const toolParameters = state.toolParameters.get(id)
        if (toolParameters) {
            toolMetadata.set(id, toolParameters)
        } else {
            logger.debug("No metadata found for ID", { id })
        }
    }

    const tokensSaved = calculateTokensSaved(state, messages, pruneToolIds)
    const staged = stageOperation(state, {
        tool: "prune",
        callIDs: pruneToolIds,
        plannedDelta: tokensSaved,
        origins,
        // §2.14 authored position, captured at stage time (Strain-1: optional here,
        // required at bind). Null on an absent authoring message or 0/≥2 matching parts.
        authoredKey: resolveAuthoredKey(messages, toolCtx.messageID, "prune") ?? undefined,
    })
    // §5.3 row 1 — staging (and any supersession it performed) revises the plan.
    recomposeStagedPlan(state, messages, resolveQueueCurrencyIdentity(state, config, messages))
    logger.debug("Operation staged", {
        tool: "prune",
        seq: staged.operation.seq,
        targets: pruneToolIds.length,
        plannedTokens: tokensSaved,
        superseded: staged.superseded.length,
    })

    await sendPruneNotification(
        client,
        logger,
        config,
        state,
        sessionId,
        pruneToolIds,
        toolMetadata,
        tokensSaved,
        reason,
        currentParams,
        workingDirectory,
        distillation,
    )

    state.contextAwareness.lastManagementTimestamp = Date.now()

    const targetList = formatInlineManagedTargets(pruneToolIds, toolMetadata, workingDirectory)
    const resultLines = [
        `Queued prune for ${pruneToolIds.length} tool output(s): [${targetList}]`,
        `Planned reduction: ~${formatTokenCount(tokensSaved)}.`,
        ...buildQueuedProjectionLines(state, config),
        ...formatSupersessionNotes(staged.superseded, refsByCallID),
        ...formatQueuedCompressSubsumptionNotes(
            state,
            pruneToolIds.map((callID) => ({ ref: refsByCallID.get(callID) ?? callID, callID })),
            "prune",
        ),
    ]
    // The partial half of the same change. The former note named a count and then a bare ref
    // list under a guessed disjunction — "(invalid, protected, or missing metadata)" — the
    // exact hedge §4.15.6 rejects in `hard-guarded`: at the moment it was written the loop had
    // already resolved which cause fired for each ref, and the note discarded that to guess.
    for (const s of skipped) {
        resultLines.push(`Skipped: ${s.message}`)
    }

    const result = resultLines.join("\n")

    // Persist the staging mutation directly; staged records themselves are process-local and not
    // serialized. Awaited + checked (CP-038 §2.14 / DD-61 `required` half): `saveSessionState`
    // never rejects, so the former `.catch()` was dead code. Staging already applied in memory,
    // so a failed write must not fail the tool call — surface it and re-arm the coalesced flush.
    if (!(await saveSessionState(state, logger))) {
        logger.error("Failed to persist state", { sessionId: state.sessionId })
        markPersistPending(state, "prune-stage-save-failed")
    }

    return result
}
