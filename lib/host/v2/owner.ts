import type { Session } from "@opencode/schema/session"
import type { Agent } from "@opencode/schema/agent"
import type { Model } from "@opencode/schema/model"
import type { PluginConfig } from "../../config"
import { normalizeDisabledAgentNames, applyEnrollmentContextAwarenessPolicy } from "../../enrollment"
import { ICM_CONTEXT_API_VERSION, INACTIVE_REPORT } from "./capability"
import { icmLabelTemplate, commitLabelTemplate } from "./labels"
import type { ContextDomain, OwnerHooks, RegisterInput, View } from "./owner-contract"
import { ICM_HOOK_BUDGETS } from "./owner-contract"
import type { IcmV2SessionState } from "./session-state"
import type { PolicyBasis } from "./policy-view"
import type { ShellResultSpan } from "./shell-rows"
import { createIcmV2Lifecycle, type IcmV2LifecycleReader, type LifecycleLog } from "./lifecycle"
export { logNonCreditingReadings } from "./lifecycle"

export type IcmV2OwnerSession = IcmV2SessionState<PolicyBasis, ShellResultSpan>
export type IcmV2RequestHooks = Omit<OwnerHooks, "lifecycle">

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
    const initializedPolicies = new WeakSet<IcmV2OwnerSession>()
    const disabled = normalizeDisabledAgentNames(options.config.contextAwareness.disabledAgents)
    let active = true
    const calls = new Set<Promise<unknown>>()
    const controller = createIcmV2Lifecycle({ context, sessions, ...options, active: () => active })
    const now = options.now ?? (() => performance.now())
    const timed = <T>(hook: keyof OwnerHooks, callback: () => Promise<T>): Promise<T> => {
        const call = (async () => {
            if (!active) throw new Error("ICM owner is disposing")
            const start = now()
            try { return await callback() }
            finally {
                const milliseconds = now() - start
                if (milliseconds > ICM_HOOK_BUDGETS[hook]) options.log("ICM hook budget exceeded", { hook, milliseconds, budget: ICM_HOOK_BUDGETS[hook] })
            }
        })()
        calls.add(call)
        void call.finally(() => calls.delete(call)).catch(() => {})
        return call
    }
    const owns = async (sessionID: Session.ID, agent: Agent.ID, _model: Model.Ref) => {
        // Pure enrollment predicate. Core owns released/foreign-owner gating;
        // restoring here would create a negative-cache hazard and partial entry.
        if (!options.config.enabled || !agent) return false
        const isSubAgent = await options.isSubagent(sessionID)
        // v1 exempts configured names only for subagents, not a primary switched to that name.
        if (isSubAgent && disabled.includes(agent)) return false
        return true
    }
    const hooks: OwnerHooks = {
        preRender: (facts) => timed("preRender", async () => {
            let entry = sessions.get(facts.sessionID)
            let view: View | undefined
            if (!entry) {
                view = await context.view(facts.sessionID, { presented: false, boundary: "latest" })
                entry = await controller.restore(facts.sessionID, view) ?? undefined
                if (entry && entry.latestViewRevision !== view.revision) view = undefined
            }
            if (!entry || entry.released) return
            if (entry.policy && !initializedPolicies.has(entry)) {
                applyEnrollmentContextAwarenessPolicy(entry.policy, options.config.contextAwareness, {
                    sessionID: facts.sessionID, isSubAgent: await options.isSubagent(facts.sessionID),
                    agentName: facts.agent, modelId: facts.model.id, variant: undefined,
                })
                initializedPolicies.add(entry)
            }
            await options.hooks.preRender(facts)
            if (!checkedTemplates.has(entry)) {
                view ??= await context.view(facts.sessionID, { presented: false, boundary: "latest" })
                const result = await commitLabelTemplate(context, facts.sessionID, view, labels, entry)
                if (result && !result.ok) options.log("ICM label commit rejected; will check again", { rejections: result.rejected })
                else checkedTemplates.add(entry)
            }
        }),
        project: (input) => timed("project", () => options.hooks.project(input)),
        floor: (input) => timed("floor", () => options.hooks.floor(input)),
        prepared: (input) => timed("prepared", () => options.hooks.prepared(input)),
        lifecycle: (event) => timed("lifecycle", () => controller.lifecycle(event)),
    }
    const registration: RegisterInput = { owner: "icm", api: ICM_CONTEXT_API_VERSION, owns, labels, hooks }
    let registered = false
    return {
        sessions, registration, context,
        async register() {
            // Register once, only after the operational callback stack exists.
            // A false per-session owns answer would be cached by Core.
            if (!options.enrollmentReady()) throw new Error("ICM request hooks are not ready for owner registration")
            if (registered) throw new Error("ICM owner already registered for this activation")
            registered = true
            const handle = await context.register(registration)
            options.log("Owner registered", { owner: "icm", api: ICM_CONTEXT_API_VERSION })
            return { dispose: async () => {
                active = false
                try { await handle.dispose() }
                finally {
                    await Promise.allSettled([...calls])
                    for (const id of sessions.keys()) controller.release(id)
                }
            } }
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
