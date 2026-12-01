import { tool } from "../host/tool"
import { configuredTool, semanticToolInList } from "../host/tool-binding"
import type { CompressToolArgs, BoundaryReference } from "./compress-utils"
import type { ManageToolContext } from "./types"
import type {
    ActiveRepresentationTable,
    CanonicalToolPart,
    CompressSummary,
    RawMessageIndex,
    SessionState,
    WithParts,
} from "../state"
import type { PluginConfig } from "../config"
import { loadPrompt } from "../prompts"
import { getCurrentParams } from "../token-utils"
import { formatSignedTopologyTokens } from "../messages/topology-surface"
import { isKeptMessageCurrent, isMessageOutsideModelView, isReplayExcluded, withoutDroppedReasoning } from "../shared-utils"
import { buildRawMessageIndex, deriveAppliedCallIndex } from "../messages/active-representation"
import { candidateCommitSurvival } from "../state/output-authority-candidate-render"
import { computeOrderedPartIdsFingerprint } from "../state/fingerprints"
import {
    getInstructionBeingExecuted,
    isMessageRef,
    isProtectedUserMessage,
    messageGrantKey,
    parseBlockRef,
    blockGrantKey,
    regionGrantKey,
} from "../messages/utils"
import { createToolOutputRefResolver } from "../messages/tool-output-ref-resolution"
import { classifyAsyncCallbacks, isClassifiedAsyncCallback } from "../messages/async-task-return"
import { sendCompressNotification } from "../ui/notification"
import { PHASE_GATE_REFUSAL } from "./manage-rejects"
import { missingContentHint, missingSummaryHint, whenMissing } from "./argument-hints"
import { parseBoundaryId } from "../boundary-refs"
import {
    applyManagement,
    deriveCurrentCompressionSnapshot,
} from "../messages/apply-management"
import { policyReadSnapshot } from "../state/current-compression"
import { Logger } from "../logger"
import type { MeasureMessageTokens } from "../state/staged-queue"
import { isStepProtected } from "../state/utils"
import { getFilePathsFromParameters, isProtected } from "../protected-file-patterns"
import { activeOrdinaryCounter, countBody, selectedBodyCounter } from "../state/ordinary-accounting"
import { isSummaryCompaction } from "../host/v2/source"
import type { OrdinaryBodyCounter } from "../accounting/ordinary-body-counter"
import { replaysEncrypted, replayedReasoning, reasoningAmountTokens, selectReplayedRequestModel } from "../messages/replayed-reasoning"
import type { ReplayedReasoning, ReplayedRequestModel } from "../messages/replayed-reasoning"
import { omitsReasoningCredit, resolveRemovalRoute } from "../messages/reasoning-credit"
import {
    invocationCallId,
    isBlockPrune,
    isRegionExtractDistill,
    isRegionPrune,
    resolveAuthoredKey,
    stageOperation,
} from "../state/staged-queue"
import { recomposeStagedPlan } from "../state/bind"
import {
    extractOverflowPresentedToolContent,
    resolveQueueCurrencyIdentity,
    resolveStepOverflowCounter,
} from "../messages/overflow-protection"
import {
    assertNoStaleQueuedCompressPreserve,
    buildQueuedProjectionLines,
    formatCompressCompositionNotes,
    validateNoStagedCompressOverlap,
    valueCompressStagingSiblings,
    CompressStagingValuationError,
} from "./queue-result"
// CP-ctx-054 Addendum 1 Rev3, Lane 3 §3.7.2/§3.3 — same acyclic direction as every other
// `lib/state/*`/`lib/messages/*` import in this file.
import { buildOutputAuthorityEvidence } from "../state/output-authority-evidence"
import { compressedBlocksProtected } from "../messages/body-protected"
import {
    addCompressedBlockHeader,
    buildSearchContext,
    HiddenOnlyIntervalError,
    RangeResolutionFaultError,
    injectBlockPlaceholders,
    parseBlockPlaceholders,
    resolveAnchorMessageId,
    resolveBoundaryIds,
    resolveRange,
    validateCompressArgs,
    validateSummaryPlaceholders,
    authoredBodyWithoutPlaceholders,
} from "./compress-utils"

const PLACEHOLDER_BLOCK_ID_FOR_STAGED_TOKEN_ESTIMATE = 999999

const COMPRESS_TOOL_DESCRIPTION = loadPrompt("compress-tool-spec")

/**
 * CP-ctx-063 C4 — ONE refusal must write exactly ONE physical log line.
 *
 * `Logger.formatData` interpolates string values verbatim (`logger.ts:169-170`) and `write`
 * composes a single record terminated by one newline (`:206`). A C3 multi-arm refusal message
 * carries embedded newlines BY DESIGN, so passing it raw turns one event into four physical
 * lines — three of them orphaned continuations with no timestamp, level or component prefix.
 * That corrupts line-oriented reading of the daily log, which is the one thing C4 was admitted
 * to provide: this class cannot be counted from the operator log at all without it.
 *
 * Escaped HERE rather than in the logger. The general logging contract belongs to the successor
 * observability CP, and changing the shared formatter would widen this CP's blast radius across
 * every call site in the plugin.
 *
 * ESCAPED, NOT COLLAPSED. The two-character `\n` is lossless and reversible, so a reader can
 * reconstruct the exact multi-arm message and the markers themselves disclose the arm structure.
 * Truncation would hide the very clauses the measurement needs.
 */
function toSingleLogLine(value: string): string {
    return value
        .replace(/\r\n|\r|\n/g, "\\n")
        .replace(
            /[\u0000-\u001f\u007f]/g,
            (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`,
        )
}

/**
 * The canonical ref for a boundary argument, FOR LOGGING ONLY.
 *
 * `parseBoundaryId` trims before resolving (`boundary-refs.ts`), so an argument ICM legitimately
 * accepts can still carry surrounding whitespace — including newlines. Logging the raw argument
 * therefore gives a model-authored value a second route to inject physical lines. Both
 * boundaries have already resolved by the time C4 runs, so the canonical form is always
 * available here; the fallback sanitizes rather than trusting.
 */
function boundaryRefForLog(raw: string): string {
    return parseBoundaryId(raw)?.ref ?? toSingleLogLine(raw)
}

export function createCompressTool(ctx: ManageToolContext): ReturnType<typeof tool> {
    // CP-ctx-090 C6: the refusal hints name the applied-call display only where it is on.
    const display = ctx.config?.tools?.settings?.appliedCallPlaceholders !== false
    return tool({
        description: COMPRESS_TOOL_DESCRIPTION,
        args: {
            topic: tool.schema
                .string()
                .describe("Short label (3-5 words) for display - e.g., 'Auth System Exploration'"),
            content: tool.schema
                .object({
                    startId: tool.schema
                        .string()
                        .describe(
                            "Start of the inclusive range: a current msgNNNN or bN ref. Message IDs are stable within a session.",
                        ),
                    endId: tool.schema
                        .string()
                        .describe(
                            "Last message or block in the range, at or after startId. Equal message IDs define a single-message range.",
                        ),
                    summary: tool.schema
                        .string({ error: whenMissing(missingSummaryHint(display)) })
                        .describe(
                            "Replacement synthesis for the range's eligible content, per **Summary quality**; carries any block in the range whose (bN) ends a line. Every block in the range must be carried or named in `replace`.",
                        ),
                }, { error: whenMissing(missingContentHint(display)) }),
            preserve: tool.schema
                .array(tool.schema.string())
                .optional()
                .describe(
                    "Refs within the range to retain; each must resolve to a message still in the conversation. A message ref keeps the whole message, and is how a Task callback is kept; a synchronous tool-output compound ref keeps that output as an anchor (see **Anchors**).",
                ),
            replace: tool.schema
                .array(tool.schema.string())
                .optional()
                .describe(
                    "Eligible block IDs in the range to replace with authored text rather than carry unchanged.",
                ),
        },
        async execute(args, toolCtx) {
            const { client } = ctx
            const sessionId = toolCtx.sessionID
            // Session-scoped logger (DD-1/R1): tool-execution logs land in this
            // session's per-session daily file.
            const logger = ctx.logger.forSession(sessionId)
            const state = ctx.getState(sessionId)

            // Phase-based tool gating: management tools only during management phase
            if (!state.contextAwareness.managementPhaseActive) {
                throw new Error(PHASE_GATE_REFUSAL)
            }

            // Assume failure until successful processing proves otherwise
            // (mirrors prune-shared.ts pattern)
            state.lastManagementSucceeded = false

            try {
                // 1. Parse + validate args
                const compressArgs = args as CompressToolArgs
                validateCompressArgs(compressArgs)

                // 2. Read raw messages through the records bridge's fresh policy view
                const policyView = await ctx.readPolicyView(sessionId)
                const rawMessages = policyView.rawMessages

            // Core's policy view supplies refs. Standalone kernel fixtures seed their own
            // refs before invocation; compress never allocates or rebuilds host labels.

            // CP-ctx-054 §4.6 — delivery chronology is absolute over the full current raw
            // transcript, before either range boundary narrows the operation. The policy view
            // supplies it, walked over the prepared population (`host/v2/policy-view.ts`), and
            // `state.currentStep` remains the comparison clock every body/list/promotion consumer
            // reads.
            const compressionSnapshotForStage = policyReadSnapshot(state, rawMessages, policyView.snapshot)
            const compressionOmittedMessageIds = compressionSnapshotForStage.view.omittedMessageIds
            const absoluteChronology = policyView.chronology
            // Classify once against the same full raw snapshot. Callback delivery age is
            // message-granular by design; synchronous outputs use the chronology's distinct
            // mid-message part index below.
            const asyncClassifications = classifyAsyncCallbacks(rawMessages)

            // 4. Build search context
            const searchContext = buildSearchContext(state, rawMessages, compressionSnapshotForStage)

            // 5. Resolve boundary IDs. CP-ctx-082 C1: an endpoint naming a stored-only row (such
            // as an ICM receipt) resolves to the first boundary-admitted row inward of it, within
            // the named interval; `normalized` records each such side and is empty in the
            // ordinary case.
            // Both C1 log lines end with this invocation's own message and call IDs, so the field
            // analyzer joins each line to its stored call exactly: the host can stamp a tool's
            // start after ICM logs, so timing cannot pair them (CP-ctx-082 §3). A runtime without
            // a call ID omits the field rather than guessing one.
            const invocation = { messageID: toolCtx.messageID, callID: invocationCallId(toolCtx) }
            let boundaries: ReturnType<typeof resolveBoundaryIds>
            try {
                boundaries = resolveBoundaryIds(
                    searchContext,
                    state,
                    compressArgs.content.startId,
                    compressArgs.content.endId,
                )
            } catch (error) {
                if (error instanceof HiddenOnlyIntervalError) {
                    logger.info("Compress refused - hidden-only interval", {
                        start: error.startRef,
                        end: error.endRef,
                        ...invocation,
                    })
                }
                throw error
            }
            const { startReference, endReference, normalized } = boundaries
            // One line per normalized endpoint; the field analyzer counts calls and endpoints
            // separately (CP-ctx-082 §3).
            for (const normalization of normalized) {
                logger.info("Compress boundary normalized past stored-only rows", {
                    side: normalization.side,
                    named: normalization.named,
                    used: normalization.used,
                    skipped: normalization.skipped,
                    ...invocation,
                })
            }

            // 6. Resolve range
            const range = resolveRange(searchContext, startReference, endReference)

            // CP-ctx-061 §3.2 item 1 — ONE raw index for the whole call, established here rather
            // than after the preserve block, because preserve resolution is now its first
            // consumer. Building a second index for the resolver would let two snapshots of one
            // conversation disagree about which message holds which output.
            const rawIndexForStageGuards = compressionSnapshotForStage.raw
            const indexedMessage = (id: string): WithParts | undefined => {
                const index = rawIndexForStageGuards.messageIndexById.get(id)
                return index === undefined ? undefined : rawMessages[index]
            }

            // 7. ICM: Filter tool messages protected in the compress relation from the range.
            // `tools.settings.protectedTools` independently governs the body tools, while
            // `commands.protectedTools` governs sweep. The default compress list is [] (CP-ctx-067
            // Part A), which makes every tool name ordinary for this relation.
            const protectedTools = ctx.config.tools.compress.protectedTools
            const protectedToolIds = new Set<string>()
            const manageableToolIds: string[] = []

            // Resolve preserve refs to their current identities (§5.5 — retained beside the summary)
            //
            // CP-ctx-061 §3.2 — IDENTITY RESOLVED IN THE COMPRESSION DOMAIN. `preserve` asks
            // whether a named output should SURVIVE this message-range replacement;
            // `manageableIdMap` answers whether a BODY tool may alter an output's interior.
            // Reading the second as the first made every body-protected output — visible, in
            // range, and explicitly NOT compress-protected — unpreservable, while the error said
            // it was "not found in range". Compress now consults neither the map nor any
            // protection list here; preserving an output grants no body authority and mints no
            // promotion grant.
            //
            // CP-040 §4.4/§4.6 survives unchanged in what the two selector forms MEAN: a
            // tool-output COMPOUND ref keeps that output with its message's reasoning and text,
            // while the message's OTHER tool outputs remain compress candidates unless
            // independently protected or preserved (CP-ctx-047 Block 11); a MESSAGE ref keeps
            // every part of that message, which is what retains a promoted callback whose Task
            // hold the grant has released. A callback REGION still exists below the scale compress
            // operates at — but its SPELLING never decides, because a minted CallID fragment can
            // be region-shaped (`task_result`, `task_r`) and name a real synchronous output.
            //
            // BOTH forms prove the same two things about their PARENT first: inside the selected
            // range, and still in the model's view. Only then does a compound target enumerate
            // siblings.
            const preserveCallIds = new Set<string>()
            const preserveMessageIds = new Set<string>()
            // R-68/Q-AF: As addresses the summary field, not the physical keeper.
            const coreKeptMessageIds = new Set(
                policyView.basis.view.rows.filter((row) => {
                    const reference = policyView.basis.mapped.bySeq.get(row.seq)
                    return row.keepOnly && !(reference && isSummaryCompaction(reference))
                }).map((row) => String(row.id)),
            )
            const preserveRefLabels: Array<{ ref: string; callID: string }> = []
            const preserveRefs = compressArgs.preserve
            if (preserveRefs && preserveRefs.length > 0) {
                const rangeMessageIdSet = new Set(range.messageIds)
                // ONE resolver instance for this call; its parent-keyed sibling cache dies with it.
                const refResolver = createToolOutputRefResolver({
                    messageIdsByRef: state.messageRefs.byRef,
                    raw: rawIndexForStageGuards,
                })
                // ONE BODY PER CAUSE (CP-ctx-087 C1, reversing CP-ctx-061 §4.3's single body). A
                // shared `not found` sent agents looking for a message that exists. Precedence:
                // an unknown parent; a parent outside the active view (compression omission,
                // native-compaction boundary or a Core-skipped row), which wins over the range
                // because no range can admit it; a parent outside the selected bounds, by raw
                // index against both endpoints of this same snapshot; and an in-bounds row that
                // the range does not hold as a member (an all-ignored user row), which reads as
                // unknown. "Its message" because a compound ref's parent is judged before its
                // output is looked up.
                type ParentGate = "ok" | "not-found" | "outside-view" | "outside-range"
                const parentGate = (rawId: string): ParentGate => {
                    const parentMessage = indexedMessage(rawId)
                    if (!parentMessage) return "not-found"
                    if (isMessageOutsideModelView(state, parentMessage, compressionOmittedMessageIds)) {
                        return "outside-view"
                    }
                    const index = rawIndexForStageGuards.messageIndexById.get(rawId)!
                    if (index < startReference.rawIndex || index > endReference.rawIndex) {
                        return "outside-range"
                    }
                    return rangeMessageIdSet.has(rawId) ? "ok" : "not-found"
                }
                // The bounds check 3 tested, spelled as refs: the canonical form of the agent's
                // own argument, or the ref CP-ctx-082 normalization moved that side to. Never the
                // raw argument, which may carry whitespace (`boundaryRefForLog`).
                const shownEndpoint = (side: "start" | "end", arg: string): string =>
                    normalized.find((n) => n.side === side)?.used ?? boundaryRefForLog(arg)
                const rangeText = `${shownEndpoint("start", compressArgs.content.startId)}..${shownEndpoint("end", compressArgs.content.endId)}`
                const parentRefusal = (ref: string, gate: Exclude<ParentGate, "ok">): Error =>
                    new Error(
                        gate === "outside-view"
                            ? `preserve ref ${ref}: its message is not available in the current conversation context`
                            : gate === "outside-range"
                              ? `preserve ref ${ref}: its message is outside the range ${rangeText}`
                              : `preserve ref ${ref}: not found`,
                    )
                // CP-ctx-101 (fourth review, B1): a refused row (`isReplayExcluded`) is out of the model's view,
                // but Core still shows its snapshot recovery note, labelled with the row's number, while the
                // row is not omitted. A message-level `preserve` keeps exactly that: the row stays unomitted, as
                // it could before the merge (`dfead96c`), e.g. when a rewrite consumes the block anchored on it.
                // It reaches nothing hidden: a compound ref into the row keeps the outside-view refusal, and a
                // row already omitted or natively compacted keeps it too (`isKeptMessageCurrent`, shared with the
                // later-compress queue check and execution).
                // Fifth review S1: the range is judged on the NAMED interval, as `resolveBoundaryIds` does before it
                // trims unsent endpoints inward. A kept refused row that the trim left outside the selection is already
                // kept (`trimmed`): it is neither a boundary nor selected, so the keep needs no record.
                const namedIndex = (side: "start" | "end", fallback: number): number => {
                    const named = normalized.find((n) => n.side === side)?.named
                    const rawId = named === undefined ? undefined : state.messageRefs.byRef.get(named)
                    const index = rawId === undefined ? undefined : rawIndexForStageGuards.messageIndexById.get(rawId)
                    return index ?? fallback
                }
                const namedStart = namedIndex("start", startReference.rawIndex)
                const namedEnd = namedIndex("end", endReference.rawIndex)
                const refusedKeepGate = (rawId: string): ParentGate | "trimmed" | undefined => {
                    const message = indexedMessage(rawId)
                    if (!message || !isReplayExcluded(message)) return undefined
                    if (!isKeptMessageCurrent(state, message, compressionOmittedMessageIds)) return undefined
                    const index = rawIndexForStageGuards.messageIndexById.get(rawId)!
                    if (index >= startReference.rawIndex && index <= endReference.rawIndex) return "ok"
                    return index >= namedStart && index <= namedEnd ? "trimmed" : "outside-range"
                }
                for (const ref of preserveRefs) {
                    if (isMessageRef(ref)) {
                        const rawId = state.messageRefs.byRef.get(ref)
                        if (!rawId) throw parentRefusal(ref, "not-found")
                        const gate = refusedKeepGate(rawId) ?? parentGate(rawId)
                        if (gate === "trimmed") {
                            logger.info("Compress preserve of a refused row already outside the selection", { ref, ...invocation })
                            continue
                        }
                        if (gate !== "ok") throw parentRefusal(ref, gate)
                        preserveMessageIds.add(rawId)
                        continue
                    }
                    const parent = refResolver.resolveParent(ref)
                    if (parent.kind === "invalid-ref") {
                        throw new Error(
                            `preserve ref ${ref}: not a valid message ref or synchronous tool-output compound ref`,
                        )
                    }
                    if (parent.kind === "unknown-message") throw parentRefusal(ref, "not-found")
                    const parentGateResult = parentGate(parent.target.parentMessageId)
                    if (parentGateResult !== "ok") throw parentRefusal(ref, parentGateResult)
                    // CONCRETE LOOKUP BEFORE GRAMMAR KIND. Only a genuine zero synchronous match
                    // may reach the region verdict.
                    const output = refResolver.resolveOutput(parent.target)
                    if (output.kind === "output-ambiguous") {
                        throw new Error(
                            `preserve ref ${ref}: ambiguous, ${output.candidateCount} candidates`,
                        )
                    }
                    if (output.kind === "region-ref") {
                        throw new Error(`preserve ref ${ref}: region refs not accepted`)
                    }
                    if (output.kind === "output-not-found") {
                        throw new Error(`preserve ref ${ref}: no match`)
                    }
                    // A fragment the grammar cannot classify that also names no output: the same
                    // invalid verdict as above, now reached only after lookup and the parent gates.
                    if (output.kind === "invalid-ref") {
                        throw new Error(
                            `preserve ref ${ref}: not a valid message ref or synchronous tool-output compound ref`,
                        )
                    }
                    if (!preserveCallIds.has(output.callID)) {
                        preserveCallIds.add(output.callID)
                        // §3.4 — a bounded DIAGNOSTIC label, never identity or policy evidence:
                        // one entry per distinct resolved CallID, in first-submitted-ref order.
                        preserveRefLabels.push({ ref, callID: output.callID })
                    }
                }
            }

            const compressProtectsTask = semanticToolInList(protectedTools, "task")

            // File and step holds are representation-independent hard holds, not authority
            // grants. Derive them from raw in-range parts exactly once. File paths come directly
            // from `part.state.input`, so FIFO cache eviction cannot withdraw the hold. Step age
            // comes from the absolute pre-range walk above; a missing or ambiguous relation fails
            // the containing message closed while step protection is active.
            const hardHeldToolIds = new Set<string>()
            const hardHeldMessageIds = new Set<string>()
            // CP-ctx-054 Addendum 1 Rev3, Lane 3 (integration review correction, item A/E) —
            // ADDITIVE evidence only: `fileHeldToolIds`/`stepHeldToolIds` record the SAME two
            // booleans this loop already computes, kept SEPARATE (rather than merged into
            // `hardHeldToolIds` as before) so canonical parent evidence can name file-hold and
            // step-hold as INDEPENDENT bases even though the existing `hardHeldToolIds` union
            // below is untouched and still drives every real protection decision exactly as
            // before.
            const fileHeldToolIds = new Set<string>()
            const stepHeldToolIds = new Set<string>()
            // CP-ctx-066 P6(c) — messages this call retains by a step hold whose delivery step is
            // KNOWN, for the empty-range refusal to name. A hold applied only because a message's
            // step cannot be determined stays out: "delivered too recently" would be false there.
            const knownStepHeldMessageIds = new Set<string>()
            const stepProtectionActive = isStepProtected(state, ctx.config, state.currentStep)
            for (let index = startReference.rawIndex; index <= endReference.rawIndex; index++) {
                const message = rawMessages[index]
                if (!message) continue
                if (isMessageOutsideModelView(state, message, compressionOmittedMessageIds))
                    continue
                const parts = Array.isArray(message.parts) ? message.parts : []
                for (const part of parts) {
                    if (part.type !== "tool") continue
                    const fileHeld = isProtected(
                        getFilePathsFromParameters(part.tool ?? "", part.state?.input),
                        ctx.config.protectedFilePatterns,
                    )
                    const deliveryStep = absoluteChronology.toolStepAtPart.get(part)
                    const chronologyUnknown =
                        deliveryStep === undefined ||
                        absoluteChronology.ambiguousMessageIds.has(message.info.id)
                    const stepHeld =
                        stepProtectionActive &&
                        (chronologyUnknown ||
                            isStepProtected(state, ctx.config, deliveryStep))
                    if (fileHeld && part.callID) fileHeldToolIds.add(part.callID)
                    if (stepHeld && part.callID) stepHeldToolIds.add(part.callID)
                    if (stepHeld && !chronologyUnknown) knownStepHeldMessageIds.add(message.info.id)
                    if (!fileHeld && !stepHeld) continue
                    hardHeldMessageIds.add(message.info.id)
                    if (part.callID) hardHeldToolIds.add(part.callID)
                }
            }

            for (const toolCallId of range.toolIds) {
                const parent = rawIndexForStageGuards.toolsByCallId.get(toolCallId)?.parentMessageId
                if (parent && (preserveMessageIds.has(parent) || coreKeptMessageIds.has(parent))) continue
                const toolName = rawIndexForStageGuards.toolsByCallId.get(toolCallId)?.tool
                // Protection check with promotion override (§5.5)
                if (
                    hardHeldToolIds.has(toolCallId) ||
                    (toolName &&
                        configuredTool(protectedTools, toolName) &&
                        !state.allPromoted &&
                        !state.promotedCallIds.has(toolCallId))
                ) {
                    protectedToolIds.add(toolCallId)
                } else if (preserveCallIds.has(toolCallId)) {
                    // Preserve parameter (compound ref) - protects THIS output only. Its message is
                    // retained because it holds a protected part, but the message's OTHER tool
                    // outputs still fall to `manageableToolIds` below and are removed by this
                    // compress unless separately protected (CP-ctx-047 Block 11)
                    protectedToolIds.add(toolCallId)
                } else {
                    manageableToolIds.push(toolCallId)
                }
            }

            if (protectedToolIds.size > 0) {
                logger.info(
                    `Compress: preserved ${protectedToolIds.size} protected/preserved tool(s) within range`,
                )
            }

            // CP-ctx-054 Addendum 1 Rev3, Lane 3 (integration review correction, items A/E) —
            // ADDITIVE, INDEPENDENT evidence collection. Each basis below is checked on its own
            // — not short-circuited behind the `if/else if` chains above/below — so a parent
            // held for SEVERAL simultaneous reasons has ALL of them recorded, matching what the
            // existing control flow's first-match short-circuit cannot express. Reads the SAME
            // underlying facts (`protectedTools`, `state.allPromoted`/`promotedCallIds`,
            // `ctx.config.protectedUserMessages`, `asyncClassifications`, `compressProtectsTask`,
            // `stepProtectionActive`) the existing branches already consult; writes to none of
            // their variables and changes no existing decision.
            const configuredProtectedToolIds: string[] = []
            for (const toolCallId of range.toolIds) {
                const toolName = rawIndexForStageGuards.toolsByCallId.get(toolCallId)?.tool
                if (
                    toolName &&
                    configuredTool(protectedTools, toolName) &&
                    !state.allPromoted &&
                    !state.promotedCallIds.has(toolCallId)
                ) {
                    configuredProtectedToolIds.push(toolCallId)
                }
            }
            const protectedUserMessageIds: string[] = []
            // Integration verification item 2 — SEPARATE message-scoped sets, not one collapsed
            // `stepHeldCallback || taskHeld` list. Rev3 requires every independently applicable
            // basis recorded: a callback held by BOTH step age and Task-name protection must
            // yield canonical `['step-hold','callback-hold']`, not a single `callback-hold`.
            // `callbackHeldMessageIds` is Task-hold-only (an unreleased async Task callback, or
            // a not-yet-finalized `retryable` candidate — see the `else if` arm below, which the
            // evidence pass previously omitted entirely because it lives outside the
            // `isClassifiedAsyncCallback` branch this loop checks).
            const stepHeldMessageIds: string[] = []
            const callbackHeldMessageIds: string[] = []
            for (const msgId of range.messageIds) {
                const msg = indexedMessage(msgId)
                if (!msg) continue
                // CP-ctx-065 §4.3 — the HOLD asks the protected-message class (authored messages
                // plus `"context"` notices), never authorship alone; the current-instruction
                // re-check below keeps asking authorship.
                if (
                    ctx.config.protectedUserMessages &&
                    isProtectedUserMessage(msg) &&
                    !state.allPromoted &&
                    !state.promotedCallIds.has(messageGrantKey(msg.info.id))
                ) {
                    protectedUserMessageIds.push(msgId)
                }
                const asyncOutcomeForEvidence = asyncClassifications.get(msgId)
                if (isClassifiedAsyncCallback(asyncOutcomeForEvidence)) {
                    const deliveryStep = absoluteChronology.stepAtMessage.get(msgId)
                    const stepHeldCallback =
                        stepProtectionActive &&
                        !isMessageOutsideModelView(state, msg, compressionOmittedMessageIds) &&
                        (deliveryStep === undefined ||
                            absoluteChronology.ambiguousMessageIds.has(msgId) ||
                            isStepProtected(state, ctx.config, deliveryStep))
                    const taskHeld =
                        compressProtectsTask &&
                        !(
                            state.allPromoted ||
                            state.promotedCallIds.has(
                                regionGrantKey(
                                    msgId,
                                    asyncOutcomeForEvidence.witness.partId,
                                    asyncOutcomeForEvidence.value.regionTag,
                                ),
                            )
                        )
                    if (stepHeldCallback) stepHeldMessageIds.push(msgId)
                    if (taskHeld) callbackHeldMessageIds.push(msgId)
                    // CP-ctx-066 P6(c) — the KNOWN half of `stepHeldCallback`. A hold applied
                    // because the delivery step is missing or ambiguous is not named "delivered
                    // too recently".
                    if (
                        stepHeldCallback &&
                        deliveryStep !== undefined &&
                        !absoluteChronology.ambiguousMessageIds.has(msgId)
                    ) {
                        knownStepHeldMessageIds.add(msgId)
                    }
                } else if (asyncOutcomeForEvidence?.kind === "retryable" && compressProtectsTask) {
                    // Mirrors the main filtering loop's own `retryable` arm below (§4.3's
                    // fast-callback race, held with no promotion escape): a real, currently
                    // effective hold on this message that the evidence pass must not omit
                    // merely because it lives in a different classification branch.
                    callbackHeldMessageIds.push(msgId)
                }
            }
            const outputAuthorityEvidence = buildOutputAuthorityEvidence(rawIndexForStageGuards, {
                messagePreserveIds: [...preserveMessageIds],
                configuredProtectedToolIds,
                fileHeldToolIds: [...fileHeldToolIds],
                stepHeldToolIds: [...stepHeldToolIds],
                stepHeldMessageIds,
                protectedUserMessageIds,
                callbackHeldMessageIds,
            })

            // Filter message IDs: only remove messages where ALL tool parts are
            // unprotected (or the message has no tool parts). Messages containing
            // any protected tool part must be preserved to keep that content in context.
            const manageableMessageIds: string[] = []
            for (const msgId of range.messageIds) {
                const msg = indexedMessage(msgId)
                if (!msg) {
                    manageableMessageIds.push(msgId)
                    continue
                }
                if (hardHeldMessageIds.has(msgId)) {
                    continue
                }
                // CP-037 C-3 — the user-role veto takes the shape its protected-tool sibling
                // above already has: a protection test with a promotion escape.
                //
                // RE-AUTHORED BY CP-040 §4.1, because the premise this comment rested on is no
                // longer true. It used to say `resolveRange` drops every `isIgnoredUserMessage`
                // message, "so ICM's own U1/U2, compress-summary carriers and all-synthetic
                // async Task callbacks never reach this test at all". `resolveRange` now admits
                // VISIBLE HOST messages (`compress-utils.ts`), so the third of those three DOES
                // reach here. Half the old claim survives: ICM's own U1/U2 and summary carriers
                // are still excluded upstream, now by `isIcmGeneratedMessage` inside
                // `isVisibleHostUserMessage` rather than by an all-synthetic proxy.
                //
                // What that means HERE: an all-synthetic host message — async callback,
                // compaction continuation, command summary, shell wrapper — reaches this test
                // and fails it, because it holds no part that is neither ignored nor synthetic.
                // So the veto does not fire and it stays ordinary message-scale manageable
                // content, which is exactly the §3.1.3 default CP-040 sets for host-synthetic
                // producers: visible and accounted, NOT covered by `protectedUserMessages`.
                //
                // DISCHARGED BY CP-040 lane 4c — the block immediately above this one. The note
                // that stood here said a classified callback was "compressible without its Task
                // hold" because no classifier existed; it exists now (lane 4b) and steps 1-3
                // below apply the hold. What remains true from that note is the reason the order
                // matters, which §4.6 states outright: if this generic role check runs FIRST,
                // promotion can never make a callback foldable.
                //
                // §4.6 STEPS 1-3, in the CP's order.
                //
                // Step 1-2 — recognize a classified async Task occurrence and apply logical
                // Task-name protection with its promotion escape. This is the same shape as the
                // protected-TOOL test above and the user-role test below: a protection test with
                // a promotion escape, reading the ONE grant datum. The grant it reads is the
                // region key, because that is what `icm-cmd promote msgNNNN` mints for this
                // class (§4.2) — a message-scale `msg:` key is a DIFFERENT class and must not
                // be consulted here, or a promoted user message would silently release a
                // callback's Task hold.
                const asyncOutcome = asyncClassifications.get(msgId)
                if (isClassifiedAsyncCallback(asyncOutcome)) {
                    const deliveryStep = absoluteChronology.stepAtMessage.get(msgId)
                    if (
                        stepProtectionActive &&
                        !isMessageOutsideModelView(
                            state,
                            msg,
                            compressionOmittedMessageIds,
                        ) &&
                        (deliveryStep === undefined ||
                            absoluteChronology.ambiguousMessageIds.has(msgId) ||
                            isStepProtected(state, ctx.config, deliveryStep))
                    ) {
                        continue
                    }
                    const granted =
                        state.allPromoted ||
                        state.promotedCallIds.has(
                            regionGrantKey(
                                msgId,
                                asyncOutcome.witness.partId,
                                asyncOutcome.value.regionTag,
                            ),
                        )
                    if (compressProtectsTask && !granted) {
                        continue
                    }
                    // Promoted (or `task` unprotected): fall through. Step 4 below still decides
                    // whether a co-part anchors it — which is why the fold is NOT unconditional
                    // here. A decorated callback carrying genuine typed user text reaches the
                    // user-role veto and is held there; a purely synthetic reminder co-part
                    // leaves it all-synthetic, so the veto does not fire and it folds (§4.6).
                } else if (asyncOutcome?.kind === "retryable" && compressProtectsTask) {
                    // CP-040 wave-end fix 4 — THE PRE-CLASSIFICATION WINDOW, held closed.
                    //
                    // `retryable` is the fast-callback race (§4.3): the callback has arrived but
                    // the Task start claiming its child session is still in flight in THIS
                    // snapshot. Without this branch the window inverted the CP's whole regime for
                    // the newest message in the session — the callback is all-synthetic, so it
                    // fails the user-role veto below, and it carries no tool part, so it reaches
                    // `manageableMessageIds` and folds with NO promotion act; meanwhile `promote`
                    // refuses it (`promote.ts`, "has not finalized yet"). Unprotected AND
                    // unpromotable is the exact opposite of protected-by-default,
                    // manageable-by-promotion, and §0.7 does not authorize it: it describes
                    // protection as following successful 1:1 pairing and is silent here.
                    //
                    // REACHABLE, traced rather than assumed. `ctx.metadata()` stamps
                    // `sessionId`/`parentSessionId` onto the still-running Task part before the
                    // tool returns (OpenCode `tool/task.ts:591-602`), which is precisely the
                    // in-flight shape the classifier keys `retryable` on; and
                    // `injectBackgroundResult` delivers the callback by PROMPTING the parent
                    // session (`:883-895`), which opens a turn and therefore a transform. The two
                    // paths are independent, so a snapshot holding both is not excluded by
                    // construction. Unreachability could not be shown, and the classifier carries
                    // a dedicated branch for this state — so the fail-closed reading governs.
                    //
                    // NO PROMOTION ESCAPE, deliberately: there is nothing to promote yet. A
                    // region key needs a validated witness and region tag, and `retryable` has
                    // neither. `allPromoted` does not release it either, for the same reason —
                    // it means every PROMOTABLE occurrence is promoted, and this one is not.
                    // The hold is transient by construction: it lifts the moment the source
                    // finalizes, exactly as step protection does.
                    continue
                }

                // Step 3 — explicit `preserve` for the callback's own `msgNNNN`. Placed after
                // Task protection to match §4.6's stated order; both outcomes are "anchor", so
                // the order changes which reason applies rather than the result.
                if (preserveMessageIds.has(msgId) || coreKeptMessageIds.has(msgId)) {
                    continue
                }

                // CP-ctx-065 §4.3 / P24 — SAMS's stored session-start state (a `"context"`
                // notice) is held here exactly as a user-authored message is, and released by the
                // same `msg:` grant. An `"event"` notice is ordinary history and is not held.
                if (
                    ctx.config.protectedUserMessages &&
                    isProtectedUserMessage(msg) &&
                    !state.allPromoted &&
                    !state.promotedCallIds.has(messageGrantKey(msg.info.id))
                ) {
                    continue
                }
                const parts = Array.isArray(msg.parts) ? msg.parts : []
                const hasProtectedPart = parts.some(
                    (part) =>
                        part.type === "tool" && part.callID && protectedToolIds.has(part.callID),
                )
                if (!hasProtectedPart) {
                    manageableMessageIds.push(msgId)
                }
            }

            // CP-037 C-4 — the current-turn re-check, REQUIRED and validation-time.
            //
            // This is the ONLY current-turn guard on the reset path. Under `allPromoted` the
            // veto's `!state.allPromoted` conjunct short-circuits, so every user-authored
            // message is selectable with NO per-message promotion act — which means C-2's
            // promotion-time guard never runs there. This stands between the agent and
            // compressing the instruction it is executing, on the path that sweeps widest.
            //
            // It rejects the WHOLE operation rather than dropping the message from the
            // selection: a silent drop would leave the agent believing it had consolidated a
            // range it had not, and §3.4 makes this the one guard that is not
            // judgment-mediated.
            //
            // Scoped to `protectedUserMessages` deliberately. That key is what constitutes
            // user messages as a protected class at all, and this guard is the innermost floor
            // of that class's protection; an operator who turns it off has said to treat user
            // messages as ordinary content, and T-10 requires that configuration to behave as
            // it does today.
            //
            // CP-040 §4.1 — SELECTS BY AUTHORSHIP, not by position, and this guard is the one
            // that made the distinction load-bearing. Reading `getLastUserMessage` here failed
            // in BOTH directions once a delivered async task return occupies the last user-role
            // position: (1) over-protection — it refused every range covering the callback,
            // making §4.2's promotion path and §4.6's foldable outcome unreachable for the
            // common case; and (2) fail-open — with the callback selected, the user's actual
            // instruction is no longer "the current turn", so this guard and B-1 both go inert
            // and the instruction becomes compressible. A reset-path guard sweep found nothing
            // else protecting it. The user ruled 2026-08-26 that a task return is protected as
            // a task return — by promotion — and is not user direction; that ruling is what
            // separates the two regimes here.
            //
            // A conjunct on the already-selected message was considered and rejected: it closes
            // (1) only, and VOIDS §3.4 for the authored class whenever a host-synthetic message
            // sits last. Re-selecting on authorship preserves §3.4 exactly.
            if (ctx.config.protectedUserMessages) {
                const instruction = getInstructionBeingExecuted(rawMessages)
                if (instruction && manageableMessageIds.includes(instruction.info.id)) {
                    // Interpolate the ref the agent needs to ACT on. A refusal arrives at a
                    // moment of blocked action, and on a wide reset sweep the boundary is
                    // exactly what must be re-issued — naming the constraint without the handle
                    // makes the recipient re-derive it. The sibling `preserve` error two blocks
                    // up already interpolates. No plumbing: the raw ID is in hand and
                    // `messageRefs.byRawId` is the same state this function already reads.
                    const ref = state.messageRefs.byRawId.get(instruction.info.id)
                    const named = ref ? ` (${ref})` : ""
                    throw new Error(
                        `Compress failed: the range covers the instruction you are currently executing${named}, which cannot be compressed. This call staged nothing and did not change your queue. End the range before that message.`,
                    )
                }
            }

            // Empty-removal-set guard (§1.3.5 / DD-4): if every item in range is retained by
            // relation protection, a file/step hold, or `preserve`, compress would only inject
            // a summary → net GROWTH. ICM preserves at message-level granularity, so a tight
            // held range is genuinely empty. Error with actionable feedback rather than grow.
            if (manageableMessageIds.length === 0 && manageableToolIds.length === 0) {
                const refusal =
                    "Nothing to compress in range — every message and tool output is retained by compress protection, user-message protection, a file-pattern or step hold, or `preserve`. This call staged nothing and did not change your queue. Choose a range containing at least one eligible message or tool output."
                // CP-ctx-066 P6(c) — when a step hold with a KNOWN delivery step retains part of
                // the range, say where it starts, so the agent can end the range before that
                // message or wait. The cause-complete refusal stays one literal, byte-identical;
                // the sentence goes after its list of causes. A hold assumed only because a
                // message's step cannot be determined is not in the set, and its refusal is
                // unchanged.
                const firstHeld = range.messageIds.find((id) => knownStepHeldMessageIds.has(id))
                const heldRef =
                    firstHeld === undefined ? undefined : state.messageRefs.byRawId.get(firstHeld)
                if (heldRef === undefined) throw new Error(refusal)
                const causesEnd = refusal.indexOf("`preserve`.") + "`preserve`.".length
                throw new Error(
                    `${refusal.slice(0, causesEnd)} From \`${heldRef}\` on, this range holds outputs delivered too recently to manage; step protection clears on its own, and promotion does not lift it.${refusal.slice(causesEnd)}`,
                )
            }

            // 8. Resolve anchor message ID
            const anchorMessageId = resolveAnchorMessageId(range.startReference)

            // CP-033 §4.2 — resolve `replace` to canonical block IDs, then check eligibility.
            //
            // Eligibility is checked HERE rather than inside `validateSummaryPlaceholders`
            // because that validator is pure over the summary and the range, while eligibility
            // is a fact about the promotion grant. The split matches the authority model:
            // `replace` names what this operation DOES to a block; the grant decides whether it
            // MAY. Reading `allPromoted` first is what gives reset block reach with no
            // reset-specific machinery.
            //
            // CP-ctx-067 Part A — the grant is consulted only while `protectedCompressedBlocks` is
            // on. Off, naming a block in `replace` is itself the deliberate act; the schema still
            // requires every in-range block to be carried or named, so a rewrite is never implicit.
            const blocksProtected = compressedBlocksProtected(ctx.config)
            const replaceBlockIds: number[] = []
            for (const ref of compressArgs.replace ?? []) {
                const blockId = parseBlockRef(ref)
                if (blockId === null) {
                    throw new Error(
                        `Compress failed: "${ref}" is not a compressed-block ID. Use the canonical form, e.g. b3. This call staged nothing and did not change your queue.`,
                    )
                }
                if (
                    blocksProtected &&
                    !state.allPromoted &&
                    !state.promotedCallIds.has(blockGrantKey(blockId))
                ) {
                    throw new Error(
                        `Compress failed: b${blockId} is not eligible for management. Make it eligible with \`icm-cmd promote b${blockId}\`, or carry its text with (b${blockId}) instead. This call staged nothing and did not change your queue.`,
                    )
                }
                // Staged-ownership is NOT checked here. It moved to one check over every
                // CONSUMED block, after injection — see `assertNotAlreadyStaged` below. Checking
                // it here reached only `replace` and missed the carry path entirely, which is
                // the ordinary one.
                replaceBlockIds.push(blockId)
            }

            // 9-10. Parse and validate block placeholders from summary
            let parsedPlaceholders: ReturnType<typeof parseBlockPlaceholders> | undefined
            // CP-ctx-063 C4 — the ONLY logging this CP adds, deliberately in the shape the
            // successor observability CP's R1 proposes, so that general contract absorbs it
            // without a rewrite. The 17 silent tool classes and 8 silent CLI classes its sweep
            // enumerated are the successor's, not this CP's. `compress-utils.ts` imports no
            // logger and should not start; the session-scoped logger already exists here.
            //
            // MEASUREMENT as much as diagnosis. Compress writes no invocation line and no
            // refusal line, so the only trace of a placeholder rejection is an orphaned
            // `preserved N protected/preserved tool(s)` INFO — itself conditional on the range
            // holding a protected output, so a rejection in a clean range leaves literally no
            // line. This class's frequency is therefore unmeasurable from the operator log, and
            // C1's effect could not be confirmed in the field without this.
            //
            // WHAT IT CANNOT COUNT, so the log is not over-read: the C1 residual. A line-final
            // prose reference naming an IN-RANGE block validates, stages, and throws nothing —
            // it emits no refusal and is indistinguishable here from an intended carry. This
            // counts refusals, which is what shows the rule being misapplied in the LOUD
            // direction; the silent direction would need the authored summary compared against
            // the agent's intent, which no log line can do.
            try {
                parsedPlaceholders = parseBlockPlaceholders(compressArgs.content.summary)
                validateSummaryPlaceholders(
                    parsedPlaceholders,
                    range.requiredBlockIds,
                    searchContext.summaryByBlockId,
                    replaceBlockIds,
                )
            } catch (error) {
                const refusal = (error as Error)?.message
                logger.info("compress refused - block placeholder", {
                    range: `${boundaryRefForLog(compressArgs.content.startId)}→${boundaryRefForLog(compressArgs.content.endId)}`,
                    required: range.requiredBlockIds,
                    carried: parsedPlaceholders?.map((p) => p.blockId),
                    replace: replaceBlockIds,
                    // `undefined` rather than `""` when absent, so `formatData`'s skip-on-nullish
                    // branch still drops the field exactly as it did before C4 was made
                    // one-line-safe.
                    message: typeof refusal === "string" ? toSingleLogLine(refusal) : undefined,
                })
                throw error
            }

            // 11. Inject block placeholders, and consume replaced blocks
            const injected = injectBlockPlaceholders(
                compressArgs.content.summary,
                parsedPlaceholders,
                searchContext.summaryByBlockId,
                replaceBlockIds,
            )

            // CP-033 §4.2's *"block already targeted by another staged operation"* — ONE check
            // over every block this operation CONSUMES, in BOTH directions.
            //
            // Sited here rather than in the `replace` loop, and driven off
            // `injected.consumedBlockIds`, because that set is the authoritative union of
            // carried placeholders and replaced blocks (§4.6: at the journal level the two are
            // IDENTICAL — both consume the block). The former check reached `replace` only, so
            // the CARRY path had no check at all — and carry is MANDATORY for any in-range
            // block (§4.4's explicit-disposition rule), which made the gap the ordinary path
            // rather than an exotic one.
            //
            // Bidirectional for the same reason. `stageBlockPrune` already refuses a block owned
            // by a queued compress, so `compress` → `prune bN` rejected cleanly while
            // `prune bN` → `compress` staged BOTH. At execute, two records would then carry a
            // consumed edge on the same block under one commit boundary, and
            // `validateCommitGroups`' `consumedOwner` map throws `CompressionGraphError` —
            // fail-closed, so not data loss, but precisely the *"hard failure far from its
            // cause, and after the agent believed both operations were accepted"* this guard
            // exists to prevent.
            for (const blockId of injected.consumedBlockIds) {
                const owner = state.stagedOps.find(
                    (op) =>
                        (op.tool === "compress" && op.consumedBlockIds.includes(blockId)) ||
                        (isBlockPrune(op) && op.blocks.some((b) => b.blockId === blockId)),
                )
                if (!owner) continue
                // Name the tool whose queue must be cleared, so the guidance is actionable
                // rather than generic.
                const queued = isBlockPrune(owner) ? "prune" : "compress"
                throw new Error(
                    `Compress failed: b${blockId} is already targeted by a queued ${queued} operation. Execute the queue first, or run \`icm-cmd queue-clear ${queued}\` and re-queue. This call staged nothing and did not change your queue.`,
                )
            }

            // CP-033 §4.7 — semantic effect guard, restored from the inherited §6.7.
            //
            // The empty-removal-set guard above CANNOT see this case, which is why a second one
            // earns its place. For a block-only range `resolveRange` walks from the block's
            // anchor to itself and pushes that one anchor message into `messageIds`, so
            // `manageableMessageIds` is non-empty and the earlier guard passes — while the
            // operation removes zero live content and merely re-wraps the block's own bytes
            // under a new ID.
            //
            // Rejects ONLY the identity case: one block in range, carried rather than replaced,
            // no tool relief, no raw-message relief beyond the block's own anchor, and nothing
            // authored beyond the marker itself. Every real benefit leaves a conjunct false —
            // consolidating raw conversation, merging several blocks into one, or writing
            // genuine synthesis around the carried body.
            //
            // DELIBERATELY NOT A TOKEN TEST. ICM optimizes capability, not token reduction: a
            // stale 2,000-token block replaced by a sharper 2,100-token synthesis is a GOOD
            // operation, and a degraded estimate (`null` from `computeLiveRemoved`) means "not
            // safely estimated", never "no benefit". Token delta belongs in the surfaced
            // result, not in the capability gate.
            //
            // RESIDUAL, recorded rather than silently skipped: §4.7 also calls for this guard
            // at BIND, where the view is authoritative rather than a preview. Not implemented
            // here. The stage-time gap it would close is narrow — reaching bind as a no-op
            // requires the block set to change between staging and apply, and the staged-block
            // overlap check above already rejects the reachable way that happens. Deferred with
            // the rest of the bind-side work rather than expanding this increment's surface.
            const carriedBlockIds = new Set(parsedPlaceholders.map((p) => p.blockId))
            const inRangeBlockAnchors = new Set(
                range.requiredBlockIds
                    .map((id) => searchContext.summaryByBlockId.get(id)?.anchorMessageId)
                    .filter((id): id is string => typeof id === "string"),
            )
            const rawMessageRelief = manageableMessageIds.filter(
                (id) => !inRangeBlockAnchors.has(id),
            )
            if (
                range.requiredBlockIds.length === 1 &&
                carriedBlockIds.size === 1 &&
                replaceBlockIds.length === 0 &&
                manageableToolIds.length === 0 &&
                rawMessageRelief.length === 0 &&
                authoredBodyWithoutPlaceholders(compressArgs.content.summary, parsedPlaceholders)
                    .length === 0
            ) {
                const only = range.requiredBlockIds[0]
                throw new Error(
                    `Compress failed: this would only re-wrap b${only} under a new block ID — its text is carried verbatim, nothing else in the range is removed, and your summary adds nothing beyond the (b${only}) marker. This call staged nothing and did not change your queue. Widen the range to consolidate conversation alongside it, or ${blocksProtected ? `make b${only} eligible and name it in replace` : `name b${only} in replace`} to supersede its text.`,
                )
            }

            // CP-ctx-054 Addendum 1 Rev3 P1 — stale authored compound-preserve evidence remains
            // a strict fresh-raw precondition. Ordinary overlap stays at incumbent v6's
            // message-only authority until cutover; candidate topology is captured only by
            // `compileQueue` and direct candidate tests.
            assertNoStaleQueuedCompressPreserve(
                state,
                rawIndexForStageGuards,
                rawMessages,
                compressionOmittedMessageIds,
            )

            // === Compress post-op estimate: single-pass subset delta (anchored on lastTokens) ===
            // This block runs before staging. The staged summary stores expandedSummary only;
            // execution allocates the real blockId and header/footer. Queue-time telemetry uses a
            // placeholder blockId solely to approximate header/footer token overhead (D3).
            const lastTokens = state.contextAwareness.lastTokenCount
            const counter = selectedBodyCounter(state)
            const newSummaryTokens = countBody(
                counter,
                addCompressedBlockHeader(
                    PLACEHOLDER_BLOCK_ID_FOR_STAGED_TOKEN_ESTIMATE,
                    injected.expandedSummary,
                ),
            )
            const estimate = computeLiveRemoved(
                state,
                ctx.config,
                rawMessages,
                manageableMessageIds,
                injected.consumedBlockIds,
                compressionSnapshotForStage.view.activeBlocks,
            )
            const liveRemoved = estimate === null ? null : estimate.liveRemoved
            if (estimate === null) {
                // Degradation rung (DD-5): clone/transform failure ⇒ skip the corrected estimate +
                // baseline THIS op. Do NOT fall back to the old buggy subset sum; the next genuine
                // reading self-corrects.
                logger.warn("compress estimate skipped (clone/transform failed)")
            } else {
                logger.debug("compress estimate", {
                    liveRemoved: estimate.liveRemoved,
                    consumedSummaryTokens: estimate.consumedSummaryTokens,
                    newSummaryTokens,
                    lastTokens,
                    // This is removed-parent mass only. B4 prices induced sibling changes
                    // separately, without changing plannedDelta or its application meaning.
                    removedMessages: manageableMessageIds.length,
                    manageableTools: manageableToolIds.length,
                })
            }
            const plannedDelta = liveRemoved === null ? 0 : liveRemoved - newSummaryTokens
            // CP-ctx-057 C2.1 — all four collections, named. The first two continue to drive
            // the CallID loop; the message-domain pair lets the region loop decide subsumption
            // against what this compress will actually remove or explicitly preserve, rather
            // than against its span.
            const compositionNotes = formatCompressCompositionNotes(state, {
                manageableToolIds,
                preserveCallIds,
                manageableMessageIds,
                preserveMessageIds,
            })
            // `counterEpoch` is stamped by `stageOperation` (CP-ctx-053), not by call sites —
            // the same omission the block/region staging inputs use in `staged-queue.ts`.
            const stagedInput: Omit<
                import("../state/types").StagedCompressOperation,
                "seq" | "counterEpoch"
            > = {
                tool: "compress",
                anchorMessageId,
                expandedSummary: injected.expandedSummary,
                consumedBlockIds: injected.consumedBlockIds,
                manageableToolIds,
                manageableMessageIds,
                preserveCallIds: [...preserveCallIds],
                // CP-ctx-061 §3.4 — process-local diagnostic labels. Never identity, authority,
                // topology, effect, record or fork evidence; they die with the phase-local queue.
                preserveRefLabels,
                outputAuthorityEvidence,
                // §2.14 authored position, captured at stage time (Strain-1: optional here;
                // `compileQueue` requires it at record production because every compress intent
                // is counted). Resolved against the same raw fetch this call used.
                authoredKey:
                    resolveAuthoredKey(
                        rawMessages,
                        toolCtx.messageID,
                        "compress",
                        invocationCallId(toolCtx),
                    ) ?? undefined,
                newSummaryTokens,
                liveRemoved,
                plannedDelta,
                removedComponents: estimate?.removedComponents,
                removedByMessage: estimate?.removedByMessage,
                // CP-037 B-1 — carry the guard REGIME to application. C-4 above validated the
                // current turn as it stood at STAGE time; the current turn can change before
                // this queue applies, so the property is re-evaluated at prepare. Config is
                // init-only, so this value is the same one application would read.
                guardCurrentTurn: ctx.config.protectedUserMessages,
                // CP-033 §4.7 — the evidence the APPLY-time half of this guard needs. Every
                // value is the one the stage-time conjunction above just used, captured rather
                // than recomputed so the two halves cannot drift into asking different
                // questions. `authoredBodyEmpty` in particular is unrecoverable after staging:
                // `expandedSummary` already carries its placeholders injected.
                semanticGuard: {
                    inRangeBlockCount: range.requiredBlockIds.length,
                    carriedBlockCount: carriedBlockIds.size,
                    replacedAny: replaceBlockIds.length > 0,
                    inRangeBlockAnchors: [...inRangeBlockAnchors],
                    authoredBodyEmpty:
                        authoredBodyWithoutPlaceholders(
                            compressArgs.content.summary,
                            parsedPlaceholders,
                        ).length === 0,
                },
                origins: new Map(),
            }
            validateNoStagedCompressOverlap(state, rawIndexForStageGuards, { ...stagedInput, seq: -1 })
            try {
                stagedInput.siblingEstimate = valueCompressStagingSiblings(state, rawMessages, stagedInput, rawIndexForStageGuards)
            } catch (error) {
                const cause = error instanceof CompressStagingValuationError ? error.cause : error
                logger.debug("Compress staging sibling valuation refused", {
                    detail: toSingleLogLine(cause instanceof Error ? cause.message : String(cause)),
                })
                throw error
            }
            // Raw-index boundary objects for the notification. Built before the queue commit
            // (CP-ctx-092 C3): their guard throws a refusal that says this call staged nothing.
            const rawStartResult = {
                messageId: getBoundaryMessageId(startReference),
                messageIndex: startReference.rawIndex,
            }
            const rawEndResult = {
                messageId: getBoundaryMessageId(endReference),
                messageIndex: endReference.rawIndex,
            }
            // CP-ctx-065: an empty execute may close the phase while this call awaits validation.
            // Recheck immediately before the synchronous queue commit, not only at tool entry.
            if (!state.contextAwareness.managementPhaseActive) {
                throw new Error(PHASE_GATE_REFUSAL)
            }
            const staged = stageOperation(state, stagedInput)
            policyView.retainQueueBasis()
            // The user-only receipt counts what this operation takes out of the model's view, the
            // basis its token figure already has (`computeLiveRemoved`). A message counts when it is
            // in view: not compression-omitted and not natively compacted, and, where this read has
            // its presentation (`policyView.messages`), presented. The omission test stays because a
            // compressed native checkpoint keeps its empty frame presented under the same ID (Q-AF).
            // A tool call counts when its presented message still holds its part, so a part an
            // earlier compress or prune dropped from a message it kept is not counted again; a stub
            // stays countable. Without a presented view (a kernel fixture) a tool counts by its
            // message. A message an earlier block folded is counted as that block. The blocks are
            // `injected.consumedBlockIds`, carried and replaced: after `validateSummaryPlaceholders`
            // that is exactly the range's in-range blocks. The agent-facing result below reports these
            // same counts (CP-ctx-092).
            let presentedById: Map<string, WithParts> | undefined
            if (policyView.messages) {
                presentedById = new Map()
                for (const message of policyView.messages) presentedById.set(message.info.id, message)
            }
            const inView = (messageId: string): boolean => {
                if (presentedById && !presentedById.has(messageId)) return false
                const message = indexedMessage(messageId)
                return message === undefined || !isMessageOutsideModelView(state, message, compressionOmittedMessageIds)
            }
            const receiptMessageIds = manageableMessageIds.filter(inView)
            const toolInView = (callId: string): boolean => {
                const parent = rawIndexForStageGuards.toolsByCallId.get(callId)?.parentMessageId
                if (!presentedById) return parent === undefined || inView(parent)
                const message = parent === undefined ? undefined : presentedById.get(parent)
                return message !== undefined && Array.isArray(message.parts) &&
                    message.parts.some((part) => part.type === "tool" && part.callID === callId)
            }
            const receiptToolIds = manageableToolIds.filter(toolInView)
            // A configured tool-name hold can match outputs an earlier compress already removed.
            const receiptPreservedCount = [...protectedToolIds].filter(toolInView).length
            const consolidatedBlocks = new Set(injected.consumedBlockIds).size
            logger.debug("Operation staged", {
                tool: "compress",
                seq: staged.operation.seq,
                messages: manageableMessageIds.length,
                tools: manageableToolIds.length,
                plannedTokens: plannedDelta,
                siblingEstimate: stagedInput.siblingEstimate,
                inViewMessages: receiptMessageIds.length,
                inViewTools: receiptToolIds.length,
                consolidatedBlocks,
            })

            // §5.3 row 1 — staging revises the plan. Compiled against `rawMessages`, the same
            // raw fetch this call resolved its authored key and its range against, so the
            // preview cannot describe a conversation shape the staged intent was not built on.
            recomposeStagedPlan(
                state,
                rawMessages,
                resolveQueueCurrencyIdentity(state, ctx.config, rawMessages),
            )

            const currentParams = getCurrentParams(state, rawMessages, logger)
            await sendCompressNotification(
                client,
                logger,
                ctx.config,
                state,
                sessionId,
                receiptToolIds,
                receiptMessageIds,
                compressArgs.topic,
                injected.expandedSummary,
                rawStartResult,
                rawEndResult,
                rawMessages.length,
                newSummaryTokens,
                receiptPreservedCount,
                liveRemoved,
                currentParams,
                consolidatedBlocks,
            )

            state.contextAwareness.lastManagementTimestamp = Date.now()
            state.lastManagementSucceeded = true

            // 19. Return result. Report the ACTUAL removal counts (§1.3.5), not the span. The span
            // (endIndex−startIndex+1) overstated what was removed when the range held protected,
            // preserved or user messages; the raw removal lists still overstated it when the range
            // held messages an earlier compression had folded, which the agent no longer sees.
            // CP-ctx-092: the receipt's counts above, what this operation takes out of the model's
            // view, then the earlier blocks by what the call does to each, in the compress tool's own
            // words: carried when its (bN) ends a line of the summary, replaced when named in
            // `replace`. `validateSummaryPlaceholders` refused an in-range block that is neither or
            // both, so the two counts sum to `consolidatedBlocks`, the receipt's block count.
            const carriedBlocks = injected.consumedBlockIds.filter((id) => carriedBlockIds.has(id)).length
            const replacedBlocks = consolidatedBlocks - carriedBlocks
            const blockClause =
                carriedBlocks > 0 && replacedBlocks > 0 ? `; ${carriedBlocks} earlier block(s) carried, ${replacedBlocks} replaced`
                : carriedBlocks > 0 ? `; ${carriedBlocks} earlier block(s) carried`
                : replacedBlocks > 0 ? `; ${replacedBlocks} earlier block(s) replaced`
                : ""
            // CP-ctx-082 C1 — a normalized side reports the ref actually used and says why; an
            // unnormalized side echoes the agent's argument, so the ordinary result is unchanged.
            const normalizedStart = normalized.find((n) => n.side === "start")
            const normalizedEnd = normalized.find((n) => n.side === "end")
            const usedStart = normalizedStart?.used ?? compressArgs.content.startId
            const usedEnd = normalizedEnd?.used ?? compressArgs.content.endId
            let compressResult = `Queued compress for message range ${usedStart} to ${usedEnd}: ${receiptMessageIds.length} message(s) (${receiptToolIds.length} tool call(s)) planned for summary replacement${blockClause}.`
            if (normalizedStart) {
                compressResult += ` ${normalizedStart.named} is not shown to you (such as an ICM receipt); the range starts at ${usedStart}.`
            }
            if (normalizedEnd) {
                compressResult += ` ${normalizedEnd.named} is not shown to you (such as an ICM receipt); the range ends at ${usedEnd}.`
            }
            // Preserved outputs the agent can see (CP-ctx-092): a configured hold can match an output an
            // earlier compression already removed.
            if (receiptPreservedCount > 0) {
                compressResult += ` ${receiptPreservedCount} tool output(s) preserved within range.`
            }
            // CP-ctx-084 C-8: the operation's delta minus the reasoning it will not be credited where the
            // removal-credit policy holds, keeping the sibling allowance. Statistics and logs stay raw.
            const omittedReasoning = omitsReasoningCredit(resolveRemovalRoute(state, rawMessages))
                ? (stagedInput.removedComponents?.reasoning ?? 0)
                : 0
            compressResult += `\nPlanned reduction: ~${formatSignedTopologyTokens(plannedDelta - omittedReasoning + (stagedInput.siblingEstimate ?? 0))}.`
            compressResult += `\n${buildQueuedProjectionLines(state, ctx.config, rawMessages).join("\n")}`
            if (compositionNotes.length > 0) {
                compressResult += `\n${compositionNotes.join("\n")}`
            }

                // Staged records are process-local; v2 saves no sidecar (CP-ctx-074 S-31).
                return compressResult
            } catch (error) {
                state.lastManagementSucceeded = false
                state.turnHasUnresolvedManagementRetry = true
                // CP-ctx-092 C3: the agent's text no longer names the step that failed; the log keeps it.
                if (error instanceof RangeResolutionFaultError) {
                    logger.warn("Compress refused - range resolution fault", {
                        site: error.site,
                        messageID: toolCtx.messageID,
                        callID: invocationCallId(toolCtx),
                    })
                }
                throw error
            }
        },
    })
}

function getBoundaryMessageId(reference: BoundaryReference): string {
    if (reference.kind === "message") {
        if (!reference.messageId) {
            throw new RangeResolutionFaultError("boundary-message-id")
        }
        return reference.messageId
    }

    if (!reference.anchorMessageId) {
        throw new RangeResolutionFaultError("boundary-message-id")
    }
    return reference.anchorMessageId
}

// === Compress estimate helpers (§1.3.2) ===
// Structural overhead: the API counts per-message/tool/thinking envelope (role markers, tool_use
// + tool_result wrappers, content-block framing) not present in the text content. Added so the
// removed-message delta is dimensionally consistent with the API-anchored lastTokens. Constants
// are empirically derived from Anthropic API token accounting (unchanged from the prior estimate).
const MSG_OVERHEAD = 15 // per message: role, content array, JSON syntax
const TOOL_OVERHEAD = 65 // per tool cycle: tool_use + tool_result wrappers, base64 IDs
const THINKING_OVERHEAD = 12 // per thinking block: content block wrapper

export interface PricedRemovedMass {
    readonly ordinary: number
    readonly reasoning: number
    readonly framing: number
}

export function priceRemovedMass(
    collected: CollectedRemovedMass,
    counter: OrdinaryBodyCounter,
): PricedRemovedMass {
    const body = countBody(counter, collected.contents)
    // Preserve the incumbent ONE joined batch. Attribution uses the marginal positive
    // reasoning contribution; a non-additive tokenizer seam never invents negative removal.
    const reasoningBody = !collected.reasoningContents?.length
        ? 0
        : Math.max(0, body - countBody(counter, collected.ordinaryContents ?? collected.contents))
    // CP-ctx-084 C-7: where the removal-credit policy holds, a reasoning block's wrapper goes with its
    // reasoning (an unbilled block's wrapper earns no credit either); elsewhere the allocation is unchanged,
    // so GPT's guard inputs and contradiction/degradation results are untouched. The total never changes.
    const wrapper = collected.omitsReasoningCredit ? (collected.reasoningCount ?? 0) * THINKING_OVERHEAD : 0
    return {
        ordinary: body - reasoningBody,
        reasoning:
            reasoningBody +
            wrapper +
            collected.replayedReasoning.reduce(
                (sum, amount) => sum + reasoningAmountTokens(amount, "removal"),
                0,
            ),
        framing: removedMassOverhead(collected) - wrapper,
    }
}

/**
 * Sum the live token size of the removed messages at their CURRENT representation. `messages`
 * is the post-applyManagement() clone; only ids in `removedIds` are counted — any synthetic summary that
 * filterCompressedRanges injected into the clone has a different id and is skipped. Compacted /
 * already-removed messages contribute 0 (already gone). Content + per-view structural overhead
 * (DD-6) keeps the sum dimensionally consistent with lastTokens. When `unwithheldActive` is
 * supplied, tool content is valued at the next request's presentation: the certified active form
 * determines whether current withholding can overlay the result body, while input stays intact.
 */
export function sumRemovedMessages(
    state: SessionState,
    removedIds: Set<string>,
    messages: WithParts[],
    compressionOmittedMessageIds: ReadonlySet<string>,
    counter: OrdinaryBodyCounter = activeOrdinaryCounter(state),
    unwithheldActive?: ActiveRepresentationTable,
    requestModel: ReplayedRequestModel | null = selectReplayedRequestModel(messages, state.requestContext?.servingModel),
): number {
    const collected = collectRemovedMass(
        state,
        removedIds,
        messages,
        compressionOmittedMessageIds,
        unwithheldActive,
        requestModel,
    )
    const priced = priceRemovedMass(collected, counter)
    return priced.ordinary + priced.reasoning + priced.framing
}

/**
 * CP-ctx-058 §5.3 step 4 — the removed mass this range contributes, COLLECTED but not yet priced.
 *
 * ⚠ THIS SPLIT EXISTS SO ONE MEMBERSHIP WALK CAN SERVE TWO CURRENCIES WITH DIFFERENT FAILURE
 * POLICIES, which is a requirement rather than a tidiness. The ordinary/legacy pair counts through
 * `countBody`, whose failure is an `OrdinaryAccountingError` naming a `profileId`. The overflow
 * projection's P counts through §5.4's guarded surface (`tryCountBatch`), whose failure degrades to
 * labelled bytes or drops a candidate. The two counters are also structurally incompatible —
 * `OrdinaryBodyCounter` carries `{profileId, algorithmRevision, assetId}` and `OverflowTokenCounter`
 * carries `{kind}` — so a shared *counter* parameter is not available and fabricating the missing
 * descriptor fields would be exactly the false label §5.4 forbids ("no number from X reported
 * solely as Y").
 *
 * What is shared is therefore the WALK, not the arithmetic: membership, the model-view exclusion,
 * the presented-form resolution and the structural tallies are one decision, and each currency
 * applies its own counting rule to the identical `contents`. That is what makes a P figure
 * METHODOLOGICALLY COMPARABLE to the E figure rather than a second opinion about the same mass —
 * the comparability §5.3 step 4 depends on when it asks for the queue's certified affected
 * topology "in P".
 */
export interface CollectedRemovedMass {
    /** Every presented text this range removes, in walk order. Priced by the caller's currency. */
    readonly contents: string[]
    readonly ordinaryContents?: string[]
    readonly reasoningContents?: string[]
    readonly msgCount: number
    readonly toolCount: number
    readonly thinkingCount: number
    /** CP-ctx-084 C-7: the thinking blocks classified as reasoning (not converted-as-ordinary). */
    readonly reasoningCount?: number
    /** CP-ctx-084: whether the removal-credit policy holds for this walk's route (`omitsReasoningCredit`). */
    readonly omitsReasoningCredit?: boolean
    /** Typed message components; never part text or encrypted bytes. */
    readonly replayedReasoning: ReplayedReasoning[]
}

export function collectRemovedMass(
    state: SessionState,
    removedIds: Set<string>,
    messages: WithParts[],
    compressionOmittedMessageIds: ReadonlySet<string>,
    unwithheldActive?: ActiveRepresentationTable,
    requestModel: ReplayedRequestModel | null = selectReplayedRequestModel(messages, state.requestContext?.servingModel),
): CollectedRemovedMass {
    const contents: string[] = []
    const ordinaryContents: string[] = []
    const reasoningContents: string[] = []
    let msgCount = 0
    let toolCount = 0
    let thinkingCount = 0
    let reasoningCount = 0
    const reasoning: ReplayedReasoning[] = []
    // CP-ctx-084 C-6: where the removal-credit policy holds, converted reasoning is classified as reasoning.
    const omitsReasoning = omitsReasoningCredit(requestModel)
    for (const msg of messages) {
        if (
            !removedIds.has(msg.info.id) ||
            isMessageOutsideModelView(state, msg, compressionOmittedMessageIds)
        ) {
            continue
        }
        if (!isSummaryCompaction(msg)) msgCount++ // Q-AF removes As text, never the physical wrapper/frame.
        if (replaysEncrypted(msg, requestModel)) reasoning.push(replayedReasoning(msg))
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        for (const part of parts) {
            const p = part as any
            if ((p.type === "text" || p.type === "reasoning") && typeof p.text === "string") {
                contents.push(p.text)
                const converted =
                    msg.info.role === "assistant" &&
                    requestModel !== null &&
                    (msg.info.providerID !== requestModel.providerID ||
                        msg.info.modelID !== requestModel.modelID)
                const asReasoning = p.type === "reasoning" && (!converted || omitsReasoning)
                ;(asReasoning ? reasoningContents : ordinaryContents).push(p.text)
                if (p.type === "reasoning") thinkingCount++
                if (asReasoning) reasoningCount++
            } else if (p.type === "tool") {
                const presented = extractOverflowPresentedToolContent(
                    state,
                    p as CanonicalToolPart,
                    typeof p.callID === "string" ? unwithheldActive?.get(p.callID) : undefined,
                )
                contents.push(...presented)
                ordinaryContents.push(...presented)
                if (!p.state?.metadata?.icmCounted) toolCount++
            }
        }
    }
    return {
        contents,
        ordinaryContents,
        reasoningContents,
        msgCount,
        toolCount,
        thinkingCount,
        reasoningCount,
        omitsReasoningCredit: omitsReasoning,
        replayedReasoning: reasoning,
    }
}

/**
 * The per-view structural envelope (DD-6), which is CURRENCY-FREE by construction: these are
 * counts of wrappers the API charges, not text any tokenizer reads. Both currencies add the same
 * number, which is why it lives beside the walk rather than inside either pricing path.
 */
export function removedMassOverhead(collected: CollectedRemovedMass): number {
    return (
        collected.msgCount * MSG_OVERHEAD +
        collected.toolCount * TOOL_OVERHEAD +
        collected.thinkingCount * THINKING_OVERHEAD
    )
}

/**
 * CP-037 B-1F — THE ONE PRODUCTION VALUATION of a message withheld at queue application.
 *
 * ⚠ CP-ctx-058 L6b — THIS IS THE MERGER OF TWO FUNCTIONS THE TWIN KEPT APART. There were a
 * `measureMessageTokensFor` (single-currency, zero production callers, serving only
 * `tests/user-message-management.test.ts`) and a `measureMessageTokenPairFor` (dual-currency,
 * carrying every production caller). Their ONLY difference was the second count: both summed
 * `sumRemovedMessages` over one message, and `sumRemovedMessages` already defaults its counter to
 * `activeOrdinaryCounter(state)` — the very counter the pair passed explicitly as `ordinary`. With
 * the twin retired they are the same function, so keeping both would leave a name (`…PairFor`)
 * describing a pair that no longer exists.
 *
 * The surviving BODY is the pair's, not the scalar's, and that is deliberate: it resolves the
 * counter ONCE at closure construction rather than per call. That preserves the L5 discipline that
 * one queue application is denominated by one counter — a per-call default would re-resolve, and a
 * mid-application epoch change would silently value two messages in two currencies.
 *
 * `deriveEffectiveOps` cannot reach a tokenizer: `token-utils` imports the `./state` barrel and
 * the barrel re-exports `staged-queue`, so any route from there to a token counter closes a
 * runtime cycle. The measurement is therefore supplied by the caller, exactly as
 * `bindPreparedQueue` takes `countSummaryTokens` for the same reason.
 *
 * It is `sumRemovedMessages` over a single message DELIBERATELY, and that is the whole point of
 * single-homing it here: `liveRemoved` was built by summing this very function over the removal
 * set, so subtracting one message's term reverses exactly the addition that produced it rather
 * than offering a second opinion about what a message weighs. Full-model-view omission is honored
 * through the shared `state`, so an already-compacted message contributes 0 in both passes.
 *
 * FIDELITY NOTE: stage time measured the message at its post-`applyManagement` representation,
 * while this reads it raw. The two agree for every message this can withhold, because only a
 * `isUserAuthoredMessage` message is ever excluded and a user message carries no tool parts
 * under any normal producer (CP-M's rejection finding) — so there is nothing for management to
 * have transformed. The `Math.max(0, …)` floor at the subtraction site absorbs the residue if
 * that ever ceases to hold, erring toward under-crediting.
 */
export function measureMessageTokensFor(
    state: SessionState,
    compressionOmittedMessageIds: ReadonlySet<string>,
): MeasureMessageTokens {
    const counter = selectedBodyCounter(state)
    return (message: WithParts): number =>
        sumRemovedMessages(
            state,
            new Set([message.info.id]),
            [message],
            compressionOmittedMessageIds,
            counter,
        )
}

/**
 * Compute the compress operation's live token reduction (§1.3.2). MUST be called BEFORE the
 * caller installs the next graph, so:
 *   (1) consumed (bN) summaries are still present to count (HIGH-1), and
 *       (2) the removed-message clone runs through applyManagement() with PRE-this-compress state — applying
 *       only prior ops' stubs / distill replacements / edit-write removals, never this op's own
 *       (the removed messages are recovered at their full current weight by the wholesale removal).
 * RAM-only and transient: clones just the removed messages, runs the real transform on the clone
 * (logger disabled so the estimate pass emits nothing — MED-a), discards it. Returns null on any
 * clone/transform failure (degradation rung DD-5: caller skips the estimate + baseline this op).
 */
/**
 * CP-ctx-058 §5.3 step 4 — THE SPECULATIVE REPRESENTATION, resolved once and priced N times.
 *
 * This is `computeLiveRemoved`'s entire failure surface, lifted verbatim so that more than one
 * currency can be denominated against ONE representation decision. Creditable blocks,
 * membership and output bodies are questions about the RANGE. The applied-call input rule
 * additionally takes the step's bound P; both pricing paths consume that same chosen form.
 *
 * ⚠ WHY THIS SPLIT IS THE LOAD-BEARING ONE FOR STEP 4. E's per-intent `before` is not an apply-time
 * measurement — it is the staged `liveRemoved` this function's caller produced at STAGING time by
 * this exact speculative re-render (clone the removed messages, run the real `applyManagement` on
 * the clone with a disabled logger, then `resolveUnwithheldActive()`). A P figure that priced the
 * same mass by any OTHER method would not be comparable to E; it would be a second opinion, and
 * this CP has corrected the two-methods-that-agree-until-they-don't hazard repeatedly. Exposing the
 * representation lets P re-run the SAME method and differ from E only in pricing arithmetic.
 * CP-ctx-077 R6 adds one P-dependent form decision: applied-call input eligibility is
 * always evaluated in the step's overflow currency, even when E prices the resulting view.
 *
 * `null` on any failure, exactly as before: a representation that cannot be resolved is not a zero.
 */
export interface RemovedMassRepresentation {
    readonly estimateState: SessionState
    readonly removedCopy: WithParts[]
    readonly omittedMessageIds: ReadonlySet<string>
    readonly unwithheldActive: ActiveRepresentationTable
    /** The creditable consumed-block summaries, decided by representation and priced by currency. */
    readonly consumedSummaries: string[]
    readonly removedIds: Set<string>
}

export function resolveRemovedMassRepresentation(
    state: SessionState,
    config: PluginConfig,
    rawMessages: WithParts[],
    manageableMessageIds: string[],
    consumedBlockIds: number[],
    activeBlocks?: ReadonlyMap<number, CompressSummary>,
): RemovedMassRepresentation | null {
    let removedCopy: WithParts[]
    let estimateState: SessionState
    let omittedMessageIds: ReadonlySet<string>
    let unwithheldActive: ActiveRepresentationTable
    // WHICH blocks are creditable is representation, so it is decided inside the try below; WHAT
    // they weigh is currency, so it is counted by the caller. Splitting the
    // two keeps both invariants: a representation failure returns null, and a counter failure is
    // never reported as a successful zero.
    let consumedSummaries: string[]
    try {
        const removedIds = new Set(manageableMessageIds)
        // Value the same certified blocks the public address resolves. The full-raw snapshot
        // is supplied by production staging; standalone callers derive it once, never from
        // the subset rendered below. Earlier staged consumption cannot earn the credit twice.
        const unavailable = new Set(state.stagedOps.flatMap((op) =>
            isBlockPrune(op) ? op.blocks.map((block) => block.blockId) :
                op.tool === "compress" ? op.consumedBlockIds : []))
        // Gate C B1 — the authoritative transcript, indexed once. It is the survival domain for
        // the subset render below (an operation's executor commonly sits outside the range being
        // removed) and the block domain when a caller supplied no certified map.
        const authoritativeRaw = buildRawMessageIndex(rawMessages)
        const blocks: ReadonlyMap<number, CompressSummary> = activeBlocks ?? (consumedBlockIds.length > 0
            ? deriveCurrentCompressionSnapshot(state, authoritativeRaw).view.activeBlocks : new Map<number, CompressSummary>())
        consumedSummaries = []
        for (const id of new Set(consumedBlockIds)) {
            const summary = blocks.get(id)
            if (summary && !unavailable.has(id)) consumedSummaries.push(summary.summary)
        }
        // (2) Removed messages at CURRENT representation: clone just those messages and run the
        //     real applyManagement() once with a disabled logger (no log pollution of the session daily file).
        // CP-ctx-101 C8 (review R3-B2): value the removed rows as the request carries them, without reasoning Core drops.
        const onlyRemoved = rawMessages.filter((mm) => removedIds.has(mm.info.id)).map(withoutDroppedReasoning)
        try {
            removedCopy = structuredClone(onlyRemoved)
        } catch {
            // Fallback: JSON round-trip (drops functions/undefined — fine for token counting).
            removedCopy = JSON.parse(JSON.stringify(onlyRemoved))
        }
        const appliedCallIndex = config.tools?.settings?.appliedCallPlaceholders !== false
            ? deriveAppliedCallIndex(state.outputAuthority, state.manage.regionRevisions,
                candidateCommitSurvival(authoritativeRaw, computeOrderedPartIdsFingerprint))
            : undefined
        // No attributable author means no input-form decision and no new counter dependency
        // for keyless/legacy valuation callers. Any decision resolves over FULL raw, never the
        // clone below, before either view can be rewritten.
        const overflowCounter = appliedCallIndex && appliedCallIndex.size > 0
            ? resolveStepOverflowCounter(state, config, rawMessages) : undefined
        const stagedEstimate =
            buildStagedEstimateState(state, removedIds, authoritativeRaw)
        estimateState = stagedEstimate.state
        // Speculative: `removedCopy` is a SUBSET of the conversation, so a block anchored
        // outside it is out of scope rather than anchor loss (CJ-7 fires before model
        // conversion, and this is not that). CP-ctx-051 §4.6's overlay carries earlier staged
        // compress omissions only through this stack-scoped hypothetical render.
        //
        // `speculativeSurvivalSource` keeps the two domains apart: the subset is what gets
        // rendered and counted, the authoritative transcript is what decides whether an
        // existing operation's commit still stands. Without it, an exact prune/distill executed
        // from a message outside this range read as dead and its already-replaced raw body was
        // priced back into both M and L (Gate C B1).
        //
        // `preManagementClassifications` is the SECOND domain with the same shape, and Gate C
        // re-audit R1-C is the proof that it needed the same treatment (B1 fixed survival and left
        // this open). Correlating an async callback to its Task-start stub is a fact about the
        // TRANSCRIPT, not about the range being removed. Classified from the subset clone, a
        // callback whose stub sits outside the range simply fails to classify, the canonical region
        // writer skips the uncorroborated record, and the clone keeps its RAW body — so a committed
        // refinement is priced at the bytes it already replaced, in both currencies.
        //
        // The error is NOT one-directional, which is why this is closed rather than documented: a
        // shrinking refinement over-states the compress's saving, and because the applied baseline
        // SUBTRACTS that saving, an over-stated saving under-states the remaining context —
        // measured at an L base of 89,901 where 99,886 was correct. A growing refinement reaches
        // the opposite sign. The earlier note here claiming this residue "remains an
        // over-statement — never an under-statement" conflated saving with remaining count.
        //
        // Gated on the region journal for the reason `applyManagement` gates its own use of this
        // input: with no region revisions the verdict is never consulted, and a full-transcript
        // classification pass per compress staging would be paid for nothing.
        const estimateSnapshot = applyManagement(
            estimateState,
            new Logger(false),
            config,
            removedCopy,
            {
                speculative: true,
                overflowCounter,
                speculativeOmissionOverlay: stagedEstimate.speculativeOmissionOverlay,
                speculativeSurvivalSource: authoritativeRaw,
                appliedCallIndex,
                preManagementClassifications:
                    Object.keys(estimateState.manage.regionRevisions).length > 0
                        ? classifyAsyncCallbacks(rawMessages)
                        : undefined,
            },
        )
        omittedMessageIds = estimateSnapshot.view.omittedMessageIds
        // D2b: valuation consumes the same certified pre-presentation form that overflow's
        // reapply walk consumes. The resolver disables withholding in the active algebra; the
        // shared presentation seam then overlays the current withholding registry exactly once.
        unwithheldActive = estimateSnapshot.resolveUnwithheldActive()
    } catch {
        return null
    }
    return {
        estimateState,
        removedCopy,
        omittedMessageIds,
        unwithheldActive,
        consumedSummaries,
        removedIds: new Set(manageableMessageIds),
    }
}

export function computeLiveRemoved(
    state: SessionState,
    config: PluginConfig,
    rawMessages: WithParts[],
    manageableMessageIds: string[],
    consumedBlockIds: number[],
    activeBlocks?: ReadonlyMap<number, CompressSummary>,
): {
    liveRemoved: number
    consumedSummaryTokens: number
    removedComponents: PricedRemovedMass
    removedByMessage: ReadonlyMap<string, PricedRemovedMass>
} | null {
    const counter = selectedBodyCounter(state)
    const representation = resolveRemovedMassRepresentation(
        state,
        config,
        rawMessages,
        manageableMessageIds,
        consumedBlockIds,
        activeBlocks,
    )
    if (!representation) return null
    const { estimateState, removedCopy, omittedMessageIds, unwithheldActive, consumedSummaries, removedIds } =
        representation
    const consumedSummaryTokens = countBody(counter, consumedSummaries)
    // CP-ctx-058 L6b — THE FIFTH AND LAST `unwrapCounter` TWIN SITE WAS HERE. It asked whether the
    // selected counter was the same OBJECT as the Claude-2 twin, so that one count could serve
    // both when they coincided. With no twin there is no coincidence to detect and no second
    // `countBody(legacy, …)` to skip.
    // Gate C re-audit 3 — NO same-batch region subtraction. The compress is valued at the
    // COMMITTED representation of everything it removes; a same-batch region operation on a
    // callback inside the range is disposed of by subsumption at compile, not by adjusting this
    // figure. Subtracting the operation's carried pair here made this stored value depend on
    // queue membership at staging time, which later insertion (`a₀ = 0`), last-write-wins
    // replacement (`a₀ ≠ a₁`) and partial supersession all falsify — and no apply-time scan of
    // current membership can recover what was absorbed, because the old value is not observable
    // from the surviving array. Removing the dependency is what makes the figure queue-independent
    // and therefore correct under every one of those transitions.
    const requestModel = selectReplayedRequestModel(rawMessages, state.requestContext?.servingModel)
    const collected = collectRemovedMass(
        estimateState,
        removedIds,
        removedCopy,
        omittedMessageIds,
        unwithheldActive,
        requestModel,
    )
    const priced = priceRemovedMass(collected, counter)
    const removedComponents = { ...priced, ordinary: priced.ordinary + consumedSummaryTokens }
    const removedByMessage = new Map<string, PricedRemovedMass>()
    for (const message of removedCopy) {
        if (!removedIds.has(message.info.id)) continue
        removedByMessage.set(
            message.info.id,
            priceRemovedMass(
                collectRemovedMass(
                    estimateState,
                    new Set([message.info.id]),
                    [message],
                    omittedMessageIds,
                    unwithheldActive,
                    requestModel,
                ),
                counter,
            ),
        )
    }
    const liveRemoved =
        removedComponents.ordinary + removedComponents.reasoning + removedComponents.framing
    return { liveRemoved, consumedSummaryTokens, removedComponents, removedByMessage }
}

/**
 * CP-040 §3.5.2 — the region half of "a compress values its range at the queue's post-staged-op
 * representation" (adversarial audit F2).
 *
 * THE DOUBLE COUNT THIS REVERSES. A staged region operation's `plannedDelta` is the complete-part
 * saving it will land (`prune-shared.ts`, `beforeTokens − afterTokens`). If a later compress range
 * covers that callback's message, `sumRemovedMessages` counts the message's text part at its
 * PRE-operation size, so the queue's summed `plannedTokens` claims the same bytes twice —
 * measured at 2,420 + 2,392 = 4,812 for a true saving of 2,420. Direction is over-statement only
 * and nothing about what is REMOVED changes, but the figure is read by an agent deciding whether a
 * queue recovers enough capacity, which is exactly the judgment that must not be inflated.
 *
 * WHY THIS AND NOT AN `extractDistillReplacements`-STYLE SEED. The tool-output analogue closes by
 * seeding the staged post-operation text so the speculative `applyManagement` pass renders it. A
 * region cannot be seeded that way reliably: the canonical writer must CLASSIFY the callback
 * first, and `computeLiveRemoved` clones only the messages the compress removes — so whenever the
 * correlated Task-start stub sits outside that subset the seed would silently do nothing
 * (`apply-management.ts`, KNOWN IMPRECISION). Subtracting the operation's own carried pair needs
 * no correlation at all.
 *
 * IT REVERSES THE ADDITION RATHER THAN RE-MEASURING, the discipline `measureMessageTokensFor`
 * already states: the credit is built from the very `beforeTokens`/`afterTokens` the operation's
 * `plannedDelta` was derived from, so the compress term and the region term cannot disagree about
 * what the region weighs, and partial supersession (`removeSupersededRegion`) moves both together.
 *
 * EXACT IN BOTH CASES since Gate C re-audit R1-C. With no committed revision the clone counts the
 * raw part text, which IS `beforeTokens`' basis, so the subtraction yields exactly `afterTokens`.
 * With a committed revision the clone counts the canonical text — unconditionally now, because
 * `computeLiveRemoved` supplies the AUTHORITATIVE correlation verdict, so the callback classifies
 * whether or not its Task-start stub fell inside the removed subset.
 *
 * The former qualifier here — that where the stub fell outside, the residue "remains an
 * over-statement — never an under-statement" — was WRONG IN BOTH HALVES and is recorded rather
 * than quietly dropped. It was not one-directional: a shrinking refinement over-states the
 * saving and a growing one under-states it. And an over-stated SAVING is not the safe direction,
 * because the applied baseline subtracts it, so the remaining context is under-stated — measured
 * at an L base of 89,901 where 99,886 was correct. Saving and remaining count are not the same
 * quantity, and only the latter is what the model input limit is compared against.
 *
 * BOTH REGION VARIANTS, verified rather than assumed: `StagedRegionExtractDistillOperation` holds
 * one `StagedRegionTarget` and `StagedRegionPruneOperation` holds an array of them, and the pair
 * is defined on the shared target type — so extract-distill is not a lookalike that happens to
 * work, it is the same carried measurement.
 *
 * SCOPED BY `parentMessageId`. A staged region whose callback is NOT in this compress's removal
 * set is not double counted by it and must keep its full delta.
 */
// `stagedRegionCreditWithin` was DELETED by Gate C re-audit 3. It reversed a staged region's
// carried pair out of a covering compress's valuation, which was correct only while the queue
// present at application matched the queue present at staging. Late insertion, last-write-wins
// replacement, and partial supersession all break that premise, and the absorbed value is not
// recoverable from the surviving array — so the dependency is removed rather than tracked. A
// same-batch region inside the range is now disposed of by subsumption at compile.

/**
 * Gate C re-audit 3 (C3-B1/C3-B2) — the staged overlay is scoped to what SURVIVES this compress.
 *
 * `removedIds` are the messages this compress removes, and `raw` locates each staged target's
 * parent. A staged prune or extract-distill on an output INSIDE that set is deliberately NOT
 * overlaid: its replacement can never exist, because the message carrying it is about to leave
 * the request entirely. Overlaying it made the compress price a temporary form — the defect that
 * produced BOTH signs of the subsumed-prune residual (+112 for a large output, −8 for a short one
 * whose stub exceeds its body, −384 across 48 short outputs) — and made the compress's stored
 * valuation depend on queue membership at staging time, which later insertion, last-write-wins
 * replacement, and partial supersession all falsify.
 *
 * With the overlay scoped this way the compress's removed mass is a function of the COMMITTED
 * representation alone. It no longer changes when the queue changes, so nothing has to be frozen
 * at staging and no absorbed-value provenance has to be carried: the same-batch operation is
 * disposed of by `intentDispositions`' subsumption rule instead, which is derived from the
 * surviving effective set at compile.
 */
function buildStagedEstimateState(
    state: SessionState,
    removedIds: ReadonlySet<string>,
    raw: RawMessageIndex,
): {
    state: SessionState
    speculativeOmissionOverlay: ReadonlySet<string>
} {
    /** True when this target leaves with its parent, so no staged form of it can ever render. */
    const removedWithParent = (callId: string): boolean => {
        const parent = raw.toolsByCallId.get(callId)?.parentMessageId
        return parent !== undefined && removedIds.has(parent)
    }
    const manage = {
        ...state.manage,
        // Speculative valuation must see the SAME output representations the real path
        // would, so it carries the live journal rather than an empty one. Shallow-copied:
        // this builder layers staged ops onto its clone, and a future edit that appended a
        // revision here must not write through to live state.
        // CP-040 §3.5.2 — carried for the reason the line above gives, applied to the sibling
        // class: a speculative valuation that saw an EMPTY region journal would price an
        // already-pruned callback at its raw body and report a saving that cannot land twice.
        // Shallow-copied on the same terms, so a future edit here cannot write through.
        regionRevisions: { ...state.manage.regionRevisions },
        regionEvidence: { ...state.manage.regionEvidence },
    }
    const outputAuthority = structuredClone(state.outputAuthority)
    const overlay = (callId: string, representation: import("../state/types").ToolRepresentation): void => {
        const revision: import("../state/types").ToolRevision = {
            representation, commit: { kind: "legacy-unanchored" },
            source: representation.kind === "prune" ? "prune" : "extract-distill",
        }
        const stream = outputAuthority.outputs.revisions[callId]
        if (stream) stream.revisions.push(revision)
        else outputAuthority.outputs.revisions[callId] = { renderFrom: 0, revisions: [revision] }
    }
    const speculativeOmissionOverlay = new Set<string>()

    for (const op of state.stagedOps) {
        if (isBlockPrune(op)) {
            // Block consumption credit is excluded by computeLiveRemoved from its full-raw
            // certified map. No summary cache or invented durable record in this subset view.
        } else if (isRegionPrune(op) || isRegionExtractDistill(op)) {
            // CP-040 §3.5.2 — a staged region operation contributes to NEITHER collection, and
            // that is correct rather than an omission: the local `outputAuthority` clone's
            // revisions (written by `overlay()` above — CP-ctx-054's successor to the retired
            // `manage.toolIds`) and the stack-scoped `speculativeOmissionOverlay` record what the
            // queue REMOVES, and a region operation
            // removes nothing at either scale. The callback message survives, its part survives,
            // and only the interior of one tag changes (§4.5).
            //
            // AND THERE IS NO LONGER A VALUATION GAP TO CLOSE HERE (Gate C re-audit 3). This
            // block used to explain that `computeLiveRemoved` subtracted the operation's own
            // carried `beforeTokens − afterTokens` instead, via `stagedRegionCreditWithin`. That
            // helper is deleted: reversing a staged pair out of a covering compress is correct
            // only while the queue at application matches the queue at staging, and late
            // insertion, last-write-wins replacement and partial supersession each falsify that.
            //
            // The rule now is simply that a compress prices the COMMITTED representation of what
            // it removes. A same-batch region on a callback inside the range needs no adjustment
            // to that figure at all, because subsumption at compile gives the region zero count
            // effect and zero credit in both currencies. A region OUTSIDE every compress range is
            // unaffected and keeps its full delta. Either way this branch's first paragraph still
            // stands: a region operation belongs in neither collection.
        } else if (op.tool === "prune") {
            for (const callID of op.callIDs) {
                if (removedWithParent(callID)) continue
                overlay(callID, { kind: "prune" })
            }
        } else if (op.tool === "extract-distill") {
            if (!removedWithParent(op.callID)) {
                overlay(op.callID, { kind: "extract-distill", text: op.replacementText })
            }
        } else {
            for (const callID of op.manageableToolIds) {
                overlay(callID, { kind: "prune" })
            }
            for (const messageId of op.manageableMessageIds) {
                speculativeOmissionOverlay.add(messageId)
            }
        }
    }

    return {
        state: {
            ...state,
            manage,
            outputAuthority,
        },
        speculativeOmissionOverlay,
    }
}

/**
 * Post-op live estimate (signed): when the new summary exceeds what it replaced,
 * liveRemoved − newSummaryTokens < 0 ⇒ result > lastTokens (growth shown — HIGH-4). The max(0,…)
 * floor guards only impossible over-removal (the removed-message delta ≤ the conversation).
 */
export function computeApproxNewTokens(
    lastTokens: number,
    liveRemoved: number,
    newSummaryTokens: number,
): number {
    return Math.max(0, lastTokens - liveRemoved + newSummaryTokens)
}

/**
 * Lifetime managed-token credit (clamped): a cumulative managed total should never tick negative
 * on a growth op. (The post-op estimate stays signed so growth is still surfaced.)
 */
export function computeLifetimeCredit(liveRemoved: number, newSummaryTokens: number): number {
    return Math.max(0, liveRemoved - newSummaryTokens)
}
