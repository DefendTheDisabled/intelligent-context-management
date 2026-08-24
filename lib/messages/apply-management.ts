import type { CompressSummary, DerivedCompressionView, SessionState, WithParts } from "../state"
import { deriveCompressionView } from "../state/compress-journal"
import { composeCompressionJournal } from "../state/bind"
import { computeOrderedPartIdsFingerprint } from "../state/fingerprints"
import { buildRawMessageIndex, commitSurvives } from "./active-representation"
import type { Logger } from "../logger"
import type { PluginConfig } from "../config"
import { isMessageCompacted, getLastUserMessage } from "../shared-utils"
// Fix 3: COMPRESS_SUMMARY_PREFIX no longer needed here — prefix stored at creation time in compress.ts
import { createSyntheticUserMessage, generateStableId } from "./utils"
import type { UserMessage } from "@opencode-ai/sdk/v2"

// M4 fix: updated placeholder per SPEC §6.5
// Exported (CP-ICM-compress-accuracy-and-planning §1.3.6) so calculateTokensSaved values the
// removal delta as (output − stub) / (input − stub) instead of crediting the surviving input+wrapper.
//
// CP-038 §4.16: these bytes are now defined in `active-representation.ts` — the renderer
// depends on the algebra, not the reverse — and re-exported here so every existing importer
// (token-utils, prune-shared, tests) is unaffected. Byte-identity is a Do-No-Harm
// requirement, so there is exactly one definition rather than two that could drift.
export {
    REMOVED_TOOL_OUTPUT_REPLACEMENT,
    REMOVED_TOOL_ERROR_INPUT_REPLACEMENT,
    REMOVED_QUESTION_INPUT_REPLACEMENT,
} from "./active-representation"

import {
    REMOVED_TOOL_OUTPUT_REPLACEMENT,
    REMOVED_TOOL_ERROR_INPUT_REPLACEMENT,
    REMOVED_QUESTION_INPUT_REPLACEMENT,
} from "./active-representation"

export const applyManagement = (
    state: SessionState,
    logger: Logger,
    config: PluginConfig,
    messages: WithParts[],
    /**
     * `speculative` marks a valuation pass over a message SUBSET (the compress estimate's
     * clone) rather than the authoritative transform. It relaxes CJ-7's anchor fail-closed,
     * which is defined against the whole post-cleanup conversation; see
     * `deriveCompressionView`.
     */
    options: { speculative?: boolean } = {},
): void => {
    // CQ-11: rendering derives from CJ-1 survival-filtered replay, not from flat state.
    // `compressSummaries` and the compress-induced portion of `manage.messageIds` become
    // process-local caches; the journal is authority.
    //
    // `composeCompressionJournal` is what makes that true now that bind writes exact
    // records: it returns the real records, plus the v3 bridge for blocks that predate any
    // record — restored sidecar state (`PERSISTED_VERSION` is 3, so `compressJournal`
    // restores empty by construction) and anything created before the first bind. A block
    // covered by a real record is EXCLUDED from the bridge, or the graph would carry a
    // duplicate `createdBlockId` and CJ-4 would fail closed on it.
    //
    // With no records the composition is exactly the old bridge, so pre-bind behaviour is
    // unchanged — which is what the differential fixtures assert.
    const raw = buildRawMessageIndex(messages)
    const compressionView = deriveCompressionView({
        journal: composeCompressionJournal(state),
        legacyCompressedMessageIds: [...(state.manage.messageIds ?? [])],
        raw,
        commitSurvives: (commit) => commitSurvives(commit, raw, computeOrderedPartIdsFingerprint),
        enforceRenderability: options.speculative !== true,
    })

    filterCompressedRanges(state, logger, messages, compressionView)
    removeManagedFullTools(state, logger, messages)
    applyExtractDistillReplacements(state, logger, messages)
    removeManagedToolOutputs(state, logger, messages)
    removeManagedToolInputs(state, logger, messages)
    removeManagedToolErrors(state, logger, messages)
}

const removeManagedFullTools = (state: SessionState, logger: Logger, messages: WithParts[]): void => {
    const messagesToRemove: string[] = []

    for (const msg of messages) {
        if (isMessageCompacted(state, msg)) {
            continue
        }

        const parts = Array.isArray(msg.parts) ? msg.parts : []
        const partsToRemove: string[] = []

        for (const part of parts) {
            if (part.type !== "tool") {
                continue
            }
            if (!state.manage.toolIds.has(part.callID)) {
                continue
            }
            if (part.tool !== "edit" && part.tool !== "write") {
                continue
            }

            partsToRemove.push(part.callID)
        }

        if (partsToRemove.length === 0) {
            continue
        }

        msg.parts = parts.filter(
            (part) => part.type !== "tool" || !partsToRemove.includes(part.callID),
        )

        if (msg.parts.length === 0) {
            messagesToRemove.push(msg.info.id)
        }
    }

    if (messagesToRemove.length > 0) {
        const result = messages.filter((msg) => !messagesToRemove.includes(msg.info.id))
        messages.length = 0
        messages.push(...result)
    }
}

/**
 * Apply extract-distill in-place replacements.
 * Runs BEFORE removeManagedToolOutputs so that extract-distilled items get their replacement
 * content while removeManagedToolOutputs skips them (via extractDistillReplacements check).
 */
const applyExtractDistillReplacements = (
    state: SessionState,
    logger: Logger,
    messages: WithParts[],
): void => {
    if (state.extractDistillReplacements.size === 0) {
        return
    }

    for (const msg of messages) {
        if (isMessageCompacted(state, msg)) {
            continue
        }

        const parts = Array.isArray(msg.parts) ? msg.parts : []
        for (const part of parts) {
            if (part.type !== "tool") {
                continue
            }
            if (!part.callID || !state.extractDistillReplacements.has(part.callID)) {
                continue
            }
            if (part.state.status !== "completed") {
                continue
            }

            part.state.output = state.extractDistillReplacements.get(part.callID)!
        }
    }
}

const removeManagedToolOutputs = (state: SessionState, logger: Logger, messages: WithParts[]): void => {
    for (const msg of messages) {
        if (isMessageCompacted(state, msg)) {
            continue
        }

        const parts = Array.isArray(msg.parts) ? msg.parts : []
        for (const part of parts) {
            if (part.type !== "tool") {
                continue
            }
            if (!state.manage.toolIds.has(part.callID)) {
                continue
            }
            // Skip extract-distilled items — their replacement was applied by
            // applyExtractDistillReplacements() earlier in the pipeline
            if (state.extractDistillReplacements.has(part.callID)) {
                continue
            }
            if (part.state.status !== "completed") {
                continue
            }
            if (part.tool === "question" || part.tool === "edit" || part.tool === "write") {
                continue
            }

            part.state.output = REMOVED_TOOL_OUTPUT_REPLACEMENT
        }
    }
}

const removeManagedToolInputs = (state: SessionState, logger: Logger, messages: WithParts[]): void => {
    for (const msg of messages) {
        if (isMessageCompacted(state, msg)) {
            continue
        }

        const parts = Array.isArray(msg.parts) ? msg.parts : []
        for (const part of parts) {
            if (part.type !== "tool") {
                continue
            }
            if (!state.manage.toolIds.has(part.callID)) {
                continue
            }
            if (part.state.status !== "completed") {
                continue
            }
            if (part.tool !== "question") {
                continue
            }

            if (part.state.input?.questions !== undefined) {
                part.state.input.questions = REMOVED_QUESTION_INPUT_REPLACEMENT
            }
        }
    }
}

const removeManagedToolErrors = (state: SessionState, logger: Logger, messages: WithParts[]): void => {
    for (const msg of messages) {
        if (isMessageCompacted(state, msg)) {
            continue
        }

        const parts = Array.isArray(msg.parts) ? msg.parts : []
        for (const part of parts) {
            if (part.type !== "tool") {
                continue
            }
            if (!state.manage.toolIds.has(part.callID)) {
                continue
            }
            if (part.state.status !== "error") {
                continue
            }

            // Remove all string inputs for errored tools
            const input = part.state.input
            if (input && typeof input === "object") {
                for (const key of Object.keys(input)) {
                    if (typeof input[key] === "string") {
                        input[key] = REMOVED_TOOL_ERROR_INPUT_REPLACEMENT
                    }
                }
            }
        }
    }
}

const filterCompressedRanges = (
    state: SessionState,
    logger: Logger,
    messages: WithParts[],
    view: DerivedCompressionView,
): void => {
    // EX-2(i) — NO early return on an empty omit set. A compress whose range yields zero
    // removable messages but at least one manageable tool output is legal, and arises
    // naturally when every parent in the range holds a protected part (the ordinary
    // delegation-heavy arc). Under the old gate such a compress allocated a block and stored
    // a summary that was then NEVER RENDERED. CQ-11 dissolves that structurally, so the
    // replay-driven renderer MUST NOT reintroduce a non-empty-flat-set precondition here.
    const omitted = view.omittedMessageIds
    if (omitted.size === 0 && view.activeBlocks.size === 0) {
        return
    }

    // EX-2(ii) — resolve by anchor through a map, not a `.find()` over an array. Two blocks
    // sharing an anchor previously collapsed silently because both resolved to the first;
    // `assertRenderable` has already failed closed on that case, so this map is unambiguous
    // by construction.
    const summaryByAnchor = new Map<string, CompressSummary>()
    for (const summary of view.activeBlocks.values()) {
        summaryByAnchor.set(summary.anchorMessageId, summary)
    }

    const result: WithParts[] = []

    for (const msg of messages) {
        const msgId = msg.info.id

        // Check if there's a summary to inject at this anchor point
        const summary = summaryByAnchor.get(msgId)
        if (summary && typeof summary.summary === "string" && summary.summary.length > 0) {
            const syntheticId = generateStableId("msg_icm_summary", summary.anchorMessageId)
            const alreadyInjected = messages.some((m) => m.info.id === syntheticId)
            if (alreadyInjected) {
                if (!omitted.has(msgId)) {
                    result.push(msg)
                }
                continue
            }
            // Find user message for variant and as base for synthetic message
            const msgIndex = messages.indexOf(msg)
            const userMessage = getLastUserMessage(messages, msgIndex)

            if (userMessage) {
                const userInfo = userMessage.info as UserMessage
                // Fix 3: prefix is already stored in summary.summary at creation time
                const summaryContent = summary.summary
                result.push(
                    createSyntheticUserMessage(
                        userMessage,
                        summaryContent,
                        userInfo.variant,
                        summary.anchorMessageId,
                    ),
                )

                logger.info("Injected compress summary", {
                    anchorMessageId: msgId,
                    summaryLength: summary.summary.length,
                })
            } else {
                logger.warn("No user message found for compress summary", {
                    anchorMessageId: msgId,
                })
            }
        }

        // Skip messages the derived view omits (CJ-1 replay ∪ the CJ-8 legacy floor).
        if (omitted.has(msgId)) {
            continue
        }

        // Normal message, include it
        result.push(msg)
    }

    // Replace messages array contents
    messages.length = 0
    messages.push(...result)
}
