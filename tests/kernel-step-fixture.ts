import { updateContextUsage, observeTerminalAssistant } from "../lib/hooks"
import { resolveRequestMode } from "../lib/request-mode"
import { effectiveDelivery, type RequestContext } from "../lib/request-context"
import { beginNoticePreparation, recordRequestOnlyPresentation } from "../lib/state/notice-delivery"
// v1's host first-sight sample, a test fixture since it left lib (necessity recheck N4).
import { observeNoticePresentation } from "./notice-presentation-fixture"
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
 * decision branches. Native joins use host-v2-services-fixture instead.
 * Each step resolves the request mode as v2's request driver does (`resolveRequestMode`). */

/** This fixture's input grammar - `{ sessionID, responseID, model: { providerID, modelID },
 * notices: { requestOnly, store }, presentation: { declare }, purpose }` - read into the
 * request context ICM consumes. Production v2 builds that context field by field from its
 * event (host/v2/request-driver.ts); v1's transform-input parser left the 3.x line. A
 * missing or malformed field reads as absent. */
export function fixtureRequestContext(input: unknown): RequestContext {
    const record = (value: unknown): Record<string, any> | undefined =>
        value !== null && typeof value === "object" ? (value as Record<string, any>) : undefined
    const text = (value: unknown): value is string => typeof value === "string" && value.length > 0
    const raw = record(input)
    const ctx: RequestContext = {}
    if (!raw) return ctx
    if (text(raw.sessionID)) ctx.sessionID = raw.sessionID
    if (text(raw.responseID)) ctx.responseID = raw.responseID
    const model = record(raw.model)
    if (model && text(model.providerID) && text(model.modelID))
        ctx.servingModel = { providerID: model.providerID, modelID: model.modelID }
    const notices = record(raw.notices)
    if (notices?.requestOnly === "allow" || notices?.requestOnly === "refuse") ctx.requestOnly = notices.requestOnly
    if (typeof notices?.store === "function") ctx.store = notices.store
    if (typeof record(raw.presentation)?.declare === "function") ctx.declare = raw.presentation.declare
    if (raw.purpose === "prompt" || raw.purpose === "compaction") ctx.purpose = raw.purpose
    return ctx
}

export function createKernelStepFixture(client: any, sessions: Map<string, SessionState>, logger: any, config: any) {
    return async (input: unknown, output: { messages: WithParts[] }) => {
        const context = fixtureRequestContext(input)
        const state = sessions.get(context.sessionID ?? output.messages[0]?.info.sessionID) ??
            (sessions.size === 1 ? sessions.values().next().value : undefined)
        if (!state) throw new Error("Kernel fixture requires an explicitly seeded session")
        logger = logger.forSession?.(state.sessionId) ?? logger
        state.requestContext = context
        resolveRequestMode(state, config, undefined, (text, detail) => logger.warn(text, detail))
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
        // v1's overflow-only binder ran here (`preflightOverflowAccounting`); it left the 3.x line
        // (necessity recheck N2). Callers seed awareness on, where it returned without effect.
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
