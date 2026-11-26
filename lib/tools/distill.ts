import { tool } from "../host/tool"
import { configuredTool, semanticToolInList } from "../host/tool-binding"
import type { ManageToolContext } from "./types"
import type { WithParts, ManageOrigin, SessionState, ToolParameterEntry } from "../state"
import { policyReadSnapshot } from "../state/current-compression"
import { getCurrentParams } from "../token-utils"
import { formatSignedTopologyTokens } from "../messages/topology-surface"
import { formatTokenCount as formatTokens } from "../ui/utils"
import { getLastUserMessage } from "../shared-utils"
import { getFilePathsFromParameters, isProtected } from "../protected-file-patterns"
import { sendDistillNotification } from "../ui/notification"
import { loadPrompt } from "../prompts"
import { invocationCallId, resolveAuthoredKey, stageOperation } from "../state/staged-queue"
import { isAppliedCallPlaceholder } from "./compress-utils"
import { recomposeStagedPlan } from "../state/bind"
import { resolveQueueCurrencyIdentity } from "../messages/overflow-protection"
import {
    buildQueuedProjectionLines,
    formatQueuedCompressSubsumptionNotes,
    formatSupersessionNotes,
} from "./queue-result"
import {
    activeOutputFor,
    buildAsyncRegionContext,
    buildManagementActiveView,
    exposedRegionForMessage,
    materializeRegionRef,
} from "../messages/target-classification"
import type { AsyncRegionContext } from "../messages/target-classification"
import { parseCompoundRef, regionGrantKey } from "../messages/utils"
import { bodyToolLane, createToolOutputRefResolver } from "../messages/tool-output-ref-resolution"
import { parseMessageRef } from "../ref-grammar"
import { getManageableRegionBody } from "../messages/async-task-return"
import {
    PHASE_GATE_REFUSAL,
    regionAbsenceReject,
    regionAuthorityReject,
    regionMatrixReject,
    scaleMismatchReject,
} from "./manage-rejects"
import type { StagedRegionTarget } from "../state/types"
import { getManageableBody } from "../messages/active-representation"
import { countBody, selectedBodyCounter } from "../state/ordinary-accounting"
import {
    authorityReject,
    identityReject,
    matrixReject,
    protectedFileReject,
    stepHeldReject,
    userMessageReject,
} from "./manage-rejects"
import { isStepHeldToolRef } from "../messages/step-hold"
import { stepChronology } from "../state/utils"
import { reRefinementGrantRequired, type ManagedContentProtection } from "../messages/body-protected"

const EXTRACT_DISTILL_DESCRIPTION = loadPrompt("extract-distill-tool-spec")

/**
 * The per-target refusal for a distillation that is wholly an applied-call placeholder (CP-ctx-082
 * C2 / DD-7; text revised by CP-ctx-087 C12). Its opening sentence is CP-ctx-082's, byte for byte.
 * It carries compress's facts (what a placeholder marks; what the field stages; write it in full
 * on a retry) without the block-ID clause, since extract-distill allocates none, and says nothing
 * about how applied calls are displayed. A target may carry extractions too, and its distillation
 * then covers what they leave, hence "or of what its extractions leave". It quotes no placeholder.
 * Valid sibling targets still stage, so it carries no "nothing staged" suffix.
 */
export const DISTILL_PLACEHOLDER_COPY_REFUSAL = (ref: string): string =>
    `Target ${ref} not staged: its distillation holds an applied-call placeholder. A placeholder marks an earlier call whose text was applied; it is not a synthesis. \`distillation\` stages a synthesis of this target, or of what its extractions leave. Write that synthesis in full, including on retries.`

// --- Boundary String Matching (SPEC §12.3) ---

interface BoundaryMatch {
    index: number
    matchLength: number
}

/**
 * Find a boundary string within content using priority matching:
 * exact → case-insensitive. Returns the match position or an error.
 * Ambiguity check: if boundary matches multiple locations → error.
 */
export function findBoundary(content: string, boundary: string): BoundaryMatch | { error: string } {
    // Priority 1: Exact match
    const exactIdx = content.indexOf(boundary)
    if (exactIdx !== -1) {
        const secondIdx = content.indexOf(boundary, exactIdx + 1)
        if (secondIdx !== -1) {
            return { error: "multiple matches" }
        }
        return { index: exactIdx, matchLength: boundary.length }
    }

    // Priority 2: Case-insensitive
    const lowerContent = content.toLowerCase()
    const lowerBoundary = boundary.toLowerCase()
    const ciIdx = lowerContent.indexOf(lowerBoundary)
    if (ciIdx !== -1) {
        const secondCiIdx = lowerContent.indexOf(lowerBoundary, ciIdx + 1)
        if (secondCiIdx !== -1) {
            return { error: "multiple matches (case-insensitive)" }
        }
        return { index: ciIdx, matchLength: boundary.length }
    }

    return { error: "not found" }
}

// --- Extraction Execution ---

interface ExtractionRange {
    text: string
    startIdx: number
    endIdx: number
}

/**
 * Execute all extraction ranges against a tool output's content.
 * All-or-nothing: if ANY range fails, returns an error and no ranges are applied.
 */
export function executeExtractions(
    content: string,
    extractions: Array<{ startString: string; endString: string }>,
): { ranges: ExtractionRange[] } | { error: string; rangeIndex: number } {
    const ranges: ExtractionRange[] = []

    for (let i = 0; i < extractions.length; i++) {
        const { startString, endString } = extractions[i]

        const startResult = findBoundary(content, startString)
        if ("error" in startResult) {
            const detail =
                startResult.error === "not found"
                    ? "start boundary not found"
                    : "multiple matches for start boundary"
            return { error: detail, rangeIndex: i + 1 }
        }

        // Search for endString AFTER the start match
        const afterStart = content.slice(startResult.index + startResult.matchLength)
        const endResult = findBoundary(afterStart, endString)
        if ("error" in endResult) {
            const detail =
                endResult.error === "not found"
                    ? "end boundary not found"
                    : "multiple matches for end boundary"
            return { error: detail, rangeIndex: i + 1 }
        }

        const absoluteEndIdx =
            startResult.index + startResult.matchLength + endResult.index + endResult.matchLength
        ranges.push({
            text: content.slice(startResult.index, absoluteEndIdx),
            startIdx: startResult.index,
            endIdx: absoluteEndIdx,
        })
    }

    return { ranges }
}

// --- Replacement Text Construction ---

/**
 * Build the replacement text from extracted ranges and/or distillation.
 * Format follows SPEC §12.2 output structure deterministically.
 */
export function buildReplacementText(
    extractedRanges: ExtractionRange[] | undefined,
    distillation: string | undefined,
): string {
    let text = "[extract-distill output]\n\n"

    if (extractedRanges && extractedRanges.length > 0) {
        for (let i = 0; i < extractedRanges.length; i++) {
            if (i > 0) text += "\n"
            text += `Extracted:\n${extractedRanges[i].text}`
        }
    }

    if (distillation) {
        if (extractedRanges && extractedRanges.length > 0) {
            text += `\n\nDistilled remainder:\n${distillation}`
        } else {
            text += `Distilled:\n${distillation}`
        }
    }

    return text
}

// --- Result Tracking ---
//
// `findToolOutputContent` is retired here. It walked host raw for the target's output and
// returned `null` for three unrelated conditions — part absent, part nonterminal, output not
// a string — which is precisely why six causes collapsed into one reject string. §2.13's
// `getManageableBody`, gated on the §2.11 verdict, answers the same question truthfully and
// reads the ACTIVE body rather than the raw underneath it (defect 3).

interface TargetSuccess {
    ref: string
    callID: string
    description: string
    replacementText: string
    tokensSaved: number
    originalTokens: number
    replacementTokens: number
}

interface TargetFailure {
    ref: string
    message: string
}

// --- Tool Factory ---

/** A region target that passed resolution, authority, the matrix, and boundary matching. */
type RegionTargetSuccess = {
    ref: string
    target: StagedRegionTarget
    description: string
    replacementText: string
}

/**
 * CP-040 §4.5 (DR-5) — resolve and value one extract-distill target that names a region.
 *
 * BOUNDARY MATCHING RUNS ON THE REGION'S ACTIVE INTERIOR, and that scoping is the whole of this
 * function's care. `getManageableRegionBody` returns what the model currently sees INSIDE the
 * tag — the raw return, or an earlier distillation of it once one exists — never the envelope
 * and never hidden raw beneath an active revision. So a boundary string that occurs in the
 * `<task id=… state=…>` header, in either body tag, or in `</task>` does not match, exactly as a
 * string outside a tool output's body does not match today. That is a REQUIREMENT, not a
 * side effect: matching the envelope would let an extraction silently capture bytes the
 * operation is not permitted to replace.
 *
 * It is gated on the matrix for the sibling reason `getManageableBody` is: a pruned region's
 * stub must never be handed back as refinable content.
 */
function resolveRegionDistillTarget(
    state: SessionState,
    context: AsyncRegionContext,
    ref: string,
    taskBodyProtected: boolean,
    promotionEnabled: boolean,
    taskCompressAnchored: boolean,
    extractions: Array<{ startString: string; endString: string }> | undefined,
    distillation: string | undefined,
    protection: ManagedContentProtection,
): { ok: true; success: RegionTargetSuccess } | { ok: false; message: string } {
    const parsed = parseCompoundRef(ref)
    const messageRef = parsed?.messageRef ?? ref
    const rawMessageId = parsed ? state.messageRefs.byRef.get(parsed.messageRef) : undefined

    const resolved = materializeRegionRef(context, ref, rawMessageId, state.manage.regionEvidence)
    if (!resolved) return { ok: false, message: identityReject(ref) }

    const { resolution, active, integrityMismatch } = resolved
    if (resolution.kind === "absent") {
        return {
            ok: false,
            message: regionAbsenceReject(
                ref,
                resolution.reason,
                resolution.detail,
                resolution.exposedRegion,
            ),
        }
    }

    const { target } = resolution

    const grantKey = regionGrantKey(target.parentMessageId, target.partId, target.region)
    const granted = state.allPromoted || state.promotedCallIds.has(grantKey)
    // Raw body authority is S-governed. Under S=1 this refusal precedes every form-specific
    // response, so an ungranted protected region does not disclose its representation.
    if (taskBodyProtected && !granted) {
        return {
            ok: false,
            message: regionAuthorityReject(ref, messageRef, promotionEnabled, taskCompressAnchored),
        }
    }
    // Integrity is disclosed AFTER S, never before it. The verdict was computed at
    // materialization, but telling an ungranted S-protected target that its stored record is
    // contradicted would disclose a fact about its representation that the gate above exists to
    // withhold. Detecting and disclosing are separate acts, which is why the verdict rides the
    // result rather than being folded into `resolution.kind` upstream. S=0 or a granted target
    // reaches this refusal before the independent journal-body grant response below.
    if (integrityMismatch) {
        return { ok: false, message: regionAbsenceReject(ref, "integrity-mismatch") }
    }
    // An active distillation is re-refinable only through promotion, independent of S — while
    // `protectedDistilledOutputs` is on (CP-ctx-067 Part A); off, only S above can refuse it.
    if (reRefinementGrantRequired(active, protection) && !granted) {
        return {
            ok: false,
            message: regionAuthorityReject(ref, messageRef, promotionEnabled, taskCompressAnchored),
        }
    }

    const rejection = regionMatrixReject(ref, active, "extract-distill")
    if (rejection !== null) return { ok: false, message: rejection }

    // Narrowed on KIND first, so `canonicalPartText` below has no absent case. Unreachable
    // either way: the matrix reports `supported` only for these two forms, and
    // `getManageableRegionBody` is gated on that same verdict — but a `||` guard whose first
    // operand is not a type predicate narrows nothing, and the compiler was right to say so.
    if (active.kind !== "raw" && active.kind !== "journal-body") {
        return { ok: false, message: `${ref}: could not be resolved to a live region.` }
    }
    const originalContent = getManageableRegionBody(active, "extract-distill")
    if (typeof originalContent !== "string") {
        return { ok: false, message: `${ref}: could not be resolved to a live region.` }
    }

    let extractedRanges: ExtractionRange[] | undefined
    if (extractions && extractions.length > 0) {
        const extractionResult = executeExtractions(originalContent, extractions)
        if ("error" in extractionResult) {
            const specific = extractionResult.error.includes("multiple matches")
                ? "use more specific boundary strings"
                : "expand boundary strings with more surrounding context"
            // The two ways an agent gets THIS class wrong are different from the tool-output
            // pair, so the guidance names this class's own hazards: the envelope is not part of
            // the region, and an active distillation replaces what a re-distill must match.
            return {
                ok: false,
                message: `Extraction failed for ${ref} range ${extractionResult.rangeIndex}: ${extractionResult.error}. No changes applied to this target. Match the text exactly as it appears inside the ${target.region} region now — not the surrounding <task> envelope or its tags, and including the [extract-distill output] tag when present; ${specific}.`,
            }
        }
        extractedRanges = extractionResult.ranges
    }

    const replacementText = buildReplacementText(extractedRanges, distillation)
    const counter = selectedBodyCounter(state)
    const before = countBody(counter, active.canonicalPartText)
    const after = countBody(counter, resolution.prefix + replacementText + resolution.suffix)

    const description =
        extractedRanges && distillation
            ? `${extractedRanges.length} extraction${extractedRanges.length > 1 ? "s" : ""} + distillation`
            : extractedRanges
              ? `${extractedRanges.length} extraction${extractedRanges.length > 1 ? "s" : ""} only`
              : "distillation only"

    return {
        ok: true,
        success: {
            ref,
            description,
            replacementText,
            // COMPLETE-PART before/after (§3.5.3), not the interior in isolation: prefix and
            // suffix survive, so their tokenizer boundaries belong to the real delta. Valuing
            // the interior alone would report a saving the transformation cannot deliver.
            target: {
                regionKey: resolution.key,
                parentMessageId: target.parentMessageId,
                partId: target.partId,
                region: target.region,
                ref,
                // Same certified complete-part text CP-ctx-054 valued (`active.canonicalPartText`
                // and the reassembled successor), measured in the one selected currency.
                beforeTokens: before,
                afterTokens: after,
            },
        },
    }
}

export function createDistillTool(ctx: ManageToolContext): ReturnType<typeof tool> {
    return tool({
        description: EXTRACT_DISTILL_DESCRIPTION,
        args: {
            targets: tool.schema
                .array(
                    tool.schema.object({
                        id: tool.schema
                            .string()
                            .describe(
                                'Compound ref of the tool output (e.g., "msg0005-01NFqK"), or of a region of an asynchronous Task callback (e.g., "msg0042-task_result")',
                            ),
                        extractions: tool.schema
                            .array(
                                tool.schema.object({
                                    startString: tool.schema
                                        .string()
                                        .describe("Start boundary for extraction range"),
                                    endString: tool.schema
                                        .string()
                                        .describe("End boundary for extraction range"),
                                }),
                            )
                            .optional()
                            .describe(
                                "Extraction ranges selected per **Retention and readiness**, with unique boundary strings. Matching within each target is exact, then case-insensitive. All ranges must match before that target changes.",
                            ),
                        distillation: tool.schema
                            .string()
                            .optional()
                            .describe("Summary text for this target, per **Summary quality**."),
                    }),
                )
                .describe(
                    "Nonempty target list. Each target contains at least one extraction range, nonblank distillation, or both.",
                ),
        },
        async execute(args, toolCtx) {
            const { client, config, workingDirectory } = ctx
            const sessionId = toolCtx.sessionID
            // Session-scoped logger (DD-1/R1): tool-execution logs land in this
            // session's per-session daily file.
            const logger = ctx.logger.forSession(sessionId)
            const state = ctx.getState(sessionId)

            // Phase gate: management tools only during management phase (SPEC §5.4)
            if (!state.contextAwareness.managementPhaseActive) {
                throw new Error(PHASE_GATE_REFUSAL)
            }

            // Assume failure until successful processing
            state.lastManagementSucceeded = false

            try {
                logger.info("Extract-distill tool invoked")

                // Validate top-level args
                if (!args.targets || !Array.isArray(args.targets) || args.targets.length === 0) {
                    logger.debug("Extract-distill called without targets: " + JSON.stringify(args))
                    throw new Error(
                        "Missing targets. Provide at least one target with id and extractions/distillation.",
                    )
                }

                // Fetch messages for content access: the records bridge's fresh policy view,
                // which has already synced the tool cache over this population.
                const policyView = await ctx.readPolicyView(sessionId)
                const messages: WithParts[] = policyView.rawMessages

                const compression = policyReadSnapshot(state, messages, policyView.snapshot)
                const compressionOmittedMessageIds = compression.view.omittedMessageIds
                // The cache already values this population; body tools reuse its canonical
                // table. Missing refs still fail identity before the operation matrix.
                const activeView = buildManagementActiveView(state, messages, compression.raw.orderedToolCallIds, undefined, compression)

                // CP-ctx-066 P6(b) — does a ref that missed the map, or whose output missed the
                // tool cache, name an output still inside the step hold? The chronology is walked
                // lazily, at most once per call, and only when such a miss occurs.
                let holdChronology: ReturnType<typeof stepChronology> | undefined
                const refIsStepHeld = (ref: string, callID?: string): boolean =>
                    isStepHeldToolRef({
                        state,
                        config,
                        compression,
                        chronology: () =>
                            (holdChronology ??= stepChronology(
                                state,
                                messages,
                                compressionOmittedMessageIds,
                                { includeToolParts: true },
                            )),
                        ref,
                        callID,
                    })

                const successes: TargetSuccess[] = []
                // CP-ctx-053: the tool-output lane's counter, built once per call alongside the
                // single certified view above. L6b retired its legacy twin; one basis remains.
                const counter = selectedBodyCounter(state)
                const failures: TargetFailure[] = []
                // CP-040 §3.5.2 — the sibling collection. Separate from `successes` because a region
                // success carries no callID and stages a different record shape; merging them would
                // mean a `callID?: string` that every consumer has to interrogate.
                const regionSuccesses: RegionTargetSuccess[] = []
                // Built at most once per call (AM-7), and only when a region ref is actually
                // present — an ordinary tool-output call pays nothing for this lane.
                let regionContext: AsyncRegionContext | null = null
                // One identity resolver for the call (CP-ctx-061 DD-1), over the raw index the
                // compression snapshot already built; it chooses the lane and grants nothing.
                const refResolver = createToolOutputRefResolver({
                    messageIdsByRef: state.messageRefs.byRef,
                    raw: compression.raw,
                })
                let totalTokensSaved = 0
                const refsByCallID = new Map<string, string>()
                const stagedSuperseded: ReturnType<typeof stageOperation>["superseded"] = []
                const originMessageId = getLastUserMessage(messages)?.info.id || ""

                for (const target of args.targets) {
                    const ref = target.id
                    if (typeof target.distillation === "string" && isAppliedCallPlaceholder(target.distillation)) {
                        failures.push({ ref, message: DISTILL_PLACEHOLDER_COPY_REFUSAL(ref) })
                        continue
                    }

                    // Validate: at least one of extractions or distillation
                    const hasExtractions =
                        target.extractions &&
                        Array.isArray(target.extractions) &&
                        target.extractions.length > 0
                    const hasDistillation =
                        target.distillation &&
                        typeof target.distillation === "string" &&
                        target.distillation.trim() !== ""

                    if (!hasExtractions && !hasDistillation) {
                        failures.push({
                            ref,
                            message:
                                "At least one of extractions or distillation must be provided.",
                        })
                        continue
                    }

                    // CP-040 §3.5.2 — REGION DISPATCH, before the admission lookup below, because a
                    // region has no callID and so no `manageableIdMap` entry. But LOOKUP BEFORE KIND
                    // (CP-ctx-061 §3.1): a minted CallID fragment can be region-shaped (`a6_311`,
                    // `task_result`), so only a ref whose message holds no matching synchronous
                    // output takes this lane. Membership is then decided from classification
                    // evidence; an output ref goes on to the admission/protection checks below.
                    const lane = bodyToolLane(refResolver, ref)
                    if (lane === "ambiguous") {
                        // More than one output answers this fragment; no admission binding may
                        // choose between them (`bodyToolLane`).
                        failures.push({ ref, message: identityReject(ref) })
                        continue
                    }
                    if (lane === "region") {
                        if (!regionContext) regionContext = buildAsyncRegionContext(state, messages, undefined, compression)
                        const outcome = resolveRegionDistillTarget(
                            state,
                            regionContext,
                            ref,
                            semanticToolInList(config.tools.settings.protectedTools, "task"),
                            config.contextAwareness.promotion.enabled,
                            semanticToolInList(config.tools.compress.protectedTools, "task"),
                            hasExtractions ? target.extractions : undefined,
                            hasDistillation ? target.distillation : undefined,
                            config,
                        )
                        if (!outcome.ok) {
                            failures.push({ ref, message: outcome.message })
                            continue
                        }
                        // LAST-WRITE-WINS, not first — §10.6's contract is that two body operations
                        // against one callback yield LWW on one `AsyncRegionKey`, "exactly as for a
                        // tool output". This previously `continue`d on a key it had already seen,
                        // which collapsed TARGET identity into OPERATION identity: the second call
                        // may carry a different replacement, and a matching key is no evidence that
                        // no new decision exists. Probed before the repair — `FIRST, SECOND` in one
                        // call staged FIRST, while the same two in separate calls correctly left
                        // SECOND, so the queue's keyed LWW was live and only this pre-dedup defeated
                        // it.
                        //
                        // THE REASON THE DEDUP EXISTS SURVIVES, which is why this supersedes in place
                        // rather than dropping the guard: `normalizeDraft` deduplicates by key at
                        // stage time, but `totalTokensSaved` is summed HERE, so letting both reach the
                        // sum would double-count one region's saving. Superseding discounts the
                        // replaced operation's delta and keeps the surviving plan's, so the displayed
                        // total is computed from what will actually stage. Position is held so a
                        // repeat cannot reorder unrelated regions in the result.
                        const supersededIndex = regionSuccesses.findIndex(
                            (existing) =>
                                existing.target.regionKey === outcome.success.target.regionKey,
                        )
                        if (supersededIndex >= 0) {
                            const superseded = regionSuccesses[supersededIndex]
                            totalTokensSaved -=
                                superseded.target.beforeTokens - superseded.target.afterTokens
                            regionSuccesses[supersededIndex] = outcome.success
                        } else {
                            regionSuccesses.push(outcome.success)
                        }
                        totalTokensSaved +=
                            outcome.success.target.beforeTokens - outcome.success.target.afterTokens
                        logger.info("Extract-distill region target processed", {
                            ref,
                            region: outcome.success.target.region,
                            description: outcome.success.description,
                            beforeTokens: outcome.success.target.beforeTokens,
                            afterTokens: outcome.success.target.afterTokens,
                        })
                        continue
                    }

                    // §3.2's SCALE-MISMATCH cause, the sibling of the region dispatch above. A
                    // bare `msgNNNN` is not a missing tool output; the generic identity cause
                    // below would name no reachable target for a form that cannot carry one.
                    if (parseMessageRef(ref) !== null) {
                        if (!regionContext) regionContext = buildAsyncRegionContext(state, messages, undefined, compression)
                        const rawId = state.messageRefs.byRef.get(ref)
                        failures.push({
                            ref,
                            message: scaleMismatchReject(
                                ref,
                                "extract-distill",
                                exposedRegionForMessage(regionContext, rawId) ?? undefined,
                            ),
                        })
                        continue
                    }

                    // Resolve compound ref via manageableIdMap
                    const callID = state.manageableIdMap.get(ref)
                    if (!callID) {
                        // CP-ctx-066 P6(b): an output inside the step hold is absent from the map
                        // because the tool cache has not admitted it yet, so the refusal names the
                        // hold rather than denying the output exists.
                        failures.push({
                            ref,
                            message: refIsStepHeld(ref) ? stepHeldReject(ref) : identityReject(ref),
                        })
                        continue
                    }

                    // Defense-in-depth: re-check protection
                    const metadata = state.toolParameters.get(callID)
                    if (!metadata) {
                        logger.debug(
                            "Extract-distill: callID not in tool cache (stale manageableIdMap entry)",
                            { ref, callID },
                        )
                        failures.push({
                            ref,
                            message: refIsStepHeld(ref, callID)
                                ? stepHeldReject(ref)
                                : identityReject(ref),
                        })
                        continue
                    }

                    // C1 fix: honor allPromoted (reset) and promotedCallIds (promotion)
                    const allProtectedTools = config.tools.settings.protectedTools
                    if (
                        configuredTool(allProtectedTools, metadata.tool) &&
                        !state.allPromoted &&
                        !state.promotedCallIds.has(callID)
                    ) {
                        logger.debug("Extract-distill: rejecting protected tool", {
                            ref,
                            callID,
                            tool: metadata.tool,
                        })
                        failures.push({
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
                        logger.debug("Extract-distill: rejecting protected file path", {
                            ref,
                            callID,
                            tool: metadata.tool,
                            filePaths,
                        })
                        failures.push({ ref, message: protectedFileReject(ref) })
                        continue
                    }

                    // Protected user messages check
                    if (config.protectedUserMessages) {
                        const containingMessage = messages.find((msg) =>
                            (Array.isArray(msg.parts) ? msg.parts : []).some(
                                (part) => part.type === "tool" && part.callID === callID,
                            ),
                        )
                        if (containingMessage && containingMessage.info.role === "user") {
                            logger.debug("Extract-distill: rejecting user message tool output", {
                                ref,
                                callID,
                            })
                            failures.push({ ref, message: userMessageReject(ref) })
                            continue
                        }
                    }

                    // §2.11 gate. Every remaining cause — absent, nonterminal, bodyless,
                    // legacy-opaque, already-a-stub, part-removed, and each unsupported raw form
                    // — is one matrix verdict with its own truthful per-ref string, replacing the
                    // single `Invalid ref:` that stood for all of them.
                    const active = activeOutputFor(activeView, callID)
                    // CP-ctx-067 Part A review S1 — the re-refinement relation, asked of the form
                    // this target has NOW. Map admission asked it once, of the form at admission;
                    // an address minted for a raw output survives an in-phase application that
                    // distills it, so without this check a second refinement needed no grant.
                    // Same relation, grant and refusal as the region path and the tool-name
                    // check above; `allPromoted` is the reset's all-promoted state.
                    if (
                        reRefinementGrantRequired(active, config) &&
                        !state.allPromoted &&
                        !state.promotedCallIds.has(callID)
                    ) {
                        logger.debug("Extract-distill: rejecting ungranted re-refinement", {
                            ref,
                            callID,
                        })
                        failures.push({
                            ref,
                            message: authorityReject(
                                ref,
                                config.contextAwareness.promotion.enabled,
                                configuredTool(config.tools.compress.protectedTools, metadata.tool),
                            ),
                        })
                        continue
                    }
                    const rejection = matrixReject(ref, active, "extract-distill")
                    if (rejection !== null) {
                        logger.debug("Extract-distill: matrix rejected target", {
                            ref,
                            callID,
                            variant: active.kind,
                        })
                        failures.push({ ref, message: rejection })
                        continue
                    }

                    // Defect 3 (§2.13): boundaries match what the model currently SEES. For an
                    // already-distilled target that is the active distillation, never the raw
                    // output hidden underneath it — `getManageableBody` is gated on the same
                    // matrix verdict just taken, so it cannot hand back a stub or an overlay.
                    const originalContent = getManageableBody(active, "extract-distill")
                    if (typeof originalContent !== "string") {
                        logger.debug("Extract-distill: supported target exposes no string body", {
                            ref,
                            callID,
                            variant: active.kind,
                        })
                        failures.push({ ref, message: identityReject(ref) })
                        continue
                    }

                    // Process extractions if provided (all-or-nothing per target)
                    let extractedRanges: ExtractionRange[] | undefined
                    if (hasExtractions) {
                        const extractionResult = executeExtractions(
                            originalContent,
                            target.extractions!,
                        )
                        if ("error" in extractionResult) {
                            // §4.15.6 — the failure moment is the home of match guidance, and
                            // E-2's standing-prose version was withdrawn in its favour: an agent
                            // needs to know WHAT to match against exactly when its match just
                            // failed, not as background prose it read long before. The two tags
                            // are named because they are the two ways an agent gets this wrong —
                            // matching the raw body under an active distillation (the tag is
                            // present and matchable), or matching the `<icm-id>` tag, which is
                            // request presentation and never part of the body (AM-4).
                            //
                            // `${specific}` is lower-case and unterminated: it now completes this
                            // sentence rather than standing as its own.
                            const specific = extractionResult.error.includes("multiple matches")
                                ? "use more specific boundary strings"
                                : "expand boundary strings with more surrounding context"
                            failures.push({
                                ref,
                                message: `Extraction failed for ${ref} range ${extractionResult.rangeIndex}: ${extractionResult.error}. No changes applied to this target. Match the text exactly as it appears in the output now — including the [extract-distill output] tag when present, not the trailing <icm-id> tag; ${specific}.`,
                            })
                            continue
                        }
                        extractedRanges = extractionResult.ranges
                    }

                    // Build replacement text
                    const replacementText = buildReplacementText(
                        extractedRanges,
                        hasDistillation ? target.distillation : undefined,
                    )

                    // Estimate token savings — CP-ctx-053 values the SAME certified body
                    // (`getManageableBody(active, ...)`) and successor text, in the one selected
                    // currency since L6b retired the twin.
                    const originalTokens = countBody(counter, originalContent)
                    const replacementTokens = countBody(counter, replacementText)
                    const saved = originalTokens - replacementTokens
                    totalTokensSaved += saved
                    refsByCallID.set(callID, ref)

                    // Build description for result
                    let description = ""
                    if (hasExtractions && hasDistillation) {
                        description = `${extractedRanges!.length} extraction${extractedRanges!.length > 1 ? "s" : ""} + distillation`
                    } else if (hasExtractions) {
                        description = `${extractedRanges!.length} extraction${extractedRanges!.length > 1 ? "s" : ""} only`
                    } else {
                        description = "distillation only"
                    }

                    successes.push({
                        ref,
                        callID,
                        description,
                        replacementText,
                        tokensSaved: saved,
                        originalTokens,
                        replacementTokens,
                    })

                    logger.info("Extract-distill target processed", {
                        ref,
                        callID,
                        description,
                        originalTokens,
                        replacementTokens,
                        saved,
                    })
                }

                // At least one success in EITHER domain means the operation succeeded. Both gates
                // widen together: a region-only call is a successful call, and leaving these keyed
                // on `successes` alone would report it as a total failure while its record staged.
                const anySuccess = successes.length > 0 || regionSuccesses.length > 0
                if (!anySuccess) {
                    // CP-ctx-087 C7: a call that stages nothing fails as an error, as prune's does
                    // (`prune-shared.ts`, "failed for all targets"), with the text it used to return.
                    // Thrown before the queue, plan, notification and timestamp writes below; the catch
                    // sets the retry flag and does not write `lastManagementSucceeded` again.
                    throw new ExtractDistillTotalFailure(
                        [
                            "Extract-distill failed for all targets:",
                            ...failures.map((f) => `Failed: ${f.message}`),
                        ].join("\n"),
                    )
                }
                if (anySuccess) {
                    state.lastManagementSucceeded = true

                    // §2.14 authored position, resolved ONCE for the whole call: one
                    // extract-distill invocation stages one operation per target, and §6.1
                    // expects a single authored key to yield several target revisions.
                    const authoredKey =
                        resolveAuthoredKey(
                            messages,
                            toolCtx.messageID,
                            "extract-distill",
                            invocationCallId(toolCtx),
                        ) ?? undefined

                    // CP-040 §3.5.2 — one record per region target, mirroring the tool-output loop
                    // below. `origins` is empty rather than fabricated: `ManageOrigin` is keyed by
                    // callID and a region has none, the same ruling the block prune records.
                    for (const s of regionSuccesses) {
                        // CP-ctx-065: entry preceded awaits; empty execution may have closed it.
                        if (!state.contextAwareness.managementPhaseActive) {
                            throw new Error(PHASE_GATE_REFUSAL)
                        }
                        const staged = stageOperation(state, {
                            tool: "extract-distill",
                            region: s.target,
                            replacementText: s.replacementText,
                            plannedDelta: s.target.beforeTokens - s.target.afterTokens,
                            origins: new Map(),
                            authoredKey,
                        })
                        stagedSuperseded.push(...staged.superseded)
                        logger.debug("Operation staged", {
                            tool: "extract-distill",
                            seq: staged.operation.seq,
                            region: s.target.region,
                            plannedTokens: s.target.beforeTokens - s.target.afterTokens,
                            superseded: staged.superseded.length,
                        })
                    }

                    for (const s of successes) {
                        const origins = new Map<string, ManageOrigin>()
                        if (originMessageId) {
                            origins.set(s.callID, {
                                source: "extract-distill",
                                originMessageId,
                            })
                        }
                        if (!state.contextAwareness.managementPhaseActive) {
                            throw new Error(PHASE_GATE_REFUSAL)
                        }
                        const staged = stageOperation(state, {
                            tool: "extract-distill",
                            callID: s.callID,
                            replacementText: s.replacementText,
                            originalTokens: s.originalTokens,
                            replacementTokens: s.replacementTokens,
                            plannedDelta: s.tokensSaved,
                            origins,
                            authoredKey,
                        })
                        stagedSuperseded.push(...staged.superseded)
                        logger.debug("Operation staged", {
                            tool: "extract-distill",
                            seq: staged.operation.seq,
                            callID: s.callID,
                            plannedTokens: s.tokensSaved,
                            superseded: staged.superseded.length,
                        })
                    }
                }

                // §5.3 row 1 — ONE tool call is one plan revision, so the plan recomposes once
                // after the whole batch has staged rather than per target. A multi-target
                // extract-distill stages one record per target (that is what `Queue executed
                // count=N` counts), but the agent made a single decision, and `planGeneration`
                // must date plan revisions rather than count staged records.
                if (anySuccess) {
                    policyView.retainQueueBasis()
                    recomposeStagedPlan(
                        state,
                        messages,
                        resolveQueueCurrencyIdentity(state, config, messages),
                    )
                }

                if (failures.length > 0) {
                    state.turnHasUnresolvedManagementRetry = true
                }

                // Toolbox output: surface the validated queued plan in the user-visible channel.
                //
                // CP-040 §3.5.2 — GATED ON `anySuccess`, NOT ON `successes`. The former gate meant a
                // REGION-ONLY call sent no rich notification at all: the user-visible channel went
                // silent for work that had in fact staged, and a MIXED call reported only its
                // callID targets, under-stating the plan it had just made.
                //
                // The regions join the SAME array rather than getting a second call. Its element
                // type carries `ref` and treats `callID` as optional, so a region renders through
                // `formatDistilledItemsList`'s ref arm — the compound ref IS its display form
                // (§4.2), so nothing is lost by having no metadata. One call also keeps the header's
                // target count and planned total over the whole plan; two calls would print two
                // partial headers for one agent decision.
                //
                // NOT SYMMETRIC WITH PRUNE, and that asymmetry is structural rather than an
                // oversight. `sendPruneNotification` takes a bare `string[]` of call IDs and resolves
                // every one through `toolMetadata`, so a region has no slot to occupy and no truthful
                // rendering to fall back to — which is why `stageRegionPrune` records skipping it as
                // a determination. This notification's element type already carries the ref, so the
                // region has both.
                if (anySuccess) {
                    const distillToolMetadata = new Map<string, ToolParameterEntry>()
                    for (const s of successes) {
                        const md = state.toolParameters.get(s.callID)
                        if (md) distillToolMetadata.set(s.callID, md)
                    }
                    const distillParams = getCurrentParams(state, messages, logger)
                    await sendDistillNotification(
                        client,
                        logger,
                        config,
                        state,
                        sessionId,
                        [
                            ...successes,
                            // Valued over the COMPLETE canonical part, matching the result line at
                            // §3.5.3: the envelope survives the operation, so the interior's
                            // before/after would advertise a reduction the queue cannot deliver.
                            ...regionSuccesses.map((s) => ({
                                ref: s.ref,
                                description: s.description,
                                tokensSaved: s.target.beforeTokens - s.target.afterTokens,
                                originalTokens: s.target.beforeTokens,
                                replacementTokens: s.target.afterTokens,
                            })),
                        ],
                        distillToolMetadata,
                        workingDirectory,
                        distillParams,
                    )
                }

                state.contextAwareness.lastManagementTimestamp = Date.now()

                // Build result string. At least one target staged: a call that staged none threw above.
                let result = `Queued extract-distill for ${successes.length + regionSuccesses.length} target(s):`
                for (const s of successes) {
                    result += `\n- ${s.ref}: ~${formatTokens(s.originalTokens, false)} → ~${formatTokens(s.replacementTokens)} planned`
                }
                // The same line shape, over the COMPLETE canonical part rather than the body:
                // the envelope survives, so reporting the interior's before/after would show a
                // reduction larger than the one the queue will actually deliver (§3.5.3).
                for (const s of regionSuccesses) {
                    result += `\n- ${s.ref}: ~${formatTokens(s.target.beforeTokens, false)} → ~${formatTokens(s.target.afterTokens)} planned`
                }

                for (const f of failures) {
                    result += `\nFailed: ${f.message}`
                }

                result += `\nPlanned reduction: ~${formatSignedTopologyTokens(totalTokensSaved)}.`
                result += `\n${buildQueuedProjectionLines(state, config, messages).join("\n")}`
                const notes = [
                    ...formatSupersessionNotes(stagedSuperseded, refsByCallID),
                    ...formatQueuedCompressSubsumptionNotes(
                        state,
                        successes,
                        "extract-distill",
                        regionSuccesses.map((s) => ({
                            ref: s.ref,
                            parentMessageId: s.target.parentMessageId,
                        })),
                    ),
                ]
                if (notes.length > 0) {
                    result += `\n${notes.join("\n")}`
                }

                // Staged records are process-local; v2 saves no sidecar (CP-ctx-074 S-31).
                return result
            } catch (error) {
                // The call's entry cleared the shared success latch (`:420`, before the awaited read). The
                // all-failed throw does not write it again, as its returned result did not before C7, so a
                // sibling call's success during the read stands: C7 changes the call's status, not the
                // Tier-3 sunset (CP-ctx-087 §3). Every other error resets the latch, as before.
                if (!(error instanceof ExtractDistillTotalFailure)) state.lastManagementSucceeded = false
                state.turnHasUnresolvedManagementRetry = true
                throw error
            }
        },
    })
}

/** CP-ctx-087 C7: an extract-distill call that staged nothing. Its `name` stays "Error". */
class ExtractDistillTotalFailure extends Error {}
