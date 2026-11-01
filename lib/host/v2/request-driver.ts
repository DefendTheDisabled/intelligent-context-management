import type { Message, SystemPart } from "@opencode/ai/effect"
import type { Agent } from "@opencode/schema/agent"
import type { Model } from "@opencode/schema/model"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { PluginConfig } from "../../config"
import type { Logger } from "../../logger"
import type { SessionState } from "../../state/types"
import { resolveRequestMode } from "../../request-mode"
import { renderIcmSystemPrompt, shouldSaveContextSnapshot } from "../../hooks"
import { insertManagementContext } from "../../messages/inject"
import { storePreparedNotice, type PreparedIcmNotice } from "../../messages/stored-notices"
import { observePreparedPopulation } from "./policy-view"
import type { IcmV2OwnerSession } from "./owner"
import type { OwnerHooks, PreRenderFacts, View } from "./owner-contract"
import type { createAppliedCallReconciler } from "./applied-calls"
import { observeManagementTools } from "./management-capabilities"
import { rearmStoredNoticeKeys } from "../../state/notice-delivery"
import { markPersistPending } from "../../state/persistence"
import { accumulationAnchorFor } from "./state"
import type { LifecycleEvent } from "./owner-contract"

/** The ACF additions are structural: published stock SDK declarations omit them. */
export interface IcmV2ContextEvent {
    readonly sessionID: Session.ID
    readonly assistantMessageID?: SessionMessage.ID
    readonly agent: Agent.ID
    readonly model: Model.Ref
    readonly notices?: PreRenderFacts["notices"]
    readonly tools: Parameters<typeof observeManagementTools>[0]["tools"]
    messages: Message[]
    system: SystemPart[]
    tail?: Message[]
}
export type PolicyRender = Parameters<typeof insertManagementContext>
export interface IcmV2PolicyRender {
    messages: PolicyRender[3]
    regions?: PolicyRender[4]
    regionEvidenceReadFailed?: PolicyRender[5]
    active?: PolicyRender[6]
    topology?: PolicyRender[7]
    /** Explicitly reported by the actual accumulation-zeroing path. */
    accumulationReset?: boolean
    /** The token anchor that zeroing wrote (`accumulationAnchorFor`), in the policy figure's
     * currency; null is the deferred anchor, seeded by the next governing figure. The reconciler
     * owns it: the driver never derives it from a CAS view, a reading or a row position. */
    accumulationAnchor: number | null
}
interface RowDraft {
    readonly id: SessionMessage.ID
    readonly notice?: PreparedIcmNotice
    readonly tail: Message[]
    readonly snapshot: boolean
    storedAttempted: boolean
    persistAttempted: boolean
}

let absentToastShown = false

/** Keep only the bounded first-sight/cadence dependencies, never a notice log. */
export interface NoticeReceipt {
    id: string
    kind: "waiting" | "stored" | "unknown"
    /** Actual native row seq, never the enqueue tail or a presentation ordinal. */
    seq?: number
}
export function retainNoticeReceiptRows<T>(
    rows: Map<string, T>,
    notice: SessionState["noticeDelivery"],
) {
    const keep = new Set([
        ...Object.values(notice.successfulKeys).map((item) => item.key),
        notice.checkpoint?.key,
        notice.management?.key,
    ])
    for (const key of rows.keys()) if (!keep.has(key)) rows.delete(key)
}

/** Per-row policy and notice capture, not a second loader or presentation layer.
 * The only retained content is the approved once-captured notice draft. Raw views
 * and requests are never cached across rows. Core hooks still use owner.ts's
 * runtime/disposal gate and C0 budgets. Assembly must gate and own the context
 * callback's outstanding work as well, before it enables enrollment. */
export function createIcmV2RequestDriver(options: {
    config: PluginConfig
    logger: Logger
    getSlot: (sessionID: Session.ID) => IcmV2OwnerSession | undefined
    synthetic: (input: {
        sessionID: Session.ID
        text: string
        metadata: { stored_notice: { producer: string; key: string; kind?: string } }
    }) => Promise<{ readonly id: string; readonly kind?: "waiting" | "stored" }>
    warn: (message: string) => Promise<void>
    /** Once per NEW row, over this event's messages. M2a supplies the figure at
     * this boundary; M2b's policy uses it before v1's producers capture the draft. */
    reconcile: (
        event: IcmV2ContextEvent,
        facts: PreRenderFacts,
        entry: IcmV2OwnerSession,
    ) => Promise<IcmV2PolicyRender>
    accounting: Pick<OwnerHooks, "project" | "floor" | "prepared">
    /** Same reconciler/selector as the application bridge; activation owns its jobs. */
    appliedCalls: Pick<ReturnType<typeof createAppliedCallReconciler>, "preRender"> &
        Partial<Pick<ReturnType<typeof createAppliedCallReconciler>, "observePrepared">>
    persist: (
        sessionID: Session.ID,
        entry: IcmV2OwnerSession,
        accumulationAnchor?: number | null,
    ) => Promise<boolean>
}) {
    const factsBySession = new Map<Session.ID, PreRenderFacts>()
    const drafts = new WeakMap<
        IcmV2OwnerSession,
        { id: SessionMessage.ID; value: Promise<RowDraft>; captured?: RowDraft }
    >()
    // A failed state write retains only its irreducible anchor fact, as first captured. It is tried
    // once on the next NEW row, never repeatedly on the failed row's retries, and a later zeroing
    // replaces it. `previous` and `marker` are the durable anchor and compaction marker it was
    // captured against: a changed anchor, or a newer reset's marker (which can leave the anchor
    // unchanged, null both times), makes it stale.
    const pendingAnchor = new WeakMap<
        IcmV2OwnerSession,
        { anchor: number | null; previous: number | null; marker: number | null }
    >()
    const zeroings = new WeakMap<IcmV2OwnerSession, number>()
    const noticeRows = new WeakMap<IcmV2OwnerSession, Map<string, NoticeReceipt>>()
    const probes = new WeakMap<object, { row: string; attempt: number; keys: Set<string> }>()
    const absentLogged = new Set<Session.ID>()
    const logger = (id: Session.ID) => options.logger.forSession(id)
    const floorProposal = (batch: Awaited<ReturnType<OwnerHooks["floor"]>>["commit"]) =>
        batch && { base: batch.base, records: batch.records.map((record) => record.id), retired: [...(batch.retire ?? [])] }
    type FloorTrace = { mode: "prepare" | "late"; revision: number;
        commit: ReturnType<typeof floorProposal>; fallback: ReturnType<typeof floorProposal> }
    // XR-5: proposals, never acceptance evidence. Keep the last two returns since
    // prepared (late + prepare); no bodies, state blobs or request objects.
    const floorReturns = new Map<Session.ID, FloorTrace[]>()
    const entryFor = (id: Session.ID) => {
        const entry = options.getSlot(id)
        return entry?.policy && !entry.released ? entry : undefined
    }
    const rearmUnknownReset = (entry: IcmV2OwnerSession, rows?: Map<string, NoticeReceipt>) => {
        const state = entry.policy!
        const reset = state.noticeDelivery.successfulKeys.reset
        // K-8 carries this latch, not a receipt-id ledger. Restart/fork or a request-only
        // carrier can leave no row evidence: the director chose fresh composition over loss.
        if (!state.resetNoticeShown || (reset && rows?.has(reset.key))) return false
        state.resetNoticeShown = false
        state.noticeDelivery.resetAvailabilityDue = false
        return true
    }
    const observeFacts = (facts: PreRenderFacts) => {
        factsBySession.set(facts.sessionID, facts)
        // Promotion can precede this load and context may never run (abort/timeout).
        // "Waiting" was known only at its ack; another preparation makes it uncertain.
        const entry = entryFor(facts.sessionID)
        for (const receipt of entry && noticeRows.get(entry)?.values() || [])
            if (receipt.kind === "waiting") receipt.kind = "unknown"
    }
    const absent = async (id: Session.ID, missing: string) => {
        if (!absentLogged.has(id)) {
            absentLogged.add(id)
            logger(id).error("Notice stack absent", { missing })
        }
        if (!absentToastShown) {
            absentToastShown = true
            try {
                await options.warn(
                    `ICM requires acf-main-v2's notice stack (missing ${missing}). Using stored notices.`,
                )
            } catch (error) {
                logger(id).error("Notice stack operator warning failed", { error: String(error) })
            }
        }
    }
    const store = async (id: Session.ID, entry: IcmV2OwnerSession, notice?: PreparedIcmNotice) => {
        const policy = entry.policy!
        policy.requestContext.store = async (input) => {
            const receipt = await options.synthetic({
                sessionID: id,
                text: input.text,
                metadata: {
                    stored_notice: { producer: input.producer, key: input.key, kind: input.kind },
                },
            })
            if (typeof receipt?.id !== "string" || !receipt.id) return "refused"
            const rows = noticeRows.get(entry) ?? new Map<string, NoticeReceipt>()
            const existing = rows.has(input.key)
            rows.set(input.key, { id: receipt.id, kind: receipt.kind ?? "unknown" })
            noticeRows.set(entry, rows)
            return existing ? "existing" : "stored"
        }
        await storePreparedNotice(policy, notice, logger(id))
        // At most five cadence dependencies, including the two open lifetimes.
        // Lifecycle's targeted deletion/re-arm wiring remains an assembly gate.
        const rows = noticeRows.get(entry)
        if (rows) retainNoticeReceiptRows(rows, policy.noticeDelivery)
    }
    const capture = async (
        event: IcmV2ContextEvent,
        facts: PreRenderFacts,
        entry: IcmV2OwnerSession,
    ) => {
        const state = entry.policy!
        const rendered = await options.reconcile(event, facts, entry)
        const messages = [...rendered.messages]
        const length = messages.length
        const snapshot = shouldSaveContextSnapshot(options.config.snapshots, state)
        const resetCount = state.resetCount
        const nativeTail: string[] = []
        const notice = insertManagementContext(
            state,
            options.config,
            logger(event.sessionID),
            messages,
            rendered.regions,
            rendered.regionEvidenceReadFailed,
            rendered.active,
            rendered.topology,
            (texts) => nativeTail.push(...texts),
        )
        const serial = state.accumulationZeroing?.serial ?? 0
        if (rendered.accumulationReset || serial !== (zeroings.get(entry) ?? 0) || state.resetCount !== resetCount)
            pendingAnchor.set(entry, {
                // Site-(b) settlement occurs inside inject, after the supplied render.
                anchor: state.resetCount !== resetCount
                    ? accumulationAnchorFor(state, state.contextAwareness.lastTokenCount)
                    : rendered.accumulationAnchor,
                previous: entry.ownerState.accumulationAnchor,
                marker: entry.ownerState.compactionProcessedSeq,
            })
        zeroings.set(entry, serial)
        const tailText = [...nativeTail, ...messages.slice(length).map((message) =>
            message.parts
                .filter((part) => part.type === "text")
                .map((part) => part.text)
                .join("\n"),
        )]
        const textMessage = (text: string): Message => ({
            role: "user",
            content: [{ type: "text", text }],
        })
        const tail = tailText.map(textMessage)
        // A policy change on a retry changes ONLY the carrier. It never runs a
        // second producer or spends a step; the same captured text is delivered.
        const captured =
            notice ??
            (tail.length
                ? {
                      text: tailText.join("\n"),
                      key: `prep:${event.assistantMessageID}`,
                      shown: [],
                  }
                : undefined)
        state.noticeDelivery.firstPreparation = false
        state.noticeDelivery.restartPhaseDue = false
        state.managementAppliedSinceNotice = false
        if (!state.assessmentCheckpointActive) state.noticeDelivery.checkpoint = null
        if (!state.contextAwareness.managementPhaseActive) state.noticeDelivery.management = null
        state.managementPhaseActiveLastStep = state.contextAwareness.managementPhaseActive
        state.managementStatusDueThisStep = false
        state.resetEndThisPreparation = null
        return {
            id: event.assistantMessageID!,
            notice: captured,
            tail: tail.length ? tail : captured ? [textMessage(captured.text)] : [],
            snapshot,
            storedAttempted: false,
            persistAttempted: false,
        }
    }
    const context = async (event: IcmV2ContextEvent) => {
        const entry = entryFor(event.sessionID)
        if (!entry) return
        const id = event.assistantMessageID
        const state = entry.policy!
        const facts = factsBySession.get(event.sessionID)
        Object.assign(state.requestContext, {
            sessionID: event.sessionID,
            responseID: id,
            purpose: "prompt",
            servingModel: { providerID: event.model.providerID, modelID: event.model.id },
            requestOnly: event.notices?.requestOnly,
            store: undefined,
            declare: undefined,
        })
        observeManagementTools(event, state, options.config)
        const appendSystem = () => {
            const system = renderIcmSystemPrompt(state, options.config)
            if (system !== undefined) event.system.push({ type: "text", text: system })
        }
        if (!id || !facts) {
            logger(event.sessionID).error("ICM context capture skipped", {
                missing: !id ? "assistantMessageID" : "preRender facts",
            })
            appendSystem()
            return
        }
        if (drafts.get(entry)?.id !== id)
            resolveRequestMode(state, options.config, undefined, (message, detail) =>
                logger(event.sessionID).warn(message, detail),
            )
        const stored = event.notices?.requestOnly !== "allow" || !Array.isArray(event.tail)
        if (!event.notices) await absent(event.sessionID, "notices")
        else if (event.notices.requestOnly === "allow" && !Array.isArray(event.tail))
            await absent(event.sessionID, "tail")
        // Mode has already read the actual policy. Producer clocks read the
        // actual carrier (stored on either absence path), never assume compact.
        state.requestContext.requestOnly = stored ? "refuse" : "allow"
        let row = drafts.get(entry)
        if (row?.id !== id) {
            // Reconcile may have spent a clock before failing. Without proof of
            // the contrary, consume this row rather than double-spend on retry.
            row = {
                id,
                value: capture(event, facts, entry).catch((error): RowDraft => {
                    logger(event.sessionID).error("ICM row capture failed; row consumed", {
                        error: String(error),
                    })
                    return {
                        id,
                        tail: [],
                        snapshot: shouldSaveContextSnapshot(options.config.snapshots, state),
                        storedAttempted: true,
                        persistAttempted: true,
                    }
                }),
            }
            drafts.set(entry, row)
        }
        const draft = await row.value
        row.captured = draft
        if (stored) {
            // P10 consumes even a refused/failed write. A retry never resends it.
            if (!draft.storedAttempted) {
                draft.storedAttempted = true
                await store(event.sessionID, entry, draft.notice)
            }
        } else event.tail!.push(...draft.tail)
        if (!draft.persistAttempted) {
            draft.persistAttempted = true
            const pending = pendingAnchor.get(entry)
            if (
                pending &&
                (pending.previous !== entry.ownerState.accumulationAnchor ||
                    pending.marker !== entry.ownerState.compactionProcessedSeq)
            )
                pendingAnchor.delete(entry)
            try {
                if (await options.persist(event.sessionID, entry, pendingAnchor.get(entry)?.anchor))
                    pendingAnchor.delete(entry)
            } catch (error) {
                logger(event.sessionID).error("ICM policy event deferred", { error: String(error) })
            }
        }
        appendSystem()
    }
    const hooks: Omit<OwnerHooks, "lifecycle"> = {
        async preRender(facts) {
            const entry = entryFor(facts.sessionID)
            if (!entry || factsBySession.get(facts.sessionID) !== facts) return
            entry.boundary = facts.model
            try {
                await options.appliedCalls.preRender(facts, entry)
            } catch (error) {
                // The reconciler contains its known restoration-defect path.
                // An unexpected failure must not veto peer accounting/floor work.
                logger(facts.sessionID).error(
                    "ICM applied-call preparation failed; peer work continues",
                    {
                        error: String(error),
                    },
                )
                try {
                    void options.warn(
                        "ICM applied-call preparation failed; existing input may remain. See the session log.",
                    ).catch((warning) =>
                        logger(facts.sessionID).error("ICM applied-call operator warning failed", {
                            error: String(warning),
                        }),
                    )
                } catch (warning) {
                    logger(facts.sessionID).error("ICM applied-call operator warning failed", {
                        error: String(warning),
                    })
                }
            }
        },
        async project(input) {
            const entry = entryFor(input.sessionID)
            if (entry) {
                const pending = new Map<string, string>()
                for (const lifetime of [entry.policy!.noticeDelivery.checkpoint, entry.policy!.noticeDelivery.management]) {
                    const receipt = lifetime?.key && noticeRows.get(entry)?.get(lifetime.key)
                    if (lifetime && !lifetime.firstResponseID && lifetime.key && receipt)
                        pending.set(receipt.id, lifetime.key)
                }
                const keys = new Set<string>()
                if (pending.size) {
                    // An unseen opener is newer than the bound reading. Walk
                    // only that delta; an absent anchor takes the full-view
                    // fallback. Removed objects left in sources are not evidence.
                    for (let i = input.request.messages.length - 1; i >= 0; i--) {
                        const message = input.request.messages[i]
                        if (message.id && message.id === input.reading?.assistantMessageID) break
                        const source = input.sources.get(message)
                        const key = source && pending.get(source.row)
                        if (key) keys.add(key)
                        if (keys.size === pending.size) break
                    }
                    probes.set(input.request, {
                        row: input.assistantMessageID,
                        attempt: input.attempt,
                        keys,
                    })
                }
            }
            // First-sight evidence survives a counting failure/timeout. That
            // failure must not turn a genuinely shown opener into an unseen one.
            return options.accounting.project(input)
        },
        async floor(input) {
            const result = await options.accounting.floor(input)
            const trace = { mode: input.mode, revision: input.revision,
                commit: floorProposal(result.commit), fallback: floorProposal(result.fallback) }
            floorReturns.set(input.sessionID, [...(floorReturns.get(input.sessionID) ?? []), trace].slice(-2))
            logger(input.sessionID).debug("ICM floor returned", { floorReturn: JSON.stringify(trace) })
            return result
        },
        async prepared(input) {
            // R-77 also observes a timed-out cold restoration before any policy
            // entry exists. Accepted writes are not evidence about this load.
            options.appliedCalls.observePrepared?.(input)
            const ownFloorReturns = floorReturns.get(input.sessionID) ?? []
            floorReturns.delete(input.sessionID)
            logger(input.sessionID).debug("Prepared observed", {
                assistantMessageID: input.assistantMessageID, attempt: input.attempt,
                revision: input.revision, floor: input.floor && JSON.stringify(input.floor),
                ownFloorReturns: JSON.stringify(ownFloorReturns),
            })
            const entry = entryFor(input.sessionID)
            const frame = entry && drafts.get(entry)
            const draft = frame?.id === input.assistantMessageID ? frame.captured : undefined
            const save =
                draft?.snapshot ||
                options.config.snapshots === "all" ||
                (options.config.snapshots === "management" &&
                    ((entry && shouldSaveContextSnapshot("management", entry.policy!)) ||
                        (input.floor && input.floor.accepted !== "none")))
            // The logger serializes synchronously here, before accounting or
            // any I/O await can outlive Core's observation budget.
            const snapshot = save
                ? logger(input.sessionID).savePreparedRequest(input.sessionID, input.request)
                : undefined
            if (!entry) {
                await snapshot
                return
            }
            const state = entry.policy!
            const probe = probes.get(input.request)
            probes.delete(input.request)
            if (probe?.row === input.assistantMessageID && probe.attempt === input.attempt)
                for (const key of probe.keys) {
                    const receipt = noticeRows.get(entry)?.get(key)
                    if (receipt) receipt.kind = "stored" // presentation proves a stored row; an ack does not
                }
            for (const lifetime of [
                state.noticeDelivery.checkpoint,
                state.noticeDelivery.management,
            ]) {
                const sourced =
                    probe?.row === input.assistantMessageID &&
                    probe.attempt === input.attempt &&
                    !!lifetime?.key &&
                    probe.keys.has(lifetime.key)
                if (lifetime && !lifetime.requestOnly && !lifetime.firstResponseID && sourced)
                    lifetime.firstResponseID = input.assistantMessageID
            }
            observePreparedPopulation(entry, input)
            await options.accounting.prepared(input)
            await snapshot
            // Post-floor notice assembly is not installed: a directive-only
            // addendum would lose v1's phase/figure/topology/footer carrier.
        },
    }
    return {
        context, hooks, observeFacts,
        /** Stored seq >= Core's inclusive boundary proves deletion; unknown stored/ambiguous
         * receipts re-arm conservatively. Known waiting receipts use Q-AJ2, never a tail guess. */
        revert(event: Extract<LifecycleEvent, { type: "revert" }>) {
            const dropped = Array.isArray(event.droppedSyntheticIDs) ? new Set<string>(event.droppedSyntheticIDs) : null
            if (dropped === null)
                logger(event.sessionID).warn("ICM revert lacks droppedSyntheticIDs; re-arming unobserved notice receipts", { boundary: event.boundary })
            const entry = entryFor(event.sessionID)
            const rows = entry && noticeRows.get(entry)
            if (!entry) return
            const keys = new Set<string>()
            for (const [key, receipt] of rows ?? []) if (receipt.kind === "waiting"
                ? dropped === null || dropped.has(receipt.id)
                : receipt.seq === undefined || receipt.seq >= event.boundary) {
                keys.add(key)
                rows!.delete(key)
            }
            const changed = rearmStoredNoticeKeys(entry.policy!, keys)
            if (rearmUnknownReset(entry, rows) || changed)
                markPersistPending(entry.policy!, "removed-stored-reset-availability")
        },
        /** Capture bounded receipt/cadence metadata now, never the parent's draft or text;
         * apply after the child's normalized entry is published. */
        fork(event: Extract<LifecycleEvent, { type: "fork" }>) {
            const parent = entryFor(event.parentID)
            const receipts = [...(parent && noticeRows.get(parent) || [])].map(([key, receipt]) => [key, { ...receipt }] as const)
            const keys = { ...parent?.policy?.noticeDelivery.successfulKeys }
            return () => {
                const child = entryFor(event.sessionID)
                if (!child) return
                const remap = new Map<string, string>(event.rows)
                const copied = new Map<string, NoticeReceipt>()
                const missing = new Set<string>()
                for (const [key, receipt] of receipts) {
                    const id = remap.get(receipt.id)
                    if (id) copied.set(key, { ...receipt, id, kind: "stored" }) // Core forks preserve seq
                    else missing.add(key) // typed fork pairs, not raw absence, prove non-copy
                }
                Object.assign(child.policy!.noticeDelivery.successfulKeys, keys)
                noticeRows.set(child, copied)
                const changed = rearmStoredNoticeKeys(child.policy!, missing)
                if (rearmUnknownReset(child, copied) || changed)
                    markPersistPending(child.policy!, "fork-stored-reset-availability-not-copied")
            }
        },
        /** Raw metadata is durability evidence, NOT first sight. Only prepared can set that clock. */
        observeReceiptRows(id: Session.ID, metadata: View["rows"]) {
            const entry = entryFor(id)
            const receipts = entry && noticeRows.get(entry)
            if (!receipts?.size) return
            const byID = new Map([...receipts.values()].map((receipt) => [receipt.id, receipt]))
            for (const row of metadata) {
                const receipt = byID.get(row.id)
                if (receipt && row.type === "synthetic" && Number.isSafeInteger(row.seq) && row.seq >= 0) {
                    receipt.kind = "stored"
                    receipt.seq = row.seq
                }
            }
        },
        /** Bounded metadata only; no captured text is exposed. */
        receipts(id: Session.ID): readonly NoticeReceipt[] {
            const entry = entryFor(id)
            return [...(entry && noticeRows.get(entry)?.values() || [])].map((receipt) => ({ ...receipt }))
        },
        forget(id: Session.ID) { factsBySession.delete(id); floorReturns.delete(id) },
        dispose: () => { factsBySession.clear(); floorReturns.clear() },
    }
}
