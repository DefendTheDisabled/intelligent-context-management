import type { Session } from "@opencode/schema/session"
import type { Agent } from "@opencode/schema/agent"
import type { Model } from "@opencode/schema/model"
import type { PluginConfig } from "../../config"
import {
    normalizeDisabledAgentNames,
    applyEnrollmentContextAwarenessPolicy,
} from "../../enrollment"
import { ICM_CONTEXT_API_VERSION, INACTIVE_REPORT, inactiveRegistrationReport, loadContextRuntime } from "./capability"
import { icmLabelTemplate, commitLabelTemplate } from "./labels"
import type {
    ContextDomain,
    OwnerHooks,
    PreRenderFacts,
    RegisterInput,
    View,
    LifecycleEvent,
} from "./owner-contract"
import type { IcmV2SessionState } from "./session-state"
import type { PolicyBasis } from "./policy-view"
import type { ShellResultSpan } from "./shell-rows"
import { createIcmV2Lifecycle, type IcmV2LifecycleReader, type LifecycleLog } from "./lifecycle"
import { accountingRefreshNeeded, ensureAccountingFacts } from "./accounting-facts"
import { icmApplication, IcmV2ReadinessDeclined } from "./state-commit"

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
        /** Drop activation-local work with the lifecycle-owned slot, never Core records. */
        forget?: (sessionID: Session.ID, entry: IcmV2OwnerSession | undefined) => void
        hooks: IcmV2RequestHooks
        /** Request-driver assembly supplies its synchronous observer here, so a
         * cold restore/label timeout cannot leave context with stale facts. */
        observeFacts?: (facts: PreRenderFacts) => void
        /** R-77: before cold publication, product readers and labels.
         * Restoring record commits need no policy entry or K-8 write. */
        restoreAppliedCalls?: (facts: PreRenderFacts, cold: boolean) => Promise<void>
        /** An unresolved own application must settle before the first later writer. */
        beforeRestoreAppliedCalls?: (facts: PreRenderFacts) => Promise<void>
        invalidatePlaceholders: (sessionID: Session.ID) => void
        queueDropped: (sessionID: Session.ID, count: number) => void
        log: LifecycleLog
        loadRuntime?: typeof loadContextRuntime
    },
) {
    const { context } = activation
    const sessions = new Map<Session.ID, IcmV2OwnerSession>()
    const labels = icmLabelTemplate(options.config)
    const checkedTemplates = new WeakSet<IcmV2OwnerSession>()
    const initializedPolicies = new WeakSet<IcmV2OwnerSession>()
    const disabled = normalizeDisabledAgentNames(options.config.contextAwareness.disabledAgents)
    const subagents = new Map<Session.ID, boolean>()
    const isSubagent = async (sessionID: Session.ID) => {
        const known = subagents.get(sessionID)
        if (known !== undefined) return known
        // Session parentage is immutable. A failed lookup is never memoized.
        const value = await options.isSubagent(sessionID)
        subagents.set(sessionID, value)
        return value
    }
    let runtimeReady = false
    let closing = false
    const controller = createIcmV2Lifecycle({ context, sessions, ...options, active: () => !closing })
    const activeHooks = new Set<Promise<unknown>>()
    const currentFacts = new Map<Session.ID, PreRenderFacts>()
    // One-use pairing receipts, not an ownership cache. Core calls preRender for
    // every owned preparation and never for a native one; keep currentFacts intact
    // for the existing late-hook fences after context consumes its receipt.
    const contextPreparations = new WeakSet<PreRenderFacts>()
    const coldPreparations = new Map<Session.ID, Promise<void>>()
    const setAside = (sessionID: Session.ID, reason?: string) => {
        const entry = sessions.get(sessionID)
        controller.drop(sessionID, reason)
        options.forget?.(sessionID, entry)
    }
    const ready = () => {
        if (!runtimeReady || closing) throw new Error("ICM owner request hooks unavailable")
    }
    // Drain tracking only: Core logs every over-budget hook (CP-ocp-097 S-1), so ICM keeps no
    // second timer or operator toast (necessity R12), which would storm when the host is loaded.
    const timed = <T>(_hook: keyof OwnerHooks, callback: () => Promise<T>): Promise<T> => {
        const call = callback()
        activeHooks.add(call)
        void call.finally(() => activeHooks.delete(call)).catch(() => {})
        return call
    }
    const owns = async (sessionID: Session.ID, agent: Agent.ID, _model: Model.Ref) => {
        // Pure ownership predicate. Core owns handover/foreign-owner gating;
        // restoring here would create a negative-cache hazard and partial entry.
        if (!agent || !disabled.includes(agent)) return true
        const isSubAgent = await isSubagent(sessionID)
        // v1 exempts configured names only for subagents, not a primary switched to that name.
        if (isSubAgent && disabled.includes(agent)) return false
        return true
    }
    const hooks: OwnerHooks = {
        preRender: (facts) => {
            const existing = sessions.get(facts.sessionID)
            let cold = !existing || !initializedPolicies.has(existing) || coldPreparations.has(facts.sessionID)
            const refresh = !!existing?.accounting && accountingRefreshNeeded(existing.accounting, facts)
            const call = timed("preRender", async () => {
                ready()
                currentFacts.set(facts.sessionID, facts)
                contextPreparations.add(facts)
                // This preparation can fail at the early revision gate, before
                // the accounting kernel's own invalidation. Never retain old N.
                if (existing?.policy) existing.policy.nextRequestEstimate = null
                if (existing?.accounting && refresh) {
                    const enrolledSeq = existing.accounting.enrolledSeq
                    const view = await ensureAccountingFacts(context, existing, facts, options.log,
                        () => !closing && currentFacts.get(facts.sessionID) === facts && sessions.get(facts.sessionID) === existing)
                    if (view && view.enrolledSeq !== enrolledSeq) {
                        setAside(facts.sessionID)
                        cold = true
                    }
                }
                options.observeFacts?.(facts)
                // A returned lifecycle callback may still owe publication/queue cleanup.
                // Retry in its existing lane before any reader or warm writer can use it,
                // EXCEPT while an application or normalization is unsettled: the reaction
                // declines (IcmV2ReadinessDeclined) until the settle step below resumes or
                // observes it, so failing here refused every later preparation and never
                // settled (N-1; G-2 for a normalized floor batch). Then retry, uncaught.
                const retryReaction = async (beforeSettle: boolean) => {
                    const entry = sessions.get(facts.sessionID)
                    if (!entry?.reconcilePending || icmApplication(entry)) return true
                    try {
                        await controller.retry(facts.sessionID)
                    } catch (error) {
                        if (!beforeSettle || !(error instanceof IcmV2ReadinessDeclined)) throw error
                    }
                    ready()
                    return currentFacts.get(facts.sessionID) === facts
                }
                if (!await retryReaction(true)) return
                await options.beforeRestoreAppliedCalls?.(facts)
                if (!await retryReaction(false)) return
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
                if (!entry?.policy) return
                if (entry.policy && !initializedPolicies.has(entry)) {
                    const isSubAgent = await isSubagent(facts.sessionID)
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
                if (currentFacts.get(facts.sessionID) !== facts || sessions.get(facts.sessionID) !== entry || !entry.policy) return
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
            if (cold || refresh) {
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
        setAside,
        claimContextPreparation(event: Pick<PreRenderFacts, "sessionID" | "agent" | "model">): boolean {
            const facts = currentFacts.get(event.sessionID)
            return !closing && !!facts && contextPreparations.delete(facts) &&
                facts.agent === event.agent && facts.model.providerID === event.model.providerID &&
                facts.model.id === event.model.id
        },
        /** An operator command before this process's first preparation of a session Core shows
         * ICM-enrolled (a restart): the same cold lane and loader as preRender (CP-ctx-074 2.6, the
         * command reads the view population). Enrollment policy and accounting facts stay for the
         * next preparation, which still treats the entry as cold. Anything else is not restored. */
        async restoreForCommand(sessionID: Session.ID): Promise<IcmV2OwnerSession | undefined> {
            if (!runtimeReady || closing) return undefined
            return controller.runSession(sessionID, async () => {
                const existing = sessions.get(sessionID)
                if (existing) return existing
                const view = await context.view(sessionID, { presented: false, boundary: "latest" })
                if (closing || view.owner !== "icm" || view.enrolledSeq === undefined) return undefined
                return (await controller.restore(sessionID, view)) ?? undefined
            })
        },
        /** Whether a preparation in this process has initialized the session's entry (so the
         * accounting kernel holds a prepared reading); a command-loaded entry has not. */
        preparedHere(sessionID: Session.ID): boolean {
            const entry = sessions.get(sessionID)
            return !closing && !!entry && initializedPolicies.has(entry)
        },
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
                        for (const id of sessions.keys()) setAside(id)
                        controller.dispose() // includes unpublished cold completions with no sessions-map entry
                        currentFacts.clear()
                        coldPreparations.clear()
                        subagents.clear()
                        runtimeReady = false
                    }
                },
            }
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
        const message = inactiveRegistrationReport(error)
        if (message !== undefined) {
            await report(message)
            return undefined
        }
        throw error
    }
}
