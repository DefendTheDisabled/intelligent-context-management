import { resolveEnrolledContextAwarenessPolicy, type ContextAwarenessConfig } from "./config"
import type { EnrolledContextAwarenessPolicy, SessionState } from "./state/types"

/**
 * Enrollment primitives v2's owner (`host/v2/owner.ts`, the `owns` predicate and first
 * preparation) and the cold-failure fallback (`host/v2/assembly.ts`) call. v1's
 * `chat.message` enrollment handler, its policy log line and the disabled-subagent
 * compaction diagnostic left the 3.x line with the v1 host: v2 decides ownership through
 * `owns`, and a declined session runs native compaction.
 */

export function normalizeDisabledAgentNames(value: unknown): string[] {
    if (!Array.isArray(value)) return []
    return [...new Set(value.filter((entry): entry is string => typeof entry === "string"))].sort()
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
        /** The serving route, for CP-ctx-089's built-in choice only; the enrollment order is unchanged. */
        providerId?: string
        apiModelId?: string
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
        undefined,
        { providerId: enrollment.providerId, apiModelId: enrollment.apiModelId },
    )
    return state.enrolledContextAwareness
}
