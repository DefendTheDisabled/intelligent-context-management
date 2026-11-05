import { updateContextUsage, observeTerminalAssistant, preflightOverflowAccounting } from "../lib/hooks"
import { refreshTransformRequestMode } from "../lib/request-mode"
import { readTransformInput, effectiveDelivery } from "../lib/request-context"
import { beginNoticePreparation, observeNoticePresentation, recordRequestOnlyPresentation } from "../lib/state/notice-delivery"
import { syncToolCache } from "../lib/state/tool-cache"
import { stepChronology, toolStepsByPartKey } from "../lib/state/utils"
import { validateRestoredBaseline } from "../lib/state/post-management-baseline"
import { resolveManagementCapabilities } from "../lib/state/reset-eligibility"
import { applyManagement, deriveCurrentCompressionSnapshot } from "../lib/messages/apply-management"
import { classifyAsyncCallbacks } from "../lib/messages/async-task-return"
import { buildAsyncRegionContext, materializeRegionAt } from "../lib/messages/target-classification"
import { buildTopologyView, callbackVerdictsFrom } from "../lib/messages/topology-adapter"
import { insertManagementContext } from "../lib/messages/inject"
import { historyHoldsNotice } from "../lib/messages/notice"
import { storePreparedNotice } from "../lib/messages/stored-notices"
import { capturePresentationCoordinate } from "../lib/messages/utils"
import { getLastUserMessage } from "../lib/shared-utils"
import { selectReplayedRequestModel } from "../lib/messages/replayed-reasoning"
import { assignMessageRefs } from "./message-refs-fixture"
import type { SessionState, WithParts } from "../lib/state/types"

/** Thin WithParts KERNEL fixture. Not a restored v1 host transform: no bootstrap,
 * model catalog, labels/declarations, custody, persistence, overflow writer or H4
 * acceptance. Callers must seed model limits/enrollment. Real kernel producers,
 * phase policy, cache/map, renderers and notice cadence execute without copied
 * decision branches. Native joins use host-v2-services-fixture instead. */
export function createKernelStepFixture(client: any, sessions: Map<string, SessionState>, logger: any, config: any) {
    return async (input: unknown, output: { messages: WithParts[] }) => {
        const context = readTransformInput(input)
        const state = sessions.get(context.sessionID ?? output.messages[0]?.info.sessionID) ??
            (sessions.size === 1 ? sessions.values().next().value : undefined)
        if (!state) throw new Error("Kernel fixture requires an explicitly seeded session")
        logger = logger.forSession?.(state.sessionId) ?? logger
        state.requestContext = context
        refreshTransformRequestMode(state, config, undefined, (text, detail) => logger.warn(text, detail))
        const raw = structuredClone(output.messages)
        if (state.postManagementBaselineNeedsValidation) validateRestoredBaseline(state, raw)
        state.historyHoldsNotice = historyHoldsNotice(raw)
        state.replayedRequestModel = selectReplayedRequestModel(raw, context.servingModel)
        let stored: WithParts[] = []
        let storageReadFailed = false
        if (client.session?.messages) {
            try { stored = (await client.session.messages({ path: { id: state.sessionId } })).data ?? [] }
            catch { storageReadFailed = true }
        }
        beginNoticePreparation(state, raw, false)
        state.transformGeneration++
        assignMessageRefs(state, raw)
        const before = deriveCurrentCompressionSnapshot(state, raw)
        const chronology = stepChronology(state, raw, before.view.omittedMessageIds, { includeToolParts: true })
        state.currentStep = chronology.total
        state.toolIdList = chronology.toolOccurrences.map(({ part }) => part.callID)
        syncToolCache(state, config, logger, raw, before.view.omittedMessageIds, undefined, chronology)
        const latest = getLastUserMessage(raw)?.info.id ?? null
        const isNewTurn = latest !== null && state.lastUserMessageId !== null && latest !== state.lastUserMessageId
        state.isNewTurnThisStep = isNewTurn || (latest !== null && state.lastUserMessageId === null && state.contextAwareness.activated)
        state.lastUserMessageId = latest
        // Input observation, not a phase verdict. Native observation.ts derives the
        // same fact from native tool-call parts; these fixtures supply WithParts.
        const assistant = raw.findLast((message) => message.info.role === "assistant")
        const management = new Set(["prune", "extract-distill", "compress", "execute-management"])
        state.lastStepHadManagementTool = !!assistant?.parts.some((part) =>
            part.type === "tool" && management.has(part.tool))
        observeTerminalAssistant(state, raw, logger)
        updateContextUsage(state, config, logger, raw, before.view.omittedMessageIds, isNewTurn)
        preflightOverflowAccounting(state, config, logger, raw)
        // A per-preparation edge, not a sticky flag from an earlier entry. The
        // actual accounting/phase functions above have already decided the state.
        state.managementPhaseEntryThisStep = state.contextAwareness.managementPhaseActive && !state.managementPhaseActiveLastStep
        const callbacks = classifyAsyncCallbacks(raw)
        const snapshot = applyManagement(state, logger, config, output.messages, { authoritative: true })
        observeNoticePresentation(state, output.messages)
        const regions = buildAsyncRegionContext(state, stored, callbacks, deriveCurrentCompressionSnapshot(state, stored))
        const regionActive = new Map()
        for (const [id, verdict] of callbacks) {
            if (verdict.kind !== "classified") continue
            const part = materializeRegionAt(regions, id, verdict.value.regionTag, `${id}:${verdict.value.regionTag}`)
            if (part.resolution.kind !== "absent") regionActive.set(part.resolution.key, part.active)
        }
        const caps = resolveManagementCapabilities(state, config)
        const topology = (state.contextAwareness.managementPhaseActive ||
            (state.assessmentCheckpointActive && config.contextAwareness.topologyAtCheckpoint)) && caps.anyStageTool
            ? buildTopologyView({ state, presented: output.messages, raw, activeTable: snapshot.activeTable,
                activeBlocks: snapshot.view.activeBlocks, callbacks: callbackVerdictsFrom(callbacks), regionActive,
                enabled: { prune: caps.prune, distill: caps.distill }, protectedTools: config.tools.settings.protectedTools,
                protectedDistilledOutputs: config.protectedDistilledOutputs, protectedCompressedBlocks: config.protectedCompressedBlocks,
                toolStepByPart: toolStepsByPartKey(chronology), omitBodyProtected: !state.contextAwareness.managementPhaseActive,
                noticeDelivery: effectiveDelivery(context) }) : undefined
        if (state.contextAwareness.managementPhaseActive && topology) state.observationSpine = topology.spine
        capturePresentationCoordinate(state, output.messages)
        const notice = insertManagementContext(state, config, logger, output.messages,
            { context: regions, deliverySteps: chronology.stepAtMessage }, storageReadFailed, snapshot.activeTable, topology?.block)
        if (effectiveDelivery(context) === "refuse") await storePreparedNotice(state, notice, logger)
        else recordRequestOnlyPresentation(state)
        // The actual native capture consumes this only after the first draft has captured it
        // (request-driver.ts::capture), never before the disclosure/availability decision.
        state.resetEndThisPreparation = null
        state.noticeDelivery.firstPreparation = false
        state.managementPhaseActiveLastStep = state.contextAwareness.managementPhaseActive
    }
}
