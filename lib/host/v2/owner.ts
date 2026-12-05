import type { Session } from "@opencode/schema/session"
import type { Agent } from "@opencode/schema/agent"
import type { Model } from "@opencode/schema/model"
import type { PluginConfig } from "../../config"
import {
    normalizeDisabledAgentNames,
    applyEnrollmentContextAwarenessPolicy,
} from "../../enrollment"
import { ICM_CONTEXT_API_VERSION, loadContextRuntime } from "./capability"
import { icmLabelTemplate, commitLabelTemplate } from "./labels"
import type {
    ContextDomain,
    OwnerHooks,
    OwnsFacts,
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
import { accountingRefreshNeeded, ensureAccountingFacts } from "./accounting-facts"
import { awaitIcmApplication, icmApplication, icmApplicationRunning, IcmV2ReadinessDeclined, ICM_HOOK_WAIT_SHARE, markIcmHookStart } from "./state-commit"
import { sessionLifetimes } from "./lifetimes"

/** CP-ctx-103 review F1: a preRender's receipt pairs its context event without a Core read only this long after
 * the preRender began; an older receipt is re-admitted against Core's current owner and tenure first. An ordinary
 * preparation reaches its context event well within this; another owner's takeover in between takes far longer. */
export const ICM_CONTEXT_RECEIPT_TRUST_MS = 30_000
let receiptTrustMs = ICM_CONTEXT_RECEIPT_TRUST_MS
/** Test-only: the receipt trust window (0 re-admits every paired event); undefined restores the default. */
export function setContextReceiptTrustForTests(ms?: number): void {
    if (process.env.ICM_TEST_RAW_FREEZE !== "1") throw new Error("setContextReceiptTrustForTests is test-only")
    receiptTrustMs = ms ?? ICM_CONTEXT_RECEIPT_TRUST_MS
}

export type IcmV2OwnerSession = IcmV2SessionState<PolicyBasis, ShellResultSpan>
export type IcmV2RequestHooks = Omit<OwnerHooks, "lifecycle">

/** The enabled owner's per-session answer: configured agent names are exempt only for a subagent.
 * Shared with the v1 importer (M3d), which must decline exactly what `owns` would decline. */
export function icmOwnsSession(
    disabled: readonly string[],
    agent: string | undefined,
    parentID: string | undefined,
): boolean {
    return !agent || !disabled.includes(agent) || parentID === undefined
}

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
        /** A completion for the reaction to run after publication, or (O1) work awaited before the reaction. */
    observeLifecycle?: (event: LifecycleEvent, waitMs: number) => void | (() => void) | Promise<void>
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
        /** Cost fix D2: a process-wide slot for a cold restoration; the returned release frees it. */
        admitCold?: (sessionID: Session.ID) => Promise<() => void>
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
    // Each receipt keeps the time its preRender began (CP-ctx-103 review F1: see claimContextPreparation).
    const contextPreparations = new WeakMap<PreRenderFacts, number>()
    // A preparation skipped behind a running own application keeps its work: once that application stops,
    // the request's capture runs it before capturing (or a management tool does), as the hook would have.
    const skippedPreparations = new Map<Session.ID, { facts: PreRenderFacts; run: () => Promise<void> }>()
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
    // v1 ran each transform after the lane's application. A v2 one can still be running when a hook
    // arrives, left by a late hook Core stopped waiting for: wait for it within this hook's share of
    // its Core budget, so the hook can still do its work, and the floor withhold, on this request.
    const settled = async (hook: keyof typeof ICM_HOOK_BUDGETS, sessionID: Session.ID, started: number) =>
        !icmApplicationRunning(context, sessionID, sessions.get(sessionID)) ||
        awaitIcmApplication(context, sessionID, sessions.get(sessionID),
            ICM_HOOK_BUDGETS[hook] * ICM_HOOK_WAIT_SHARE - (performance.now() - started))
    // ICM's own unsettled application is transient, not a failed owner. Thrown into Core it counts as that
    // hook's failure: the request loses ICM's contribution (a thrown project leaves it no figure or floor),
    // and under Q-AW a second in a row marks the session failing with the inactive notice. Answer neutrally.
    const declined = (hook: keyof OwnerHooks, sessionID: Session.ID, error: unknown) => {
        if (!(error instanceof IcmV2ReadinessDeclined)) throw error
        options.log("ICM hook deferred behind its own application", { sessionID, hook, reason: error.message })
    }
    // Pure, synchronous ownership predicate: a plain boolean, never a promise, so Core can
    // answer within its budget even when the loop is busy. Core owns handover/foreign-owner
    // gating; restoring here would create a negative-cache hazard and partial entry.
    // v1 exempts configured names only for subagents, not a primary switched to that name;
    // Core supplies the immutable parentage, so no lookup is needed. Total: a throw would leave a
    // fresh session gated on every load, so absent facts (a Core before Q-AS) count as a primary.
    const owns = (_sessionID: Session.ID, agent: Agent.ID, _model: Model.Ref, facts: OwnsFacts): boolean =>
        icmOwnsSession(disabled, agent, facts?.parentID)
    // One request's preparation, as preRender runs it. CP-ctx-103 R9: a restoration for the same request (below) runs it too.
    const preparation = (facts: PreRenderFacts) => {
        const existing = sessions.get(facts.sessionID)
        let cold = !existing || !initializedPolicies.has(existing) || coldPreparations.has(facts.sessionID)
        const refresh = !!existing?.accounting && accountingRefreshNeeded(existing.accounting, facts)
        const prepare = async () => {
            if (existing?.accounting && refresh) {
                const enrolledSeq = existing.accounting.enrolledSeq
                // CP-ctx-103 R6: a view that ended this lifetime comes back unpublished ("report"); the entry was set
                // aside where the view arrived, and this preparation restores afresh. An enrollment change without
                // that (a context not observed) sets aside this entry only while it is still the current one: never a
                // successor installed during the await (review r5 finding 2).
                const view = await ensureAccountingFacts(context, existing, facts, options.log,
                    () => !closing && currentFacts.get(facts.sessionID) === facts && sessions.get(facts.sessionID) === existing,
                    "report")
                if (view && sessions.get(facts.sessionID) !== existing) cold = true
                else if (view && view.enrolledSeq !== enrolledSeq) {
                    setAside(facts.sessionID)
                    cold = true
                }
            }
            // CP-ctx-103 A2 (review r6 finding 1): the request facts are published only by the session's current
            // preparation. One the refresh above outlived stops here: its facts would replace a newer request's.
            if (closing || currentFacts.get(facts.sessionID) !== facts) return
            options.observeFacts?.(facts)
            // A returned lifecycle callback may still owe publication/queue cleanup.
            // Retry in its existing lane before any reader or warm writer can use it,
            // EXCEPT while an application or normalization is unsettled: the reaction
            // declines (IcmV2ReadinessDeclined) until the settle step below resumes or
            // observes it, so failing here refused every later preparation and never
            // settled (N-1; G-2 for a normalized floor batch). Then retry: a typed decline there still
            // leaves reconcilePending for the next preparation (D4); any other error propagates.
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
            // Cost fix D2: a truly cold preparation (no entry yet, so the restorations follow) takes a process-wide
            // first-come slot, held to the end of this preparation (cold-admission.ts). Waiting here breaks no
            // budget: Core stops waiting for preRender after its budget without marking the owner failing, the
            // context hook already waits for this preparation, and project/floor/prepared follow that hook.
            const release = cold && !sessions.get(facts.sessionID) && options.admitCold ? await options.admitCold(facts.sessionID) : undefined
            try {
            if (release) { ready(); if (currentFacts.get(facts.sessionID) !== facts) return }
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
                        providerId: facts.model.providerID,
                        apiModelId: facts.apiModelID,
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
                // CP-ctx-103 R6 (audit E1): the label write is this entry's only while it is still the current one,
                // rechecked after the view read above in the same synchronous step as the commit.
                const result = await commitLabelTemplate(context, facts.sessionID, labelView, labels, entry,
                    () => !closing && sessions.get(facts.sessionID) === entry && !!entry.policy)
                if (result && !result.ok)
                    options.log("ICM label commit rejected; will check again", {
                        rejections: result.rejected,
                    })
                else checkedTemplates.add(entry)
            }
            } finally { release?.() }
        }
        return { existing, cold, refresh, prepare }
    }
    // A preparation skipped behind ICM's own application, run once for its own request when that application has stopped.
    const runSkipped = (sessionID: Session.ID): Promise<void> | undefined => {
        const skipped = skippedPreparations.get(sessionID)
        if (!skipped) return undefined
        skippedPreparations.delete(sessionID)
        if (!runtimeReady || closing || currentFacts.get(sessionID) !== skipped.facts) return undefined
        return timed("preRender", async () => {
            try { await skipped.run() }
            catch (error) {
                declined("preRender", sessionID, error)
                if (currentFacts.get(sessionID) === skipped.facts) skippedPreparations.set(sessionID, skipped)
            }
        })
    }
    // CP-ctx-103 R9 (review r8 findings B1, B2): Core settles ownership before preRender, but ICM can first observe a
    // return (handed to native compaction and enrolled again) only later in the request: its preparation was parked behind
    // ICM's own running application, or another reader ended the entry first. The request then reaches project with no
    // current entry. Restore one for that same request, once, from its own facts, and project the request again on it, so
    // the request is counted on the current enrollment and its late floor has a projection to plan on. Never for a
    // session the newest view shows another owner holds, and never while ICM's own application is still running.
    const restorations = new WeakMap<PreRenderFacts, Promise<boolean>>()
    // The request's second projection, which its late floor awaits: Core may have stopped waiting for project first.
    const reprojections = new WeakMap<PreRenderFacts, Promise<unknown>>()
    const restoreForRequest = async (hook: "project", sessionID: Session.ID, started: number): Promise<boolean> => {
        if (closing || !runtimeReady) return false
        if (sessions.get(sessionID)?.policy) return true
        const facts = currentFacts.get(sessionID)
        if (!facts || sessionLifetimes(context).foreign(sessionID)) return false
        let pending = restorations.get(facts)
        if (!pending) {
            if (icmApplicationRunning(context, sessionID, sessions.get(sessionID)) && !await settled(hook, sessionID, started)) return false
            pending = restorations.get(facts)
        }
        if (!pending) {
            if (closing || currentFacts.get(sessionID) !== facts || sessionLifetimes(context).foreign(sessionID)) return false
            const { prepare } = preparation(facts)
            options.log("ICM restores this request's session: its hold ended and resumed during the request", { sessionID, hook })
            pending = timed("preRender", async () => {
                try { await prepare() }
                catch (error) { declined("preRender", sessionID, error) }
                return !closing && currentFacts.get(sessionID) === facts && !!sessions.get(sessionID)?.policy
            })
            restorations.set(facts, pending)
            const done = pending.then(() => {}, () => {})
            coldPreparations.set(sessionID, done)
            void done.then(() => { if (coldPreparations.get(sessionID) === done) coldPreparations.delete(sessionID) })
        }
        return pending.catch(() => false)
    }
    const hooks: OwnerHooks = {
        preRender: (facts) => {
            const started = performance.now()
            const { existing, cold, refresh, prepare } = preparation(facts)
            const call = timed("preRender", async () => {
                ready()
                currentFacts.set(facts.sessionID, facts)
                contextPreparations.set(facts, started)
                // This preparation can fail at the early revision gate, before
                // the accounting kernel's own invalidation. Never retain old N.
                if (existing?.policy) existing.policy.nextRequestEstimate = null
                // Still running at the bound: skip this preparation, but give this request's context hook
                // its own facts. Project re-derives its facts from its own input, and the next preparation
                // settles and observes what this one would have.
                skippedPreparations.delete(facts.sessionID)
                if (icmApplicationRunning(context, facts.sessionID, sessions.get(facts.sessionID)) && !await settled("preRender", facts.sessionID, started)) {
                    if (currentFacts.get(facts.sessionID) !== facts) return
                    options.observeFacts?.(facts)
                    skippedPreparations.set(facts.sessionID, { facts, run: prepare })
                    options.log("ICM preparation skipped behind its own running application", { sessionID: facts.sessionID })
                    return
                }
                ready()
                if (currentFacts.get(facts.sessionID) !== facts) return
                try { await prepare() }
                catch (error) {
                    // Declined by one that began after the wait: keep the work for this request too.
                    declined("preRender", facts.sessionID, error)
                    if (currentFacts.get(facts.sessionID) === facts) skippedPreparations.set(facts.sessionID, { facts, run: prepare })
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
        // Each answer below is the hook's neutral one while ICM's own application has not settled:
        // project has already recorded this request's model and dropped its old frame (no figure is
        // Core's "unknown"); the floor proposes nothing and the late round remains; prepared has
        // already done its observations and drains, and its floor observation waits for the next
        // preparation. The floor waits inside its own 100 ms clock, which its planning shares.
        project: (input) => {
            const started = performance.now()
            // Accounting's wait on this request's unfinished preparation shares this clock (ordpath2 survival).
            markIcmHookStart(input, started)
            return timed("project", async () => {
                ready()
                if (icmApplicationRunning(context, input.sessionID, sessions.get(input.sessionID))) await settled("project", input.sessionID, started)
                // CP-ctx-103 R9 (review r8 finding B1): a preparation this request parked behind ICM's own application runs
                // here once that application has stopped, so the projection reads the entry that preparation would leave.
                const skipped = icmApplicationRunning(context, input.sessionID, sessions.get(input.sessionID)) ? undefined : runSkipped(input.sessionID)
                if (skipped) await skipped.catch((error) => options.log("ICM parked preparation failed before projection", { sessionID: input.sessionID, error: String(error) }))
                try { return await options.hooks.project(input) }
                catch (error) {
                    // R9 (B1, B2): the request found ICM's hold ended and resumed: project once more on the entry restored for it.
                    if (!sessions.get(input.sessionID)?.policy) {
                        const facts = currentFacts.get(input.sessionID)
                        const retry = (async () => await restoreForRequest("project", input.sessionID, started)
                            ? { projected: await options.hooks.project(input) } : undefined)()
                        if (facts) reprojections.set(facts, retry.catch(() => undefined))
                        const outcome = await retry.catch((again) => {
                            declined("project", input.sessionID, again)
                            return { projected: { figure: 0, overTrigger: false } }
                        })
                        if (outcome) return outcome.projected
                    }
                    declined("project", input.sessionID, error); return { figure: 0, overTrigger: false }
                }
            })
        },
        floor: (input) =>
            timed("floor", async () => {
                ready()
                // CP-ctx-103 R9 (review r8 finding B2): a late round for a request that found ICM's hold ended and resumed
                // waits for that request's restoration and second projection, which Core may have stopped waiting for, so
                // the floor plans on the restored entry and can still withhold.
                const facts = currentFacts.get(input.sessionID), reprojected = facts && reprojections.get(facts)
                if (input.mode === "late" && reprojected) await reprojected
                try { return await options.hooks.floor(input) }
                catch (error) { declined("floor", input.sessionID, error); return {} }
            }),
        prepared: (input) => {
            const started = performance.now()
            return timed("prepared", async () => {
                ready()
                if (icmApplicationRunning(context, input.sessionID, sessions.get(input.sessionID))) await settled("prepared", input.sessionID, started)
                try { await options.hooks.prepared(input) }
                catch (error) { declined("prepared", input.sessionID, error) }
            })
        },
        lifecycle: (event) => {
            const started = performance.now()
            return timed("lifecycle", async () => {
                ready()
                if (icmApplicationRunning(context, event.sessionID, sessions.get(event.sessionID))) await settled("lifecycle", event.sessionID, started)
                // A warm revert's receipt read gets this hook's remaining wait share; the reaction keeps the rest.
                const observed = options.observeLifecycle?.(event,
                    ICM_HOOK_BUDGETS.lifecycle * ICM_HOOK_WAIT_SHARE - (performance.now() - started))
                if (observed instanceof Promise) await observed
                const complete = typeof observed === "function" ? observed : undefined
                try { await controller.lifecycle(event, typeof complete === "function" ? complete : undefined) }
                catch (error) {
                    // D4: a reaction refused only for readiness keeps reconcilePending, and the next
                    // preparation retries it after its settle step (N-1). Without that retry owed,
                    // Core's own missed-callback reconciliation still needs the throw.
                    if (!(error instanceof IcmV2ReadinessDeclined) || !sessions.get(event.sessionID)?.reconcilePending) throw error
                    declined("lifecycle", event.sessionID, error)
                }
            })
        },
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
        /** The work a preRender skipped behind a running own application, for this same request only: the
         * caller runs it once that application has stopped. Undefined, synchronously, when none is owed. */
        prepareSkipped(sessionID: Session.ID): Promise<void> | undefined {
            return runSkipped(sessionID)
        },
        /** Whether this context event follows ICM's own preRender of it: false, or "fresh", or "aged" when the
         * receipt is older than ICM_CONTEXT_RECEIPT_TRUST_MS. A receipt names no preparation (Core's context event
         * carries no preparation identity), so an interrupted request's unconsumed receipt could pair a later one,
         * possibly after another owner's takeover (CP-ctx-103 review F1). The caller re-admits an aged one. */
        claimContextPreparation(event: Pick<PreRenderFacts, "sessionID" | "agent" | "model">, now = performance.now()): false | "fresh" | "aged" {
            const facts = currentFacts.get(event.sessionID)
            const started = facts && contextPreparations.get(facts)
            if (closing || !facts || started === undefined || !contextPreparations.delete(facts)) return false
            if (facts.agent !== event.agent || facts.model.providerID !== event.model.providerID ||
                facts.model.id !== event.model.id) return false
            return now - started > receiptTrustMs || receiptTrustMs === 0 ? "aged" : "fresh"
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
