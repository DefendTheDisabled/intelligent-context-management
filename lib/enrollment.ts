import type { OpencodeClient } from "@opencode-ai/sdk"
import { readHostMessages } from "./shared-utils"
import { resolveEnrolledContextAwarenessPolicy, type ContextAwarenessConfig } from "./config"
import type { Logger } from "./logger"
import { sendToast } from "./host/notifications"
import { checkSession, createSessionState, restoreFromPersistence } from "./state/state"
import type { EnrolledContextAwarenessPolicy, SessionState } from "./state/types"
import { isSubAgentSession } from "./state/utils"

export interface ChatEnrollmentInput {
    sessionID: string
    agent?: string
    model?: { providerID?: string; modelID?: string }
    messageID?: string
    variant?: string
}

export interface ChatEnrollmentOutput {
    message?: {
        agent?: string
        model?: { modelID?: string }
    }
}

interface DiagnosticToastClient {
    tui: {
        showToast(args: {
            body: {
                title: string
                message: string
                variant: "error"
                duration: number
            }
        }): unknown
    }
}

export function normalizeDisabledAgentNames(value: unknown): string[] {
    if (!Array.isArray(value)) return []
    return [...new Set(value.filter((entry): entry is string => typeof entry === "string"))].sort()
}

export function resolveEnrollmentIdentity(
    input: Pick<ChatEnrollmentInput, "agent" | "model">,
    output: ChatEnrollmentOutput,
): { agentName: string | undefined; modelId: string | undefined } {
    return {
        agentName: output.message?.agent ?? input.agent,
        modelId: output.message?.model?.modelID ?? input.model?.modelID,
    }
}

export function applyEnrollmentContextAwarenessPolicy(
    state: SessionState,
    contextAwareness: ContextAwarenessConfig,
    enrollment: {
        sessionID: string
        isSubAgent: boolean
        agentName: string
        modelId: string | undefined
        variant: string | undefined
    },
): EnrolledContextAwarenessPolicy {
    state.sessionId = enrollment.sessionID
    state.isSubAgent = enrollment.isSubAgent
    state.agentName = enrollment.agentName
    state.modelId = enrollment.modelId
    state.variant = enrollment.variant
    state.enrolledContextAwareness = resolveEnrolledContextAwarenessPolicy(
        contextAwareness,
        enrollment.agentName,
        enrollment.modelId,
    )
    return state.enrolledContextAwareness
}

export function logEnrolledContextAwarenessPolicy(
    logger: Pick<Logger, "info">,
    contextAwareness: ContextAwarenessConfig,
    state: SessionState,
): void {
    const agentName = state.agentName
    const explicitOverride =
        agentName !== undefined && Object.hasOwn(contextAwareness.agentOverrides, agentName)
            ? contextAwareness.agentOverrides[agentName]
            : undefined
    const policy = state.enrolledContextAwareness
    if (!policy) return

    logger.info("Enrolled context-awareness policy", {
        sessionID: state.sessionId,
        agentName,
        modelId: state.modelId,
        configuredMode: policy.configuredMode,
        resolvedMode: state.resolvedMode,
        modeSource: policy.modeSource,
        thresholds: policy.thresholds,
        accumulationInterval: policy.accumulationInterval,
        explicitThresholds: Object.keys(explicitOverride?.thresholds ?? {}),
        explicitAccumulationIntervals: Object.keys(explicitOverride?.accumulationInterval ?? {}),
    })
}

export function createChatMessageEnrollmentHandler(
    client: Pick<OpencodeClient, "session">,
    sessions: Map<string, SessionState>,
    logger: Logger,
    contextAwareness: ContextAwarenessConfig,
    configuredDisabledAgents: unknown,
    ordinaryCounters?: import("./accounting/ordinary-body-counter").OrdinaryCounterRegistry,
): (input: ChatEnrollmentInput, output: ChatEnrollmentOutput) => Promise<void> {
    const disabledAgents = normalizeDisabledAgentNames(configuredDisabledAgents)

    return async (input, output): Promise<void> => {
        const sessionID = input.sessionID
        const slog = logger.forSession(sessionID)
        const existing = sessions.get(sessionID)
        if (existing) {
            // Enrollment policy and identity are immutable in-process; only variant is live metadata.
            existing.variant = input.variant
            slog.debug("Cached variant from chat.message hook", {
                variant: input.variant,
                sessionID,
            })
            return
        }

        const { agentName, modelId } = resolveEnrollmentIdentity(input, output)
        if (!agentName) {
            slog.warn(
                "Enrollment agent identity unavailable; session remains outside managed enrollment",
                { sessionID, modelId },
            )
            return
        }
        const isSubAgent = await isSubAgentSession(client, sessionID)
        if (isSubAgent && disabledAgents.includes(agentName)) {
            slog.debug("Skipping exempt subagent session", {
                sessionID,
                agentName,
                disabledAgents,
            })
            return
        }
        if (isSubAgent) {
            slog.info("Creating managed session for subagent", {
                sessionID,
                agentName: agentName ?? "(unknown)",
            })
        } else {
            slog.info("Creating managed session for primary agent", { sessionID })
        }

        // Restore process-persistent state before current hook identity becomes authoritative.
        // The policy is materialized before Map insertion, so consumers never see partial state.
        const state = createSessionState(ordinaryCounters)
        state.sessionId = sessionID
        const raw = await readHostMessages(client, sessionID)
        const restored = await restoreFromPersistence(state, sessionID, slog, raw)
        // CP-ctx-068 R3 — process a completed compaction the saved state has not, BEFORE the
        // state is installed, so no writer can reach it unprocessed. Only a restored, admitted
        // saved state: a restore that found no sidecar holds nothing stale and writes nothing.
        if (restored !== null && state.persistedStateUnreadable === null) {
            await checkSession(state, slog, raw)
        }
        applyEnrollmentContextAwarenessPolicy(state, contextAwareness, {
            sessionID,
            isSubAgent,
            agentName,
            modelId,
            variant: input.variant,
        })
        logEnrolledContextAwarenessPolicy(slog, contextAwareness, state)
        sessions.set(sessionID, state)
    }
}

export function createDisabledAgentCompactionDiagnostic(
    client: DiagnosticToastClient,
    logger: Pick<Logger, "error">,
    configuredDisabledAgents: unknown,
): (compactionAuto: boolean | undefined) => Promise<void> {
    let emitted = false
    const names = normalizeDisabledAgentNames(configuredDisabledAgents)

    return async (compactionAuto): Promise<void> => {
        if (emitted || compactionAuto !== false || names.length === 0) return
        emitted = true
        const message =
            `ICM is disabled for the configured subagents [${names.join(", ")}], while OpenCode ` +
            "automatic compaction is explicitly disabled. Those sessions have neither ICM context " +
            "management nor native automatic continuation and may fail at the model input limit. " +
            "This diagnostic does not provide protection."
        logger.error(message, { disabledAgents: names, compactionAuto: false })
        try {
            await sendToast(client, null, {
                body: {
                    title: "ICM: Disabled subagents lack continuation protection",
                    message,
                    variant: "error",
                    duration: 10000,
                },
            })
        } catch {
            // The structured error log above remains authoritative if TUI delivery is unavailable.
        }
    }
}
