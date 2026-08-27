import type {
    ToolParameterEntry,
    WithParts,
    ManageOrigin,
    ManageOriginSource,
    PrunedBlockTarget,
} from "../state"
import { blockGrantKey, isBlockRef, parseBlockRef } from "../messages/utils"
import { estimateTokensBatch } from "../token-utils"
import type { ManageToolContext } from "./types"
import { syncToolCache } from "../state/tool-cache"
import { PruneReason, sendPruneNotification } from "../ui/notification"
import { ensureSessionInitialized } from "../state"
import { getLastUserMessage } from "../shared-utils"
import { markPersistPending, saveSessionState } from "../state/persistence"
import { calculateTokensSaved, getCurrentParams } from "../token-utils"
import { getFilePathsFromParameters, isProtected } from "../protected-file-patterns"
import { formatTokenCount } from "../messages/inject"
import { isBlockPrune, resolveAuthoredKey, stageOperation } from "../state/staged-queue"
import { recomposeStagedPlan } from "../state/bind"
import { resolveQueueCurrencyIdentity } from "../messages/overflow-protection"
import {
    buildQueuedProjectionLines,
    formatInlineManagedTargets,
    formatQueuedCompressSubsumptionNotes,
    formatSupersessionNotes,
    toolOutputTargets,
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

    // CP-033 §4.5 — ONE PRUNE CALL IS DOMAIN-HOMOGENEOUS: all tool refs or all block refs.
    //
    // Rejected BEFORE staging, with guidance to stage separate operations; the queue still
    // applies atomically, so nothing is lost by splitting. This keeps tool-prune behavior pure
    // and avoids one overloaded application branch — a mixed operation would have to carry both
    // payloads and every consumer would have to ask which half it was looking at.
    //
    // Note what this guard does and does NOT claim. It separates block IDs from everything
    // else. It is not a statement that everything on the non-block side resolves.
    //
    // A callback region ref (`msg0042-task_result`) is compound-SHAPED, so it lands on the
    // non-block side and then fails the `manageableIdMap` lookup below — that map is
    // callID-valued and an async callback region has no callID. Rev 16 makes a region a SIBLING
    // occurrence domain with its own resolution path; it must never be handed a synthesized
    // callID so it can ride this one. An earlier revision of this note asserted the opposite —
    // that a region ref "resolves through the same path, so it sits on the tool side" — and
    // would have sent lanes B1/B2 building precisely that. The reject a region ref earns is
    // authored once in `manage-rejects.ts`, not here.
    const blockRefs = validRefs.filter((ref) => isBlockRef(ref))
    const outputRefs = validRefs.filter((ref) => !isBlockRef(ref))
    if (blockRefs.length > 0 && outputRefs.length > 0) {
        logger.debug(`Rejecting mixed-domain ${toolName.toLowerCase()}`, { blockRefs, outputRefs })
        throw new Error(
            `${toolName} failed: one call targets either tool outputs or compressed blocks, not both. ` +
                `Received ${outputRefs.length} compound ref(s) and ${blockRefs.length} block ID(s). ` +
                `Stage them as separate operations — the queue still applies as one transformation. ` +
                `No changes applied.`,
        )
    }

    // Fetch messages to calculate tokens and find current agent
    const messagesResponse = await client.session.messages({
        path: { id: sessionId },
    })
    const messages: WithParts[] = messagesResponse.data || messagesResponse

    await ensureSessionInitialized(state, sessionId, logger, messages)
    syncToolCache(state, config, logger, messages)

    // CP-033 §4.5 — the block domain has its own resolution, its own guards and its own result
    // line. It is NOT folded into the loop below: that loop resolves through `manageableIdMap`
    // and `state.toolParameters`, neither of which a block has an entry in, and every guard it
    // applies (protected tool, protected file path, protected user message, the §2.11 matrix)
    // is a fact about a tool output. Reusing it would mean disabling all of them.
    if (blockRefs.length > 0) {
        return await stageBlockPrune(ctx, toolCtx, blockRefs, toolName, messages)
    }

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

    const targets = toolOutputTargets(pruneToolIds)
    const targetList = formatInlineManagedTargets(targets, toolMetadata, workingDirectory)
    const resultLines = [
        `Queued prune for ${targets.length} target(s): [${targetList}]`,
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

/**
 * CP-033 §4.5 — stage a `prune bN`.
 *
 * Reached only for a domain-homogeneous block call (the caller rejects a mixed one before any
 * staging). Per-target reasons are accumulated exactly as the tool-output path does: the batch
 * is a batch of EXECUTION, never of verdicts, so a ref that fails names the guard that stopped
 * it rather than joining a guessed disjunction.
 *
 * NO TOOL-OUTPUT NOTIFICATION IS SENT, and that is a determination rather than an omission.
 * `sendPruneNotification` reports tool outputs through `toolMetadata`, returns `false` on an
 * empty target list by its own guard, and a block has no metadata entry to render. Inventing a
 * block-flavored notification variant is scope beyond this CP's enumerated surfaces; the tool's
 * own return — which the agent actually reads — carries the outcome.
 */
async function stageBlockPrune(
    ctx: ManageToolContext,
    toolCtx: { sessionID: string; messageID: string },
    blockRefs: string[],
    toolName: string,
    messages: WithParts[],
): Promise<string> {
    const { config } = ctx
    const sessionId = toolCtx.sessionID
    const logger = ctx.logger.forSession(sessionId)
    const state = ctx.getState(sessionId)

    const blocks: PrunedBlockTarget[] = []
    const skipped: Array<{ ref: string; message: string }> = []
    let plannedTokens = 0

    for (const ref of blockRefs) {
        const blockId = parseBlockRef(ref)
        if (blockId === null) {
            // Reachable despite `isBlockRef` having selected this ref: `parseBlockRef`'s
            // safe-integer guard rejects `b99999999999999999999`, which passes the shape test.
            skipped.push({ ref, message: `${ref}: not a usable block ID.` })
            continue
        }

        // Resolved against `compressSummaries` — the SAME source `promote bN` grants from and
        // `buildSearchContext` builds `summaryByBlockId` from. Matching that source is the
        // property that matters: a block this removes is precisely a block the agent could
        // promote and compress could name. Resolving against the derived replay view instead
        // would be more authoritative in the abstract and less correct in effect.
        const summary = (state.compressSummaries || []).find((s) => s.blockId === blockId)
        if (!summary) {
            skipped.push({ ref, message: `${ref}: no active compressed block with that ID.` })
            continue
        }

        // The ONE grant (CP-038 RA-1). `allPromoted` needs no branch and gets none: it already
        // means every promotable occurrence is promoted, so a block enters its reach by becoming
        // promotable rather than by a carve-out.
        if (!state.allPromoted && !state.promotedCallIds.has(blockGrantKey(blockId))) {
            skipped.push({
                ref,
                message: `${ref}: not eligible for management. Make it eligible with \`icm-cmd promote ${ref}\`.`,
            })
            continue
        }

        // Already targeted by a queued operation. Checked HERE rather than left to supersession,
        // because a block prune contributes no primary target (`primaryTargetsFor`) so
        // last-write-wins cannot see it — and silently redefining what a queued destructive
        // operation removes is the wrong default regardless. Two records consuming one producer
        // is also a CJ-4.4 graph defect, which would otherwise surface at bind, far from cause.
        const stagedCompress = state.stagedOps.find(
            (op) => op.tool === "compress" && op.consumedBlockIds.includes(blockId),
        )
        if (stagedCompress) {
            skipped.push({
                ref,
                message: `${ref}: already targeted by a queued compress operation. Execute the queue first, or run \`icm-cmd queue-clear compress\` and re-queue.`,
            })
            continue
        }
        const stagedPrune = state.stagedOps.find(
            (op) => isBlockPrune(op) && op.blocks.some((block) => block.blockId === blockId),
        )
        if (stagedPrune) {
            skipped.push({
                ref,
                message: `${ref}: already targeted by a queued prune operation. Run \`icm-cmd queue-clear prune\` and re-queue to change it.`,
            })
            continue
        }

        // A repeat within THIS call is not an error — `normalizeDraft` would deduplicate it
        // anyway — but it must not be counted twice in the planned reduction.
        if (blocks.some((block) => block.blockId === blockId)) {
            continue
        }

        blocks.push({ blockId, anchorMessageId: summary.anchorMessageId })
        plannedTokens += estimateTokensBatch([summary.summary])
    }

    if (blocks.length === 0) {
        throw new Error(
            [
                `${toolName} failed for all targets:`,
                ...skipped.map((entry) => `Failed: ${entry.message}`),
            ].join("\n"),
        )
    }

    // At least one block validated — mark as successful (the caller set this false on entry).
    state.lastManagementSucceeded = true

    const staged = stageOperation(state, {
        tool: "prune",
        blocks,
        plannedDelta: plannedTokens,
        // A block has no callID, and `ManageOrigin` is keyed by one. Empty rather than
        // fabricated: origins record where a TOOL OUTPUT's management came from.
        origins: new Map(),
        authoredKey: resolveAuthoredKey(messages, toolCtx.messageID, "prune") ?? undefined,
    })
    recomposeStagedPlan(state, messages, resolveQueueCurrencyIdentity(state, config, messages))
    logger.debug("Operation staged", {
        tool: "prune",
        seq: staged.operation.seq,
        targets: blocks.length,
        plannedTokens,
        superseded: staged.superseded.length,
    })

    state.contextAwareness.lastManagementTimestamp = Date.now()

    const targets = blocks.map((block) => ({ kind: "block" as const, blockId: block.blockId }))
    const targetList = formatInlineManagedTargets(targets, new Map(), ctx.workingDirectory)
    const resultLines = [
        `Queued prune for ${targets.length} target(s): [${targetList}]`,
        `Planned reduction: ~${formatTokenCount(plannedTokens)}.`,
        ...buildQueuedProjectionLines(state, config),
    ]
    for (const entry of skipped) {
        resultLines.push(`Skipped: ${entry.message}`)
    }

    const result = resultLines.join("\n")

    if (!(await saveSessionState(state, logger))) {
        logger.error("Failed to persist state", { sessionId: state.sessionId })
        markPersistPending(state, "prune-stage-save-failed")
    }

    return result
}
