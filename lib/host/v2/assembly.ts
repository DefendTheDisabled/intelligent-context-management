import type { Context } from "@opencode-v2/plugin"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { PluginConfig } from "../../config"
import type { Logger } from "../../logger"
import { createSessionState } from "../../state/state"
import type { SessionState } from "../../state/types"
import { applyEnrollmentContextAwarenessPolicy } from "../../enrollment"
import { resolveRequestMode } from "../../request-mode"
import { renderIcmSystemPrompt } from "../../hooks"
import { createInstructionRefresh } from "./instruction-refresh"
import { createNoticeWithdraw } from "./stale-status"
import { observeManagementTools } from "./management-capabilities"
import { createActivationWarning, createReceiptNote, sessionNoteWriter } from "./operator"
import { receiptTitle } from "../../ui/notification"
import type { ToastMessage } from "../notifications"
import type { Activation } from "./activation"
import type { ContextDomain, OwnerHooks, PreRenderFacts, LifecycleEvent, View } from "./owner-contract"
import type { CoreCommit, CoreView } from "./records/types"
import { createIcmV2Owner, type IcmV2OwnerSession } from "./owner"
import type { IcmV2LifecycleReader } from "./lifecycle"
import { createIcmV2RequestDriver, type IcmV2ContextEvent, type IcmV2PolicyRender } from "./request-driver"
import { createPolicyEventWriter } from "./policy-event"
import { createIcmV2Observation } from "./observation"
import { createAppliedCallReconciler, type AppliedCallRestore } from "./applied-calls"
import type { SelectAppliedCalls } from "./applied-call-policy"
import { registerCompactDeliveryDefault } from "./model-defaults"
import type { loadContextRuntime } from "./capability"
import { createColdAdmitter, processColdAdmission } from "./cold-admission"
import type { FloorFacts } from "./floor"
import { ICM_NOT_MANAGING, observeHandoverContext, captureHandoverRefusal, readHandoverBoundary, isHandedOver, refuseLifetime, notManaging } from "./handover"

/** Phase B services are required, not no-op production defaults. The
 * reconciler installs the transform-time figure, applies v1 policy and makes the one fresh
 * policy-view read on a management/checkpoint render. The floor counts the final request. */
export interface IcmV2DriverServices {
    reader: IcmV2LifecycleReader<IcmV2OwnerSession>
    accounting: Pick<OwnerHooks, "project" | "floor" | "prepared"> & Partial<Pick<OwnerHooks, "preRender">>
    /** Preparation selection must resolve from current Core facts even before a cold
     * entry is published. No invented counter or empty suppression fallback. */
    select: SelectAppliedCalls
    restored: (sessionID: Session.ID, fact: AppliedCallRestore) => void
    /** Cost fix D5: an accepted applied-call write (see createAppliedCallReconciler). */
    committed?: (sessionID: Session.ID, base: number, revision: number, batch: CoreCommit, view: CoreView) => void
    reconcile: (event: IcmV2ContextEvent, facts: PreRenderFacts, entry: IcmV2OwnerSession,
        observation: { isNewTurn: boolean }, icmSystem?: string) => Promise<IcmV2PolicyRender>
    queueDropped: (sessionID: Session.ID, count: number) => void
    floorFacts?: (sessionID: string) => FloorFacts | undefined
    floorFailedRow?: (sessionID: string) => string | undefined
    renderAfterFloor?: (event: IcmV2ContextEvent, facts: PreRenderFacts, entry: IcmV2OwnerSession, icmSystem?: string) => Promise<IcmV2PolicyRender>
    /** Derive the current preparation's counter/suppression operands before entry publication.
     * The reconciler's measurement/lifetime is captured before this awaited work. */
    prepareRestoreSelection?: (facts: PreRenderFacts) => Promise<void>
    /** Complete a pending own application before CP-077 or any other later writer. */
    settle?: (facts: PreRenderFacts) => Promise<void>
    invalidateSelection?: (sessionID: Session.ID) => void
    resetCacheAnchors?: (sessionID: Session.ID) => void
    resetDelivery?: {
        lifecycle: (event: LifecycleEvent, view: View, state: SessionState) => Promise<unknown>
    }
    forget?: (sessionID: Session.ID) => void
    /** Cost fix D2: drop a cold session's unconsumed shared read (driver-services) when its cold preparation ends. */
    dropColdRead?: (sessionID: Session.ID) => void
    /** Recheck R3.1: a context hook began for this event (driver-services releases the held recovery read). */
    beginContext?: (event: IcmV2ContextEvent) => void
    /** CP-ctx-103 A2: a preparation began (driver-services ends a survival binding). */
    beginPreparation?: (facts: PreRenderFacts) => void
    dispose?: () => void
}

/** Operational composition, also used by the bounded fake fixtures. Every Core call uses
 * this activation's plugin-bound context; tests must identify any substituted services. */
export async function assembleIcmV2Driver(
    ctx: Pick<Context, "session" | "model" | "event"> & { readonly context: ContextDomain },
    activation: Activation,
    options: {
        config: PluginConfig
        logger: Logger
        services: (getSlot: (sessionID: Session.ID) => IcmV2OwnerSession | undefined, context: ContextDomain) => IcmV2DriverServices
        isSubagent: (sessionID: Session.ID) => Promise<boolean>
        toast: (body: ToastMessage) => Promise<void>
        loadRuntime?: typeof loadContextRuntime
        /** Test seam for the request driver's ICM_CAPTURE_WAIT_MS. */
        captureWaitMs?: number
    },
) {
    if (!options.config.enabled) return undefined
    const { config, logger } = options
    const warning = createActivationWarning(activation, options.toast, (error) => logger.error("ICM operator warning failed", { error: String(error) }))
    const warn = (message: string) => warning({ title: "ICM", message, variant: "warning" })
    // CP-ctx-080 I-1: the one detection of Core's refresh seam. It gates the prompt text here and, through
    // the returned adapter, execute-management's argument and activation's absent-seam report.
    const instructionRefresh = createInstructionRefresh(ctx.session, logger)
    // CP-ctx-094 C-2: Core's notice withdrawal (CP-ocp-124), detected once. Absent, execute-management behaves as before.
    const noticeWithdraw = createNoticeWithdraw(ctx.session, logger)
    // Q-AT: v1's chat warnings stay in chat as user-only notes where Core stores them. Admission is
    // immediate and the write is the activation's, as for operator warnings: never awaited in a hook.
    const coreNote = sessionNoteWriter(ctx.session)
    const chatNote = coreNote && createReceiptNote(coreNote, (sessionID, error) =>
        logger.forSession(sessionID).warn("ICM warning note failed", { error: String(error) }))
    const chat = chatNote && ((sessionID: Session.ID, message: string) => {
        if (!activation.closed) void activation.track(chatNote({ sessionID, title: receiptTitle(message), body: message }))
        return Promise.resolve()
    })
    let owner!: ReturnType<typeof createIcmV2Owner>
    const getSlot = (id: Session.ID) => owner?.sessions.get(id)
    const context = observeHandoverContext(ctx.context, (id, ended) => {
        // CP-ctx-103 R6: Core enrolled the session for ICM again; the next preparation restores it from Core. Nothing
        // to tell the user: ICM still manages the session.
        if (ended === "returned") {
            owner?.setAside(id)
            logger.forSession(id).debug("ICM lifetime ended: the session was enrolled again; the next preparation restores it")
            return
        }
        owner?.setAside(id, ICM_NOT_MANAGING)
        logger.forSession(id).warn(ICM_NOT_MANAGING)
        void warn(ICM_NOT_MANAGING)
    }, (id) => getSlot(id)?.policy ?? undefined, (id) => getSlot(id)?.enrollment)
    const authority = { getSlot, active: () => !activation.closed }
    const services = options.services(getSlot, context)
    const observation = createIcmV2Observation(context, logger, {
        pending: (id) => driver.receipts(id).filter((receipt) => receipt.seq === undefined && !receipt.rowSeen).map((receipt) => receipt.id),
        observed: (id, rows) => driver.observeReceiptRows(id, rows),
        present: (id, rows) => driver.observeReceiptPresence(id, rows),
    })
    const appliedCalls = createAppliedCallReconciler({
        core: context, config, select: services.select,
        track: (job) => activation.track(job),
        active: () => !activation.closed,
        restored: services.restored,
        committed: services.committed,
        log: (message, detail) => logger.debug(message, detail),
        warn: (_id, message, detail) => { logger.warn(message, detail); void warn(message) },
    })
    // The early figure counts the request as it will be sent, ICM's own system prompt included: the request driver
    // appends that prompt after the render (appendSystem) with this same text, so a whole count at the render missed it.
    const icmSystem = (entry: IcmV2OwnerSession) =>
        entry.policy ? renderIcmSystemPrompt(entry.policy, config, { instructionRefresh: instructionRefresh !== undefined }) : undefined
    // Only overlapping CP-077 preparations serialize, not warm K-8 writers. Core can stop
    // waiting at its budget; a later preparation must not consume the same ready plan twice.
    const preparations = new Map<Session.ID, Promise<void>>()
    const queueAppliedPreparation = (facts: PreRenderFacts, callback: () => Promise<void>) => {
        const previous = preparations.get(facts.sessionID) ?? Promise.resolve()
        const job = previous.catch(() => {}).then(async () => {
            if (!activation.closed) await callback()
        })
        preparations.set(facts.sessionID, job)
        void job.finally(() => {
            if (preparations.get(facts.sessionID) === job) preparations.delete(facts.sessionID)
        }).catch(() => {})
        return activation.track(job)
    }
    const driver = createIcmV2RequestDriver({
        config, logger, getSlot, warn, ...(chat ? { chat } : {}), captureWaitMs: options.captureWaitMs, instructionRefresh: instructionRefresh !== undefined,
        prepareSkipped: (id) => owner.prepareSkipped(id),
        beginContext: (event) => services.beginContext?.(event),
        storedRows: (id, ids) => context.bodies(id, ids as readonly SessionMessage.ID[], { presented: false }),
        active: authority.active,
        synthetic: (input) => ctx.session.synthetic(input),
        accounting: services.accounting,
        floorFacts: services.floorFacts,
        floorFailedRow: services.floorFailedRow,
        reconcileAfterFloor: services.renderAfterFloor &&
            ((event, facts, entry) => services.renderAfterFloor!(event, facts, entry, icmSystem(entry))),
        appliedCalls: {
            preRender(facts, entry) {
                return queueAppliedPreparation(facts, async () => {
                    if (getSlot(facts.sessionID) === entry)
                        await appliedCalls.afterRestore(facts, entry)
                })
            },
            observePrepared: (input) => appliedCalls.observePrepared(input),
        },
        // F10: a row is observed once. A capture deferred after its observation (F4) reuses the result: observing
        // again would find this turn already recorded and lose the row's new-turn signal, which defers a
        // checkpoint at a turn boundary (V lib/messages/sync.ts:499-520).
        reconcile: async (event, facts, entry, row) => services.reconcile(event, facts, entry,
            row ? (row.observed ??= await observation.observe(event, entry, row)) : await observation.observe(event, entry), icmSystem(entry)),
        persist: createPolicyEventWriter(context, logger, authority),
    })
    const coldAdmitter = createColdAdmitter({ queue: processColdAdmission,
        rows: async (sessionID) => (await context.view(sessionID as Session.ID, { presented: false })).rows.length,
        debug: (sessionID, text, data) => logger.forSession(sessionID).debug(text, data) })
    owner = createIcmV2Owner({ context }, {
        config, reader: services.reader, isSubagent: options.isSubagent,
        hooks: driver.hooks, observeFacts: driver.observeFacts,
        beginPreparation: (facts) => services.beginPreparation?.(facts),
        beforeRestoreAppliedCalls: services.settle,
        // Cost fix D2: one process-wide first-come queue for cold restorations; the release also drops any
        // shared cold read the lifecycle restore did not take. A tiny history takes no slot (cold-admission.ts).
        admitCold: async (sessionID) => {
            const release = await coldAdmitter(sessionID)
            return () => { services.dropColdRead?.(sessionID); release() }
        },
        restoreAppliedCalls: (facts, cold) => {
            // Capture the measurement/lifetime before the CP-077 lane can wait.
            // The getter is resolved only for a successful watermark publication.
            const restore = appliedCalls.prepareRestore(facts, () => getSlot(facts.sessionID), cold, getSlot(facts.sessionID))
            return queueAppliedPreparation(facts, async () => {
                await services.prepareRestoreSelection?.(facts)
                await restore()
            })
        },
        observe: observation.prepareSeed,
        forget(id, entry) {
            appliedCalls.forget(id)
            driver.forget(id)
            services.forget?.(id)
            if (entry) observation.forget(entry)
        },
        reconcileResetInvoker: async (event, entry, view) => {
            if (entry.policy) await services.resetDelivery?.lifecycle(event, view, entry.policy)
        },
        observeLifecycle(event, waitMs) {
            const entry = getSlot(event.sessionID)
            services.invalidateSelection?.(event.sessionID)
            appliedCalls.invalidate(event.sessionID, event.type)
            if (event.type === "revert") {
                // O1: the owner awaits a warm revert's one read of receipt rows, within waitMs, before its reaction.
                if (entry) return driver.revert(event, waitMs)
                // Cold reaction first publishes normalized K-8; a fresh entry holds no receipt to read.
                else return () => void driver.revert(event)
            }
            if (event.type === "fork") return driver.fork(event)
        },
        // The typed lifecycle observer above owns the reason. CP-ctx-099 review r4 M01: a reconcile publication, the
        // missed-event repair included, also discards the session's cache-anchor state.
        invalidatePlaceholders: (sessionID) => services.resetCacheAnchors?.(sessionID),
        queueDropped: services.queueDropped,
        // The Core hook frame and pure owns predicate already exist. Native
        // registrations follow the handshake, never a temporary false owns answer.
        enrollmentReady: () => !activation.closed,
        log: (message, detail) => logger.debug(message, detail),
        loadRuntime: options.loadRuntime,
    })
    let installed = false
    let ownerRegistration: { dispose(): Promise<void> } | undefined
    const resources: Array<{ dispose(): Promise<void> }> = []
    let cleanup: Promise<void> | undefined
    const dispose = () => cleanup ??= (async () => {
        activation.close()
        const outcomes = await Promise.allSettled([
            ownerRegistration?.dispose() ?? Promise.resolve(),
            ...resources.reverse().map((resource) => resource.dispose()),
        ])
        await activation.dispose()
        driver.dispose()
        appliedCalls.dispose()
        observation.dispose()
        preparations.clear()
        services.dispose?.()
        const failed = outcomes.find((item) => item.status === "rejected")
        if (failed?.status === "rejected") throw failed.reason
    })()
    const contexts = new Map<Session.ID, Promise<void>>()
    try {
        // No session/model/event hook on an incompatible or missing-runtime host.
        // Keep the owner handle separate so disposal still closes Core callbacks
        // first and drains them before releasing the policy/kernel resources.
        ownerRegistration = await owner.register()
        resources.push(await ctx.session.hook("context", (raw) => {
            const event = raw as IcmV2ContextEvent
            if (activation.closed || !installed) return Promise.resolve()
            const claim = owner.claimContextPreparation(event)
            const paired = claim !== false
            // Interruption can abandon an unbudgeted context promise without cancelling its
            // RPC. Preserve this session's policy order; no lifecycle/state-writer mutex.
            const previous = contexts.get(event.sessionID) ?? Promise.resolve()
            const job = previous.catch(() => {}).then(async () => {
                // Recheck R3.1: every hook releases the session's held recovery read first, on every path below.
                services.beginContext?.(event)
                // CP-ctx-103 review F1: an aged receipt may be an interrupted request's, not this one's; admit it
                // as an unpaired event is admitted before contributing, and keep it paired if Core still agrees.
                if (!paired || claim === "aged") {
                    // An aged receipt can be its own cold preparation's, still publishing the entry: wait for it,
                    // as the fresh path below does, before admitting (review r3 R-A). A failed one admits nothing.
                    if (paired) await owner.waitForCold(event.sessionID).catch(() => {})
                    const entry = getSlot(event.sessionID), policy = entry?.policy
                    if (!entry || !policy) return // never owned, or already parked
                    // A warm slot without this request's owned preparation can be
                    // the first native load. Inspect Core once, before ANY fallback,
                    // cached system text, policy capture or stored contribution.
                    // CP-ctx-103 R5: refuse exactly this entry's lifetime; a restore during the read is not parked.
                    const refuse = () => refuseLifetime(context, event.sessionID, policy)
                    const view = await context.view(event.sessionID, { presented: false, boundary: "latest" })
                    // CP-ctx-103 M5: another owner took the session over. A takeover's enrollment follows the handover
                    // mark, so the check below would pass. R6: a view showing a newer enrollment (a return, ICM's own
                    // retake elsewhere) ended this entry's lifetime where it arrived; the identity check below returns.
                    if (view.owner !== "icm") { refuse(); return }
                    if (getSlot(event.sessionID) !== entry || entry.policy !== policy) return
                    const boundary = await readHandoverBoundary(context, event.sessionID, view, true)
                    if (isHandedOver(view, boundary)) { refuse(); return }
                    if (activation.closed || getSlot(event.sessionID) !== entry || entry.policy !== policy) return
                }
                try { await owner.waitForCold(event.sessionID) }
                catch (error) {
                    if (activation.closed) return
                    // CP-ctx-103 R5/R6 (review r4 item 3; r5 finding 4): the fallback below is for ICM's own failure in a
                    // session it manages. A failure from ownership loss adds nothing: recognized by its refusal, or, for
                    // any other error, by one fresh Core read on this failure path only (never on an ordinary request).
                    if (notManaging(error)) return
                    try {
                        const now = await context.view(event.sessionID, { presented: false, boundary: "latest" })
                        if (activation.closed || now.owner !== "icm" ||
                            isHandedOver(now, await readHandoverBoundary(context, event.sessionID, now, true))) return
                    } catch { return } // Core cannot say ICM manages it: add nothing
                    // CP-ctx-103 A2 (review r6 finding 6): checked after the last await, where the contribution is added
                    // (nothing below awaits).
                    if (activation.closed) return
                    logger.forSession(event.sessionID).error("ICM cold preparation failed", { error: String(error) })
                    void warn("ICM cold preparation failed; policy capture skipped. See the session log.")
                    // Known config/mode/tool flags still supply their own system part. This
                    // temporary prompt context is never an enrolled or persisted session.
                    const fallback = createSessionState()
                    fallback.agentName = event.agent
                    applyEnrollmentContextAwarenessPolicy(fallback, config.contextAwareness, {
                        sessionID: event.sessionID, isSubAgent: false, agentName: event.agent,
                        modelId: event.model.id, variant: undefined,
                    })
                    Object.assign(fallback.requestContext, { requestOnly: event.notices?.requestOnly,
                        servingModel: { providerID: event.model.providerID, modelID: event.model.id } })
                    observeManagementTools(event, fallback, config)
                    // The request's own API model ID chooses the mode as on the ordinary path
                    // (CP-ctx-089); the request-only compact warning goes to the session log.
                    resolveRequestMode(fallback, config, undefined,
                        (message, detail) => logger.forSession(event.sessionID).warn(message, detail),
                        // No window is known on this failure path (the context event carries none, and no
                        // preparation bound one): `auto` stays unresolved and renders as `cyclic`, as before.
                        { apiModelId: event.apiModelID, agentName: event.agent })
                    const text = renderIcmSystemPrompt(fallback, config, { instructionRefresh: instructionRefresh !== undefined })
                    if (text !== undefined) event.system.push({ type: "text", text })
                    return
                }
                await driver.context(event, paired)
            })
            contexts.set(event.sessionID, job)
            void job.finally(() => {
                if (contexts.get(event.sessionID) === job) contexts.delete(event.sessionID)
            }).catch(() => {})
            return activation.track(job)
        }))
        resources.push(await registerCompactDeliveryDefault(ctx.model, config))
            installed = true // external context capture begins only with its complete callback stack
    } catch (error) {
        await dispose().catch((cleanupError) => logger.error("ICM setup cleanup failed", { error: String(cleanupError) }))
        throw error
    }
    const staleStatus = noticeWithdraw &&
        ((sessionID: string, row: string) => driver.withdrawStaleStatus(sessionID as Session.ID, row, noticeWithdraw))
    return { owner, driver, appliedCalls, observation, dispose, instructionRefresh, staleStatus }
}
