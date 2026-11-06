import type {
    ToolParameterEntry,
    WithParts,
    ManageOrigin,
    ManageOriginSource,
    PrunedBlockTarget,
    SessionState,
    CompressSummary,
} from "../state"
import type { SupersededTarget } from "../state/staged-queue"
import { blockGrantKey, isBlockRef, parseBlockRef } from "../messages/utils"
import type { ManageToolContext } from "./types"
import { syncToolCache } from "../state/tool-cache"
import { deriveCurrentCompressionSnapshot } from "../messages/apply-management"
import { PruneReason, sendPruneNotification } from "../ui/notification"
import { ensureSessionInitialized } from "../state"
import { getLastUserMessage } from "../shared-utils"
import { markPersistPending, saveSessionState } from "../state/persistence"
import { calculateToolTokenReductions, getCurrentParams } from "../token-utils"
import { countBody, selectedBodyCounter } from "../state/ordinary-accounting"
import { getFilePathsFromParameters, isProtected } from "../protected-file-patterns"
import { formatSignedTopologyTokens } from "../messages/topology-surface"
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
import {
    activeOutputFor,
    buildAsyncRegionContext,
    buildManagementActiveView,
    exposedRegionForMessage,
    materializeRegionRef,
} from "../messages/target-classification"
import type { AsyncRegionContext } from "../messages/target-classification"
import { parseMessageRef } from "../ref-grammar"
import {
    authorityReject,
    identityReject,
    matrixReject,
    protectedFileReject,
    regionAuthorityReject,
    regionAbsenceReject,
    regionMatrixReject,
    scaleMismatchReject,
    stepHeldReject,
    userMessageReject,
} from "./manage-rejects"
import { isStepHeldToolRef } from "../messages/step-hold"
import { stepChronology } from "../state/utils"
import { parseCompoundRef, regionGrantKey } from "../messages/utils"
import { bodyToolLane, createToolOutputRefResolver } from "../messages/tool-output-ref-resolution"
import { REMOVED_TOOL_OUTPUT_REPLACEMENT } from "../messages/active-representation"
import type { StagedRegionTarget } from "../state/types"
import { asyncRegionTargets } from "./queue-result"
import {
    compressedBlocksProtected,
    reRefinementGrantRequired,
    type ManagedContentProtection,
} from "../messages/body-protected"

// Shared logic for executing prune operations.
export async function executePruneOperation(
    ctx: ManageToolContext,
    // `messageID` widens the former `{ sessionID }` narrowing so the §2.14 authored key can
    // be resolved from the authoring message. The sole caller (prune.ts) reads the real plugin
    // context's undeclared runtime `callID` once and threads it separately as `invokingCallId`,
    // so this deliberately narrowed shape stays honest.
    toolCtx: { sessionID: string; messageID: string },
    ids: string[],
    reason: PruneReason,
    toolName: string,
    distillation?: string[],
    invokingCallId?: string,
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
            `No IDs provided.`,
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
    const policyView = await ctx.readPolicyView?.(sessionId)
    const messagesResponse = policyView?.rawMessages ?? await client.session.messages({ path: { id: sessionId } })
    const messages: WithParts[] = messagesResponse.data || messagesResponse

    if (!policyView) await ensureSessionInitialized(state, sessionId, logger, messages)
    const compression = deriveCurrentCompressionSnapshot(state, messages)
    const compressionOmittedMessageIds = compression.view.omittedMessageIds
    // Cache valuation already covers the raw tool population. Share that same table with
    // body resolution instead of replaying/materializing the requested subset again.
    const activeView = buildManagementActiveView(state, messages, compression.raw.orderedToolCallIds, undefined, compression)
    if (!policyView) syncToolCache(state, config, logger, messages, compressionOmittedMessageIds, activeView)

    // CP-033 §4.5 — the block domain has its own resolution, its own guards and its own result
    // line. It is NOT folded into the loop below: that loop resolves through `manageableIdMap`
    // and `state.toolParameters`, neither of which a block has an entry in, and every guard it
    // applies (protected tool, protected file path, protected user message, the §2.11 matrix)
    // is a fact about a tool output. Reusing it would mean disabling all of them.
    if (blockRefs.length > 0) {
        const result = await stageBlockPrune(ctx, toolCtx, blockRefs, toolName, messages, compression.view.activeBlocks, invokingCallId)
        policyView?.retainQueueBasis?.()
        return result
    }

    // CP-040 §3.5.2 — REGION REFS SPLIT OUT HERE, INSIDE the body-tool path rather than beside
    // it. This is deliberately NOT the block domain's shape: `§4.5` makes one prune call all
    // block refs or none, but one call MAY carry ordinary compound refs and region refs
    // together, because both are body operations on occurrences in the same conversation and
    // forcing the agent to split them would buy nothing.
    //
    // LOOKUP BEFORE KIND (CP-ctx-061 §3.1): a minted CallID fragment can be region-shaped
    // (`a6_311`, `task_result`), so a ref takes the region lane only when its message holds no
    // matching synchronous output. Grammar never settles membership either: an unmatched
    // `msg0042-foo_bar` is region-SHAPED and routes here, then earns `region-not-exposed` from the
    // classifier's own answer rather than from a hardcoded tag list (§3.4). Output refs keep every
    // admission, protection and form check in the loop below.
    const refResolver = createToolOutputRefResolver({
        messageIdsByRef: state.messageRefs.byRef,
        raw: compression.raw,
    })
    const lanes = new Map(outputRefs.map((ref) => [ref, bodyToolLane(refResolver, ref)] as const))
    const regionRefs = outputRefs.filter((ref) => lanes.get(ref) === "region")
    const toolRefs = outputRefs.filter((ref) => lanes.get(ref) !== "region")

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

    // Built at most ONCE per call and only on demand — by a region ref, or by a bare message ref
    // that needs a sharpened rejection. An ordinary tool-output prune pays nothing for it.
    let regionContext: AsyncRegionContext | null = null
    const regionContextFor = (): AsyncRegionContext =>
        (regionContext ??= buildAsyncRegionContext(state, messages, undefined, compression))

    // CP-ctx-066 P6(b) — does a ref that missed the map, or whose output missed the tool cache,
    // name an output still inside the step hold? The chronology is walked lazily, at most once
    // per call, and only when such a miss occurs.
    let holdChronology: ReturnType<typeof stepChronology> | undefined
    const refIsStepHeld = (ref: string, callID?: string): boolean =>
        isStepHeldToolRef({
            state,
            config,
            compression,
            chronology: () =>
                (holdChronology ??= stepChronology(state, messages, compressionOmittedMessageIds, {
                    includeToolParts: true,
                })),
            ref,
            callID,
        })

    // Validate and filter IDs — compound refs resolved via Map lookup
    for (const ref of toolRefs) {
        // More than one output answers this fragment; no admission binding may choose between
        // them (`bodyToolLane`).
        if (lanes.get(ref) === "ambiguous") {
            skipped.push({ ref, message: identityReject(ref) })
            continue
        }
        // §3.2's SCALE-MISMATCH cause. A bare `msgNNNN` is not a missing tool output, and the
        // generic identity cause below would name no reachable target for a form that cannot
        // carry one. That is the misdirection shape the wave-end audit repaired. What it did
        // wrong is structural and one keystroke from correct, so the cause says so.
        if (parseMessageRef(ref) !== null) {
            const rawId = state.messageRefs.byRef.get(ref)
            skipped.push({
                ref,
                message: scaleMismatchReject(
                    ref,
                    toolName,
                    exposedRegionForMessage(regionContextFor(), rawId) ?? undefined,
                ),
            })
            continue
        }

        const callId = manageableIdMap.get(ref)

        if (!callId) {
            logger.debug(
                `Rejecting ${toolName.toLowerCase()} request - compound ref not in map: ${ref}`,
            )
            // CP-ctx-066 P6(b): an output inside the step hold is absent from the map because the
            // tool cache has not admitted it yet, so the refusal names the hold rather than
            // denying the output exists.
            skipped.push({
                ref,
                message: refIsStepHeld(ref) ? stepHeldReject(ref) : identityReject(ref),
            })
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
            skipped.push({
                ref,
                message: refIsStepHeld(ref, callId) ? stepHeldReject(ref) : identityReject(ref),
            })
            continue
        }

        // Defense-in-depth: re-check protection even though manageableIdMap is pre-filtered
        // C1 fix: honor allPromoted (reset) and promotedCallIds (promotion)
        const allProtectedTools = config.tools.settings.protectedTools
        if (
            configuredTool(allProtectedTools, metadata.tool) &&
            !state.allPromoted &&
            !state.promotedCallIds.has(callId)
        ) {
            logger.debug("Rejecting request - protected tool", {
                ref,
                callId,
                tool: metadata.tool,
            })
            skipped.push({
                ref,
                message: authorityReject(
                    ref,
                    config.contextAwareness.promotion.enabled,
                    configuredTool(config.tools.compress.protectedTools, metadata.tool),
                ),
            })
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
        // CP-ctx-067 Part A review S1 — the re-refinement relation, asked of the form this target
        // has NOW. Map admission asked it once, of the form at admission; an address minted for a
        // raw output survives an in-phase application that distills it, so without this check a
        // prune of the distillation needed no grant. Same relation, grant and refusal as the
        // region path and the tool-name check above; `allPromoted` is the reset's all-promoted
        // state.
        if (
            reRefinementGrantRequired(active, config) &&
            !state.allPromoted &&
            !state.promotedCallIds.has(callId)
        ) {
            logger.debug("Rejecting request - ungranted re-refinement", { ref, callId })
            skipped.push({
                ref,
                message: authorityReject(
                    ref,
                    config.contextAwareness.promotion.enabled,
                    configuredTool(config.tools.compress.protectedTools, metadata.tool),
                ),
            })
            continue
        }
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

    // CP-040 §3.5.2 — the region half of the same call, resolved against its own domain. Runs
    // AFTER the tool-output loop so that `skipped` accumulates in one collection and the
    // all-failed check below sees the whole call rather than either half of it.
    const regions =
        regionRefs.length === 0
            ? []
            : resolveRegionPruneTargets(
                  state,
                  regionContextFor(),
                  regionRefs,
                  skipped,
                  logger,
                  semanticToolInList(config.tools.settings.protectedTools, "task"),
                  config.contextAwareness.promotion.enabled,
                  semanticToolInList(config.tools.compress.protectedTools, "task"),
                  config,
              )

    if (validCallIds.length === 0 && regions.length === 0) {
        // Header borrowed from extract-distill's existing all-failed line with the tool name
        // swapped — the same restore-the-sibling move §4.15.6 uses for `hard-guarded`, rather
        // than a second shape for one situation. The per-ref reasons follow it verbatim.
        const errorMsg =
            skipped.length > 0
                ? [
                      `${toolName} failed for all targets:`,
                      ...skipped.map((s) => `Failed: ${s.message}`),
                  ].join("\n")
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

    // §2.14 authored position, captured at stage time (Strain-1: optional here; `compileQueue`
    // requires it at record production only when this intent is counted). Null on an absent
    // authoring message or when the applicable identifier-aware or name-only scan has 0/≥2
    // candidates. Resolved ONCE and shared by both records: it describes the AUTHORING act —
    // this prune tool call — not the target, and one call authoring several records is already
    // the norm (a multi-target extract-distill stages one record per target under one authored key).
    const authoredKey =
        resolveAuthoredKey(messages, toolCtx.messageID, "prune", invokingCallId) ?? undefined

    // CP-040 §3.5.2 — TWO RECORDS, NOT ONE MIXED RECORD. The payloads are
    // presence-discriminated precisely so neither is assignable to the other, so a mixed call
    // stages one record per domain. Each then reaches every consumer already knowing which kind
    // it holds, instead of every consumer asking.
    const superseded: SupersededTarget[] = []
    let tokensSaved = 0
    let regionPlanned = 0

    if (pruneToolIds.length > 0) {
        const targetMasses: Record<string, { ordinary: number; framing: number; added: number }> =
            Object.create(null)
        const targetDeltas = calculateToolTokenReductions(
            state,
            messages,
            pruneToolIds,
            compressionOmittedMessageIds,
            { compression, active: activeView },
            targetMasses,
        )
        tokensSaved = Object.values(targetDeltas).reduce((sum, value) => sum + value, 0)
        // CP-ctx-065: an empty execute can close the phase during pre-commit awaits.
        if (!state.contextAwareness.managementPhaseActive) {
            throw new Error("Invalid ICM tool use; respect phase boundaries.")
        }
        const staged = stageOperation(state, {
            tool: "prune",
            targetDeltas,
            targetMasses,
            callIDs: pruneToolIds,
            plannedDelta: tokensSaved,
            origins,
            authoredKey,
        })
        superseded.push(...staged.superseded)
        logger.debug("Operation staged", {
            tool: "prune",
            seq: staged.operation.seq,
            targets: pruneToolIds.length,
            plannedTokens: tokensSaved,
            superseded: staged.superseded.length,
        })
    }

    if (regions.length > 0) {
        // Derived from the carried per-target pair rather than measured separately, so the
        // operation's total and its members can never disagree — and so partial supersession
        // recomputes it correctly (`removeSupersededRegion`).
        regionPlanned = regions.reduce(
            (sum, target) => sum + (target.beforeTokens - target.afterTokens),
            0,
        )
        if (!state.contextAwareness.managementPhaseActive) {
            throw new Error("Invalid ICM tool use; respect phase boundaries.")
        }
        const stagedRegions = stageOperation(state, {
            tool: "prune",
            regions,
            plannedDelta: regionPlanned,
            // A region has no callID and `ManageOrigin` is keyed by one. Empty rather than
            // fabricated — the same ruling the block prune records.
            origins: new Map(),
            authoredKey,
        })
        superseded.push(...stagedRegions.superseded)
        logger.debug("Operation staged", {
            tool: "prune",
            seq: stagedRegions.operation.seq,
            targets: regions.length,
            plannedTokens: regionPlanned,
            superseded: stagedRegions.superseded.length,
        })
    }

    // §5.3 row 1 — staging (and any supersession it performed) revises the plan. Recomposed ONCE
    // after both records are staged, never per record: the plan is a property of the whole
    // queue, and recomposing between them would price an intermediate state that never renders.
    policyView?.retainQueueBasis?.()
    recomposeStagedPlan(state, messages, resolveQueueCurrencyIdentity(state, config, messages))

    // Skipped for a region-only call, and that is a determination rather than an omission —
    // the same one `stageBlockPrune` records. `sendPruneNotification` reports tool outputs
    // through `toolMetadata`, a region has no entry there, and its own guard returns false on an
    // empty target list. The tool's return — which the agent actually reads — carries the
    // outcome for both domains.
    if (pruneToolIds.length > 0) {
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
    }

    state.contextAwareness.lastManagementTimestamp = Date.now()

    const targets = [...toolOutputTargets(pruneToolIds), ...asyncRegionTargets(regions)]
    const targetList = formatInlineManagedTargets(targets, toolMetadata, workingDirectory)
    const resultLines = [
        `Queued prune for ${targets.length} target(s): [${targetList}]`,
        `Planned reduction: ~${formatSignedTopologyTokens(tokensSaved + regionPlanned)}.`,
        ...buildQueuedProjectionLines(state, config, messages),
        ...formatSupersessionNotes(superseded, refsByCallID),
        // CP-040 §3.5.2 — the region arm carried here too. The predecessor relay located this
        // omission only in `distill.ts`, but the root cause is shared — region successes were
        // never routed into the result helpers — and it reaches this caller identically: a
        // staged region prune inside a compress range that folds its callback said nothing.
        ...formatQueuedCompressSubsumptionNotes(
            state,
            pruneToolIds.map((callID) => ({ ref: refsByCallID.get(callID) ?? callID, callID })),
            "prune",
            regions.map((target) => ({
                ref: target.ref,
                parentMessageId: target.parentMessageId,
            })),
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
    if (!policyView && !(await saveSessionState(state, logger, messages))) {
        logger.error("Failed to persist state", { sessionId: state.sessionId })
        markPersistPending(state, "prune-stage-save-failed")
    }

    return result
}

/**
 * CP-040 §3.5.5 — resolve one prune call's region refs to staged targets.
 *
 * Mirrors the tool-output loop's guard ORDER deliberately: identity → authority → matrix. The
 * sibling checks protection before asking §2.11 whether the form permits the operation, and the
 * reason is the same here — a protected region's form is none of the agent's business until the
 * grant exists, and reporting "already a stub" for something it may not touch would leak the
 * occurrence's state past an authority boundary.
 *
 * Appends to the CALLER'S `skipped` collection rather than returning its own, so the all-failed
 * check and the result's `Skipped:` lines see one call rather than two halves of one.
 */
function resolveRegionPruneTargets(
    state: SessionState,
    // AM-7: ONE context for the whole call, never a per-target rescan — and now shared with the
    // scale-mismatch branch above, so a mixed call builds it once. It is assembled from the
    // array the caller obtained from `client.session.messages`, a storage read, which is what
    // makes the addressability gate inside it real rather than vacuous (see
    // `membershipFromPersistedMessages`).
    context: AsyncRegionContext,
    regionRefs: string[],
    skipped: Array<{ ref: string; message: string }>,
    logger: {
        debug: (msg: string, meta?: unknown) => void
        error: (msg: string, meta?: unknown) => void
    },
    taskBodyProtected: boolean,
    promotionEnabled: boolean,
    taskCompressAnchored: boolean,
    protection: ManagedContentProtection,
): StagedRegionTarget[] {
    const targets: StagedRegionTarget[] = []

    for (const ref of regionRefs) {
        const parsed = parseCompoundRef(ref)
        const messageRef = parsed?.messageRef ?? ref
        const rawMessageId = parsed ? state.messageRefs.byRef.get(parsed.messageRef) : undefined

        const resolved = materializeRegionRef(
            context,
            ref,
            rawMessageId,
            state.manage.regionEvidence,
        )
        if (!resolved) {
            // Not region-shaped after all — a grammar answer, so the generic cause is the honest
            // one. Unreachable from here (the caller dispatched on the same predicate) and kept
            // because `materializeRegionRef` is total and this is its other arm.
            skipped.push({ ref, message: identityReject(ref) })
            continue
        }

        const { resolution, active, integrityMismatch } = resolved
        if (resolution.kind === "absent") {
            skipped.push({
                ref,
                message: regionAbsenceReject(
                    ref,
                    resolution.reason,
                    resolution.detail,
                    resolution.exposedRegion,
                ),
            })
            continue
        }

        const { target } = resolution

        const grantKey = regionGrantKey(target.parentMessageId, target.partId, target.region)
        const granted = state.allPromoted || state.promotedCallIds.has(grantKey)
        // Raw body authority is S-governed; preserve authority-before-form disclosure while S holds.
        if (taskBodyProtected && !granted) {
            skipped.push({
                ref,
                message: regionAuthorityReject(
                    ref,
                    messageRef,
                    promotionEnabled,
                    taskCompressAnchored,
                ),
            })
            continue
        }
        // Integrity is disclosed AFTER S, never before it. The verdict was computed at
        // materialization, but telling an ungranted S-protected target that its stored record is
        // contradicted would disclose a fact about its representation that the gate above exists
        // to withhold. Detecting and disclosing are separate acts, which is why the verdict rides
        // the result rather than being folded into `resolution.kind` upstream. S=0 or a granted
        // target reaches this refusal before the independent journal-body grant response below.
        if (integrityMismatch) {
            skipped.push({ ref, message: regionAbsenceReject(ref, "integrity-mismatch") })
            continue
        }
        // Re-pruning an active distillation requires the re-refinement grant under every S state —
        // while `protectedDistilledOutputs` is on (CP-ctx-067 Part A); off, only S above refuses.
        if (reRefinementGrantRequired(active, protection) && !granted) {
            skipped.push({
                ref,
                message: regionAuthorityReject(
                    ref,
                    messageRef,
                    promotionEnabled,
                    taskCompressAnchored,
                ),
            })
            continue
        }

        const rejection = regionMatrixReject(ref, active, "prune")
        if (rejection !== null) {
            skipped.push({ ref, message: rejection })
            continue
        }

        if (active.kind !== "raw" && active.kind !== "journal-body") {
            // Unreachable by construction: `classifyAsyncRegionOperation` reports `supported`
            // only for those two forms, and both carry `canonicalPartText`. Narrowed rather than
            // asserted so the token pair below has no null case to swallow — a `?? ""` here
            // would compute a confident, wrong saving.
            logger.error("Region matrix reported supported for a form with no part text", {
                ref,
                kind: active.kind,
            })
            skipped.push({ ref, message: `${ref}: could not be resolved to a live region.` })
            continue
        }

        // A repeat within THIS call is not an error — `normalizeDraft` deduplicates by key
        // anyway — but it must not be counted twice in the planned reduction.
        if (targets.some((existing) => existing.regionKey === resolution.key)) continue

        // COMPLETE-PART before/after (§3.5.3). Not the body in isolation: the prefix and suffix
        // stay, so the tokenizer boundaries at each end are part of the real delta, and pricing
        // the interior alone would over-report the saving.
        const counter = selectedBodyCounter(state)
        const before = countBody(counter, active.canonicalPartText)
        const after = countBody(
            counter,
            resolution.prefix + REMOVED_TOOL_OUTPUT_REPLACEMENT + resolution.suffix,
        )
        targets.push({
            regionKey: resolution.key,
            parentMessageId: target.parentMessageId,
            partId: target.partId,
            region: target.region,
            ref,
            beforeTokens: before,
            afterTokens: after,
        })
    }

    return targets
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
    activeBlocks: ReadonlyMap<number, CompressSummary>,
    invokingCallId?: string,
): Promise<string> {
    const { config } = ctx
    const sessionId = toolCtx.sessionID
    const logger = ctx.logger.forSession(sessionId)
    const state = ctx.getState(sessionId)

    const blocks: PrunedBlockTarget[] = []
    const skipped: Array<{ ref: string; message: string }> = []
    let plannedTokens = 0
    const counter = selectedBodyCounter(state)

    for (const ref of blockRefs) {
        const blockId = parseBlockRef(ref)
        if (blockId === null) {
            // Reachable despite `isBlockRef` having selected this ref: `parseBlockRef`'s
            // safe-integer guard rejects `b99999999999999999999`, which passes the shape test.
            skipped.push({ ref, message: `${ref}: not a usable block ID.` })
            continue
        }

        // One certifying snapshot for the whole batch: current survival AND suppression,
        // shared with compress/promote, not the queue's potentially empty or stale scratch.
        const summary = activeBlocks.get(blockId)
        if (!summary) {
            skipped.push({ ref, message: `${ref}: no active compressed block with that ID.` })
            continue
        }

        // The ONE grant (CP-038 RA-1). `allPromoted` needs no branch and gets none: it already
        // means every promotable occurrence is promoted, so a block enters its reach by becoming
        // promotable rather than by a carve-out. CP-ctx-067 Part A: the grant is consulted only
        // while `protectedCompressedBlocks` is on; off, a block is pruned directly.
        if (
            compressedBlocksProtected(config) &&
            !state.allPromoted &&
            !state.promotedCallIds.has(blockGrantKey(blockId))
        ) {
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

        const tokens = countBody(counter, [summary.summary])
        blocks.push({ blockId, anchorMessageId: summary.anchorMessageId, tokens })
        plannedTokens += tokens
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

    if (!state.contextAwareness.managementPhaseActive) {
        throw new Error("Invalid ICM tool use; respect phase boundaries.")
    }
    const staged = stageOperation(state, {
        tool: "prune",
        blocks,
        plannedDelta: plannedTokens,
        // A block has no callID, and `ManageOrigin` is keyed by one. Empty rather than
        // fabricated: origins record where a TOOL OUTPUT's management came from.
        origins: new Map(),
        authoredKey:
            resolveAuthoredKey(messages, toolCtx.messageID, "prune", invokingCallId) ?? undefined,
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
        `Planned reduction: ~${formatSignedTopologyTokens(plannedTokens)}.`,
        ...buildQueuedProjectionLines(state, config, messages),
    ]
    for (const entry of skipped) {
        resultLines.push(`Skipped: ${entry.message}`)
    }

    const result = resultLines.join("\n")

    if (!ctx.readPolicyView && !(await saveSessionState(state, logger, messages))) {
        logger.error("Failed to persist state", { sessionId: state.sessionId })
        markPersistPending(state, "prune-stage-save-failed")
    }

    return result
}
import { configuredTool, semanticToolInList } from "../host/tool-binding"
