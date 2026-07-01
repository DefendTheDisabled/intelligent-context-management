import { tool } from "@opencode-ai/plugin"
import type { ManageToolContext } from "./types"
import type { WithParts, ManageOriginSource, ToolParameterEntry } from "../state"
import { ensureSessionInitialized } from "../state"
import { syncToolCache } from "../state/tool-cache"
import { saveSessionState } from "../state/persistence"
import { armPostManagementBaseline } from "../state/post-management-baseline"
import { countTokens, getCurrentParams } from "../token-utils"
import { formatTokenCount } from "../messages/inject"
import { formatTokenCount as formatTokens } from "../ui/utils"
import { getLastUserMessage, getDisplayCeiling, getEffectiveInputBoundary } from "../shared-utils"
import { getFilePathsFromParameters, isProtected } from "../protected-file-patterns"
import { sendDistillNotification } from "../ui/notification"
import { loadPrompt } from "../prompts"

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

// --- Tool Output Content Lookup ---

/**
 * Find a tool part's output content by callID in the messages array.
 * Returns the output text or null if not found or not completed.
 */
function findToolOutputContent(messages: WithParts[], callID: string): string | null {
    for (const msg of messages) {
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        for (const part of parts) {
            if (part.type === "tool" && part.callID === callID) {
                if (part.state?.status === "completed" && typeof part.state.output === "string") {
                    return part.state.output
                }
                return null
            }
        }
    }
    return null
}

// --- Result Tracking ---

interface TargetSuccess {
    ref: string
    callID: string
    description: string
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
                                'Compound ref from the <manageable-items> list (e.g., "msg0005-01NFqK")',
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

            const successes: TargetSuccess[] = []
            const failures: TargetFailure[] = []
            let totalTokensSaved = 0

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
                    failures.push({
                        ref,
                        message: `Invalid ref: ${ref}. Check the <manageable-items> list for valid compound refs.`,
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
                        message: `Invalid ref: ${ref}. Check the <manageable-items> list for valid compound refs.`,
                    })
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
                    failures.push({
                        ref,
                        message: `Invalid ref: ${ref}. Check the <manageable-items> list for valid compound refs.`,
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
                    failures.push({
                        ref,
                        message: `Invalid ref: ${ref}. Check the <manageable-items> list for valid compound refs.`,
                    })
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
                        failures.push({
                            ref,
                            message: `Invalid ref: ${ref}. Check the <manageable-items> list for valid compound refs.`,
                        })
                        continue
                    }
                }

                // Find tool output content
                const originalContent = findToolOutputContent(messages, callID)
                if (originalContent === null) {
                    logger.debug("Extract-distill: tool output not found or not completed", {
                        ref,
                        callID,
                    })
                    failures.push({
                        ref,
                        message: `Invalid ref: ${ref}. Check the <manageable-items> list for valid compound refs.`,
                    })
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
                        // Determine guidance based on error type
                        const guidance = extractionResult.error.includes("multiple matches")
                            ? "Use more specific boundary strings."
                            : "Expand boundary strings with more surrounding context."
                        failures.push({
                            ref,
                            message: `Extraction failed for ${ref} range ${extractionResult.rangeIndex}: ${extractionResult.error}. No changes applied to this target. ${guidance}`,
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
                const saved = Math.max(0, originalTokens - replacementTokens)
                totalTokensSaved += saved

                // Store replacement for application in message transform
                state.extractDistillReplacements.set(callID, replacementText)

                // Mark as managed — add to manage.toolIds so the item won't
                // appear in future manageable-items lists
                state.manage.toolIds.add(callID)
                const originMessageId = getLastUserMessage(messages)?.info.id || ""
                if (originMessageId) {
                    state.manage.origins.set(callID, {
                        source: "extract-distill" as ManageOriginSource,
                        originMessageId,
                    })
                }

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
                state.turnHadSuccessfulManagement = true
                state.phaseHadManagementTool = true // H6: track for §3.6 cycle count
                logger.debug("Extract-distill: turnHadSuccessfulManagement set", {
                    lastUserMessageId: state.lastUserMessageId,
                })
            }

            // Update stats
            state.stats.manageTokenCounter += totalTokensSaved

            // Toolbox output (§1.3.8): extract-distill emitted NO notification before, so its use
            // was invisible in the TUI. Surface the (already-accurate, §1.3.7) token delta here —
            // parity with prune/compress — while manageTokenCounter still holds THIS op's saving,
            // before the fold below. Reuses the shared notification config (no new key).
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

            state.stats.totalManageTokens += state.stats.manageTokenCounter
            state.stats.manageTokenCounter = 0
            state.contextAwareness.lastManagementTimestamp = Date.now()

            // Build result string
            let result: string
            if (failures.length === 0) {
                // All targets succeeded
                result = `Extract-distill applied to ${successes.length} target(s):`
                for (const s of successes) {
                    result += `\n- ${s.ref}: ${s.description} → ~${formatTokens(s.originalTokens, false)} → ~${formatTokens(s.replacementTokens)}`
                }
            } else if (successes.length === 0) {
                // All targets failed
                result = `Extract-distill failed for all targets:`
                for (const f of failures) {
                    result += `\nFailed: ${f.message}`
                }
            } else {
                // Partial success
                result = `Extract-distill partial result:`
                for (const s of successes) {
                    result += `\nApplied: ${s.ref} (${s.description})`
                }
                for (const f of failures) {
                    result += `\nFailed: ${f.message}`
                }
            }

            // Post-operation utilization feedback (matches prune-shared.ts pattern)
            const lastTokens = state.contextAwareness.lastTokenCount
            const contextLimit = state.modelContextLimit
            if (lastTokens !== null && contextLimit && contextLimit > 0 && successes.length > 0) {
                const approxNewTokens = Math.max(0, lastTokens - totalTokensSaved)
                // Display ceiling (limit.input || contextLimit) — must match updateContextUsage so the
                // post-management % does not flip denominators vs a clean step (CP-ICM-displaypct-input-ceiling).
                const approxNewPct = Math.round((approxNewTokens / getDisplayCeiling(state)) * 100)
                const prevPct = state.contextAwareness.lastUsagePct ?? 0
                const boundary = getEffectiveInputBoundary(state, config) ?? contextLimit
                const approxRemaining = Math.max(0, boundary - approxNewTokens)
                result += `\n\nContext: ~${approxNewPct}% (~${formatTokenCount(approxRemaining)} before model input limit) — was ~${prevPct}%`

                // Arm the sticky post-management baseline (CP-ICM-sticky-baseline-accounting):
                // sets lastTokenCount/lastUsagePct (preserving the immediate post-op estimate)
                // AND records the management-step assistant as the provenance anchor.
                armPostManagementBaseline(state, messages, approxNewTokens, approxNewPct)
            }

            // Persist AFTER arming (HIGH-1 atomicity, §2.6): one direct save snapshots both
            // the extract-distill decision and the baseline.
            saveSessionState(state, logger).catch((err) =>
                logger.error("Failed to persist state", { error: err.message }),
            )

            return result
        },
    })
}
