import type { Session } from "@opencode/schema/session"
import type { Agent } from "@opencode/schema/agent"
import type { Model } from "@opencode/schema/model"
import type { PluginConfig } from "../../config"
import { normalizeDisabledAgentNames, applyEnrollmentContextAwarenessPolicy } from "../../enrollment"
import { ICM_CONTEXT_API_VERSION, INACTIVE_REPORT } from "./capability"
import { icmLabelTemplate, commitLabelTemplate } from "./labels"
import type { ContextDomain, OwnerHooks, RegisterInput } from "./owner-contract"
import type { IcmV2SessionState } from "./session-state"
import type { M1bQueueBasis, M1bShellResultSpan } from "./m1b-types"
import { createIcmV2Lifecycle, type IcmV2LifecycleReader, type LifecycleLog } from "./lifecycle"
export { logNonCreditingReadings } from "./lifecycle"

export type IcmV2OwnerSession = IcmV2SessionState<M1bQueueBasis, M1bShellResultSpan>
export type IcmV2RequestHooks = Omit<OwnerHooks, "lifecycle">
const BUDGETS = { preRender: 50, project: 100, floor: 100, prepared: 25, lifecycle: 1000 } as const

/** The caller passes ONLY the ctx of this plugin's activation. No global domain,
 * raw session.context, or captured sibling-plugin context is used by any closure.
 * All request hooks (including C-13's event-time notice handling) must be installed
 * before enrollmentReady can answer true. M1c exercises enrollment on the fake only;
 * server.ts deliberately keeps M1a's non-enrolling stub until M2 is integrated. */
export function createIcmV2Owner(activation: { readonly context: ContextDomain }, options: {
    config: PluginConfig
    enrollmentReady: () => boolean
    isSubagent: (sessionID: Session.ID) => Promise<boolean>
    reader: IcmV2LifecycleReader<IcmV2OwnerSession>
    hooks: IcmV2RequestHooks
    invalidatePlaceholders: (sessionID: Session.ID) => void
    queueDropped: (sessionID: Session.ID, count: number) => void
    log: LifecycleLog
    now?: () => number
}) {
    const { context } = activation
    const sessions = new Map<Session.ID, IcmV2OwnerSession>()
    const labels = icmLabelTemplate(options.config)
    const checkedTemplates = new WeakSet<IcmV2OwnerSession>()
    const disabled = normalizeDisabledAgentNames(options.config.contextAwareness.disabledAgents)
    const controller = createIcmV2Lifecycle({ context, sessions, ...options })
    const now = options.now ?? (() => performance.now())
    const timed = async <T>(hook: keyof OwnerHooks, callback: () => Promise<T>): Promise<T> => {
        const start = now()
        try { return await callback() }
        finally {
            const milliseconds = now() - start
            if (milliseconds > BUDGETS[hook]) options.log("ICM hook budget exceeded", { hook, milliseconds, budget: BUDGETS[hook] })
        }
    }
    const owns = async (sessionID: Session.ID, agent: Agent.ID, model: Model.Ref) => {
        if (!options.enrollmentReady() || !options.config.enabled || !agent) return false
        const isSubAgent = await options.isSubagent(sessionID)
        // v1 exempts configured names only for subagents, not a primary switched to that name.
        if (isSubAgent && disabled.includes(agent)) return false
        const view = await context.view(sessionID, { presented: false })
        if (view.released || (view.owner !== undefined && view.owner !== "icm")) return false
        const entry = sessions.get(sessionID) ?? await controller.restore(sessionID, view)
        if (!entry?.policy) return false
        applyEnrollmentContextAwarenessPolicy(entry.policy, options.config.contextAwareness, {
            sessionID, isSubAgent, agentName: agent, modelId: model.id, variant: undefined,
        })
        return true
    }
    const hooks: OwnerHooks = {
        preRender: (facts) => timed("preRender", async () => {
            let entry = sessions.get(facts.sessionID)
            if (!entry) {
                const view = await context.view(facts.sessionID, { presented: false })
                entry = await controller.restore(facts.sessionID, view) ?? undefined
            }
            if (!entry || entry.released) return
            if (!checkedTemplates.has(entry)) {
                const view = await context.view(facts.sessionID, { presented: false })
                const result = await commitLabelTemplate(context, facts.sessionID, view, labels)
                if (result && !result.ok) throw new Error(`ICM label commit rejected: ${result.rejected.map((r) => r.code).join(", ")}`)
                checkedTemplates.add(entry)
            }
            await options.hooks.preRender(facts)
        }),
        project: (input) => timed("project", () => options.hooks.project(input)),
        floor: (input) => timed("floor", () => options.hooks.floor(input)),
        prepared: (input) => timed("prepared", () => options.hooks.prepared(input)),
        lifecycle: (event) => timed("lifecycle", () => controller.lifecycle(event)),
    }
    const registration: RegisterInput = { owner: "icm", api: ICM_CONTEXT_API_VERSION, owns, labels, hooks }
    return {
        sessions, registration, context,
        async register() {
            const registration = await context.register(this.registration)
            options.log("Owner registered", { owner: "icm", api: ICM_CONTEXT_API_VERSION })
            return { dispose: async () => { await registration.dispose(); sessions.clear() } }
        },
        async reenroll(sessionID: Session.ID) {
            const result = await context.reenroll(sessionID) // Core enforces released-only, N4.
            if (result.ok) sessions.delete(sessionID)
            return result
        },
    }
}

/** Registration failures have the same one-report/no-retained-owner contract as
 * the M1a handshake; ordinary exceptions are not disguised as incompatibility. */
export async function registerIcmV2Owner(
    owner: ReturnType<typeof createIcmV2Owner> | undefined,
    report: (message: string) => Promise<void>,
) {
    if (!owner) { await report(INACTIVE_REPORT); return undefined }
    try { return await owner.register() }
    catch (error) {
        if (error && typeof error === "object" && "_tag" in error && error._tag === "ContextApiIncompatible") {
            await report(INACTIVE_REPORT)
            return undefined
        }
        throw error
    }
}
