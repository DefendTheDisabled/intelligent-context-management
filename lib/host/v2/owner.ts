import type { Session } from "@opencode/schema/session"
import type { Agent } from "@opencode/schema/agent"
import type { Model } from "@opencode/schema/model"
import type { PluginConfig } from "../../config"
import {
    normalizeDisabledAgentNames,
    applyEnrollmentContextAwarenessPolicy,
} from "../../enrollment"
import { ICM_CONTEXT_API_VERSION, INACTIVE_REPORT, loadContextRuntime } from "./capability"
import { icmLabelTemplate, commitLabelTemplate } from "./labels"
import type {
    ContextDomain,
    OwnerHooks,
    PreRenderFacts,
    RegisterInput,
    View,
    LifecycleEvent,
} from "./owner-contract"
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
 * before enrollmentReady can answer true. The operational activation and bounded
 * fixtures use this same dispatcher and lifecycle-owned session map. */
export function createIcmV2Owner(
    activation: { readonly context: ContextDomain },
    options: {
        config: PluginConfig
        enrollmentReady: () => boolean
        isSubagent: (sessionID: Session.ID) => Promise<boolean>
        reader: IcmV2LifecycleReader<IcmV2OwnerSession>
        observe?: (sessionID: Session.ID, entry: IcmV2OwnerSession, view: View) => Promise<void | (() => void)>
        reconcileResetInvoker?: (event: LifecycleEvent, entry: IcmV2OwnerSession, view: View) => Promise<void>
        observeLifecycle?: (event: LifecycleEvent) => void | (() => void)
        hooks: IcmV2RequestHooks
        /** Request-driver assembly supplies its synchronous observer here, so a
         * cold restore/label timeout cannot leave context with stale facts. */
        observeFacts?: (facts: PreRenderFacts) => void
        /** R-77: first substantive await, before cold publication, readers and labels.
         * Restoring record commits need no policy entry or K-8 write. */
        restoreAppliedCalls?: (facts: PreRenderFacts, cold: boolean) => Promise<void>
        /** An unresolved own application must settle before the first later writer. */
        beforeRestoreAppliedCalls?: (facts: PreRenderFacts) => Promise<void>
        invalidatePlaceholders: (sessionID: Session.ID) => void
        queueDropped: (sessionID: Session.ID, count: number) => void
        log: LifecycleLog
        /** Operator-visible warning, distinct from debug logging; never model text. */
        warn: LifecycleLog
        loadRuntime?: typeof loadContextRuntime
        now?: () => number
    },
) {
    const { context } = activation
    const sessions = new Map<Session.ID, IcmV2OwnerSession>()
    const labels = icmLabelTemplate(options.config)
    const checkedTemplates = new WeakSet<IcmV2OwnerSession>()
    const initializedPolicies = new WeakSet<IcmV2OwnerSession>()
    const disabled = normalizeDisabledAgentNames(options.config.contextAwareness.disabledAgents)
    let runtimeReady = false
    let closing = false
    const controller = createIcmV2Lifecycle({ context, sessions, ...options, active: () => !closing })
    const now = options.now ?? (() => performance.now())
    const activeHooks = new Set<Promise<unknown>>()
    const currentFacts = new Map<Session.ID, PreRenderFacts>()
    const coldPreparations = new Map<Session.ID, Promise<void>>()
    const ready = () => {
        if (!runtimeReady || closing) throw new Error("ICM owner request hooks unavailable")
    }
    const timed = <T>(hook: keyof OwnerHooks, callback: () => Promise<T>): Promise<T> => {
        const call = (async () => {
            const start = now()
            try {
                return await callback()
            } finally {
                const milliseconds = now() - start
                if (milliseconds > ICM_HOOK_BUDGETS[hook]) {
                    const detail = { hook, milliseconds, budget: ICM_HOOK_BUDGETS[hook] }
                    options.log("ICM hook budget exceeded", detail)
                    options.warn("ICM hook budget exceeded", detail)
                }
            }
        })()
        activeHooks.add(call)
        void call.finally(() => activeHooks.delete(call)).catch(() => {})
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
        preRender: (facts) => {
            const existing = sessions.get(facts.sessionID)
            const cold = !existing || !initializedPolicies.has(existing) || coldPreparations.has(facts.sessionID)
            const call = timed("preRender", async () => {
                ready()
                currentFacts.set(facts.sessionID, facts)
                options.observeFacts?.(facts)
                // A returned lifecycle callback may still owe publication/queue cleanup.
                // Retry in its existing lane before any reader or warm writer can use it.
                if (sessions.get(facts.sessionID)?.reconcilePending) {
                    await controller.retry(facts.sessionID)
                    ready()
                    if (currentFacts.get(facts.sessionID) !== facts) return
                }
                await options.beforeRestoreAppliedCalls?.(facts)
                if (options.restoreAppliedCalls) {
                    await options.restoreAppliedCalls(facts, cold)
                }
                let entry = sessions.get(facts.sessionID)
                let view: View | undefined
                if (!entry) {
                    // Share only the cold-publication lane. Warm ordinary requests do
                    // not wait on a lifecycle reader after Core's callback timeout.
                    const loaded = await controller.runSession(facts.sessionID, async () => {
                        ready()
                        const existing = sessions.get(facts.sessionID)
                        if (existing) return { entry: existing, view: undefined }
                        const view = await context.view(facts.sessionID, {
                            presented: false,
                            boundary: "latest",
                        })
                        return {
                            entry: (await controller.restore(facts.sessionID, view)) ?? undefined,
                            view,
                        }
                    })
                    ready()
                    entry = loaded.entry
                    view = loaded.view
                    if (entry && view && entry.latestViewRevision !== view.revision)
                        view = undefined
                }
                if (!entry || entry.released) return
                if (entry.policy && !initializedPolicies.has(entry)) {
                    const isSubAgent = await options.isSubagent(facts.sessionID)
                    if (currentFacts.get(facts.sessionID) !== facts) return
                    applyEnrollmentContextAwarenessPolicy(
                        entry.policy,
                        options.config.contextAwareness,
                        {
                            sessionID: facts.sessionID,
                            isSubAgent,
                            agentName: facts.agent,
                            modelId: facts.model.id,
                            variant: undefined,
                        },
                    )
                    initializedPolicies.add(entry)
                }
                if (currentFacts.get(facts.sessionID) !== facts) return
                await options.hooks.preRender(facts)
                if (closing) return
                if (currentFacts.get(facts.sessionID) !== facts || sessions.get(facts.sessionID) !== entry || entry.released) return
                if (!checkedTemplates.has(entry)) {
                    if (view && view.revision !== entry.latestViewRevision) view = undefined
                    // A lifecycle-first cold entry already owns this template census.
                    // Reuse only its exact current head; the label CAS needs those two
                    // metadata fields, not another history or a fabricated full View.
                    const accounting = entry.accounting
                    const observed = accounting?.template && accounting.expectedRevision === facts.revision &&
                        entry.latestViewRevision === facts.revision ? {
                            revision: accounting.expectedRevision, template: accounting.template.template,
                        } : undefined
                    const labelView = view ?? observed ?? await context.view(facts.sessionID, {
                        presented: false,
                        boundary: "latest",
                    })
                    const result = await commitLabelTemplate(context, facts.sessionID, labelView, labels, entry)
                    if (result && !result.ok)
                        options.log("ICM label commit rejected; will check again", {
                            rejections: result.rejected,
                        })
                    else checkedTemplates.add(entry)
                }
            })
            if (cold) {
                coldPreparations.set(facts.sessionID, call)
                // A context event can arrive AFTER rejection and its cleanup microtask.
                // Keep that rejected receipt until a new preparation replaces it, so the
                // bridge still knows to render only its known system part (N3).
                void call.then(() => {
                    if (coldPreparations.get(facts.sessionID) === call)
                        coldPreparations.delete(facts.sessionID)
                }, () => {})
            }
            return call
        },
        project: (input) =>
            timed("project", async () => {
                ready()
                return options.hooks.project(input)
            }),
        floor: (input) =>
            timed("floor", async () => {
                ready()
                return options.hooks.floor(input)
            }),
        prepared: (input) =>
            timed("prepared", async () => {
                ready()
                await options.hooks.prepared(input)
            }),
        lifecycle: (event) =>
            timed("lifecycle", async () => {
                ready()
                const complete = options.observeLifecycle?.(event)
                await controller.lifecycle(event, typeof complete === "function" ? complete : undefined)
            }),
    }
    const registration: RegisterInput = {
        owner: "icm",
        api: ICM_CONTEXT_API_VERSION,
        owns,
        labels,
        hooks,
    }
    let registered = false
    return {
        sessions,
        registration,
        context,
        /** Core's budget may stop waiting for a cold preRender. The context hook
         * must still await its initialization; warm requests do not join this lane. */
        async waitForCold(sessionID: Session.ID) {
            let pending: Promise<void> | undefined
            while ((pending = coldPreparations.get(sessionID))) await pending
        },
        async register() {
            // Register once, only after the operational callback stack exists.
            // A false per-session owns answer would be cached by Core.
            if (!options.enrollmentReady())
                throw new Error("ICM request hooks are not ready for owner registration")
            if (registered) throw new Error("ICM owner already registered for this activation")
            registered = true
            const handle = await context.register(registration)
            try {
                // Same lazy runtime boundary as M1b's foundation: no import before
                // the API handshake; a failed import cannot leave an accepted owner.
                await (options.loadRuntime ?? loadContextRuntime)()
                runtimeReady = true
            } catch (error) {
                closing = true
                try {
                    await handle.dispose()
                } catch {}
                // All callbacks are still gated, so no cold/lifecycle publisher
                // can have entered. Preserve the import error over cleanup failure.
                throw error
            }
            options.log("Owner registered", { owner: "icm", api: ICM_CONTEXT_API_VERSION })
            return {
                dispose: async () => {
                    closing = true
                    try {
                        await handle.dispose()
                    } finally {
                        // Core, not Activation, invokes these closures. Own their
                        // outstanding calls so a late delegate cannot outlive disposal.
                        await Promise.allSettled([...activeHooks])
                        for (const id of sessions.keys()) controller.release(id)
                        currentFacts.clear()
                        coldPreparations.clear()
                        runtimeReady = false
                    }
                },
            }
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
    if (!owner) {
        await report(INACTIVE_REPORT)
        return undefined
    }
    try {
        return await owner.register()
    } catch (error) {
        if (
            error &&
            typeof error === "object" &&
            "_tag" in error &&
            error._tag === "ContextApiIncompatible"
        ) {
            await report(INACTIVE_REPORT)
            return undefined
        }
        throw error
    }
}
