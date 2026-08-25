import { tool } from "@opencode-ai/plugin"
import type { ManageToolContext } from "./types"
import type { WithParts, ManageOrigin, ToolParameterEntry } from "../state"
import { ensureSessionInitialized } from "../state"
import { syncToolCache } from "../state/tool-cache"
import { markPersistPending, saveSessionState } from "../state/persistence"
import { countTokens, getCurrentParams } from "../token-utils"
import { formatTokenCount } from "../messages/inject"
import { formatTokenCount as formatTokens } from "../ui/utils"
import { getLastUserMessage } from "../shared-utils"
import { getFilePathsFromParameters, isProtected } from "../protected-file-patterns"
import { sendDistillNotification } from "../ui/notification"
import { loadPrompt } from "../prompts"
import { resolveAuthoredKey, stageOperation } from "../state/staged-queue"
import { recomposeStagedPlan } from "../state/bind"
import { resolveQueueCurrencyIdentity } from "../messages/overflow-protection"
import {
    buildQueuedProjectionLines,
    formatQueuedCompressSubsumptionNotes,
    formatSupersessionNotes,
} from "./queue-result"
import { activeOutputFor, buildManagementActiveView } from "../messages/target-classification"
import { getManageableBody } from "../messages/active-representation"
import {
    authorityReject,
    identityReject,
    matrixReject,
    protectedFileReject,
    userMessageReject,
} from "./manage-rejects"

const EXTRACT_DISTILL_DESCRIPTION = loadPrompt("extract-distill-tool-spec")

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
                                'Compound ref from the <manageable-outputs> list (e.g., "msg0005-01NFqK")',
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
                            .describe("One or more extraction ranges — each extracted verbatim"),
                        distillation: tool.schema
                            .string()
                            .optional()
                            .describe(
                                "Relevance-filtered replacement for non-extracted content or full output",
                            ),
                    }),
                )
                .describe(
                    "Tool outputs to manage, each combining extraction ranges and/or distillation",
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
                throw new Error("Invalid ICM tool use; respect phase boundaries.")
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

            // Fetch messages for content access
            const messagesResponse = await client.session.messages({
                path: { id: sessionId },
            })
            const messages: WithParts[] = messagesResponse.data || messagesResponse

            await ensureSessionInitialized(state, sessionId, logger, messages)
            syncToolCache(state, config, logger, messages)

            // §2.11/§2.13 — one materialization for the whole call (AM-7), consulted per
            // target below. Refs that resolve to no callID are simply absent from the view;
            // they fail identity before the matrix is ever asked.
            const activeView = buildManagementActiveView(
                state,
                messages,
                args.targets
                    .map((t) => state.manageableIdMap.get(t.id))
                    .filter((callID): callID is string => typeof callID === "string"),
            )

            const successes: TargetSuccess[] = []
            const failures: TargetFailure[] = []
            let totalTokensSaved = 0
            const refsByCallID = new Map<string, string>()
            const stagedSuperseded: ReturnType<typeof stageOperation>["superseded"] = []
            const originMessageId = getLastUserMessage(messages)?.info.id || ""

            for (const target of args.targets) {
                const ref = target.id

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
                        message: "At least one of extractions or distillation must be provided.",
                    })
                    continue
                }

                // Resolve compound ref via manageableIdMap
                const callID = state.manageableIdMap.get(ref)
                if (!callID) {
                    failures.push({ ref, message: identityReject(ref) })
                    continue
                }

                // Defense-in-depth: re-check protection
                const metadata = state.toolParameters.get(callID)
                if (!metadata) {
                    logger.debug(
                        "Extract-distill: callID not in tool cache (stale manageableIdMap entry)",
                        { ref, callID },
                    )
                    failures.push({ ref, message: identityReject(ref) })
                    continue
                }

                // C1 fix: honor allPromoted (reset) and promotedCallIds (promotion)
                const allProtectedTools = config.tools.settings.protectedTools
                if (
                    allProtectedTools.includes(metadata.tool) &&
                    !state.allPromoted &&
                    !state.promotedCallIds.has(callID)
                ) {
                    logger.debug("Extract-distill: rejecting protected tool", {
                        ref,
                        callID,
                        tool: metadata.tool,
                    })
                    failures.push({ ref, message: authorityReject(ref) })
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

                // Estimate token savings
                const originalTokens = countTokens(originalContent)
                const replacementTokens = countTokens(replacementText)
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

            // At least one success means the operation succeeded
            if (successes.length > 0) {
                state.lastManagementSucceeded = true

                // §2.14 authored position, resolved ONCE for the whole call: one
                // extract-distill invocation stages one operation per target, and §6.1
                // expects a single authored key to yield several target revisions.
                const authoredKey =
                    resolveAuthoredKey(messages, toolCtx.messageID, "extract-distill") ?? undefined

                for (const s of successes) {
                    const origins = new Map<string, ManageOrigin>()
                    if (originMessageId) {
                        origins.set(s.callID, {
                            source: "extract-distill",
                            originMessageId,
                        })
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
            if (successes.length > 0) {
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
            if (successes.length > 0) {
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
                    successes,
                    distillToolMetadata,
                    workingDirectory,
                    distillParams,
                )
            }

            state.contextAwareness.lastManagementTimestamp = Date.now()

            // Build result string
            let result: string
            if (successes.length > 0) {
                result = `Queued extract-distill for ${successes.length} target(s):`
                for (const s of successes) {
                    result += `\n- ${s.ref}: ${s.description} → ~${formatTokens(s.originalTokens, false)} → ~${formatTokens(s.replacementTokens)} planned`
                }

                for (const f of failures) {
                    result += `\nFailed: ${f.message}`
                }

                result += `\nPlanned reduction: ~${formatTokenCount(totalTokensSaved)}.`
                result += `\n${buildQueuedProjectionLines(state, config).join("\n")}`
                const notes = [
                    ...formatSupersessionNotes(stagedSuperseded, refsByCallID),
                    ...formatQueuedCompressSubsumptionNotes(state, successes, "extract-distill"),
                ]
                if (notes.length > 0) {
                    result += `\n${notes.join("\n")}`
                }
            } else {
                result = `Extract-distill failed for all targets:`
                for (const f of failures) {
                    result += `\nFailed: ${f.message}`
                }
            }

            // Persist the staging mutation directly; staged records themselves are process-local
            // and not serialized. Awaited + checked (CP-038 §2.14 / DD-61 `required` half):
            // `saveSessionState` never rejects, so the former `.catch()` was dead code. Staging
            // already applied in memory, so a failed write must not fail the tool call — surface
            // it and re-arm the coalesced flush instead of diverging from disk permanently.
            if (!(await saveSessionState(state, logger))) {
                logger.error("Failed to persist state", { sessionId: state.sessionId })
                markPersistPending(state, "extract-distill-stage-save-failed")
            }

                return result
            } catch (error) {
                state.lastManagementSucceeded = false
                state.turnHasUnresolvedManagementRetry = true
                throw error
            }
        },
    })
}
