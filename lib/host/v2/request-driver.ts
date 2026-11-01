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
import type { OwnerHooks, PreRenderFacts } from "./owner-contract"
import type { createAppliedCallReconciler } from "./applied-calls"
import { observeManagementTools } from "./management-capabilities"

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
    /** The reconciler owns this epoch cursor's restart semantics. The driver
     * does not infer it from a CAS view or equate a reading with the whole load. */
    epochStart: number | null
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
export function retainNoticeReceiptRows(
    rows: Map<string, string>,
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
    }) => Promise<{ readonly id: string }>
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
    appliedCalls: Pick<ReturnType<typeof createAppliedCallReconciler>, "preRender">
    persist: (
        sessionID: Session.ID,
        entry: IcmV2OwnerSession,
        epochStart?: number | null,
    ) => Promise<boolean>
}) {
    const factsBySession = new Map<Session.ID, PreRenderFacts>()
    const drafts = new WeakMap<
        IcmV2OwnerSession,
        { id: SessionMessage.ID; value: Promise<RowDraft>; captured?: RowDraft }
    >()
    // A failed state write retains only its irreducible epoch fact. It is tried
    // once on the next NEW row, never repeatedly on the failed row's retries.
    const pendingEpoch = new WeakMap<
        IcmV2OwnerSession,
        { start: number | null; previous: number | null }
    >()
    const noticeRows = new WeakMap<IcmV2OwnerSession, Map<string, string>>()
    const probes = new WeakMap<object, { row: string; attempt: number; keys: Set<string> }>()
    const absentLogged = new Set<Session.ID>()
    const logger = (id: Session.ID) => options.logger.forSession(id)
    const entryFor = (id: Session.ID) => {
        const entry = options.getSlot(id)
        return entry?.policy && !entry.released ? entry : undefined
    }
    const observeFacts = (facts: PreRenderFacts) => {
        factsBySession.set(facts.sessionID, facts)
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
            const rows = noticeRows.get(entry) ?? new Map<string, string>()
            const existing = rows.has(input.key)
            rows.set(input.key, receipt.id)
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
        const notice = insertManagementContext(
            state,
            options.config,
            logger(event.sessionID),
            messages,
            rendered.regions,
            rendered.regionEvidenceReadFailed,
            rendered.active,
            rendered.topology,
        )
        if (rendered.accumulationReset || state.resetCount !== resetCount)
            pendingEpoch.set(entry, {
                start: rendered.epochStart,
                previous: entry.ownerState.accumulationEpochStart,
            })
        const tailText = messages.slice(length).map((message) =>
            message.parts
                .filter((part) => part.type === "text")
                .map((part) => part.text)
                .join("\n"),
        )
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
        state.requestContext = {
            sessionID: event.sessionID,
            responseID: id,
            purpose: "prompt",
            servingModel: { providerID: event.model.providerID, modelID: event.model.id },
            requestOnly: event.notices?.requestOnly,
        }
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
            const epoch = pendingEpoch.get(entry)
            if (epoch && epoch.previous !== entry.ownerState.accumulationEpochStart)
                pendingEpoch.delete(entry)
            try {
                if (await options.persist(event.sessionID, entry, pendingEpoch.get(entry)?.start))
                    pendingEpoch.delete(entry)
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
                for (const lifetime of [
                    entry.policy!.noticeDelivery.checkpoint,
                    entry.policy!.noticeDelivery.management,
                ]) {
                    const row = lifetime?.key && noticeRows.get(entry)?.get(lifetime.key)
                    if (lifetime && !lifetime.firstResponseID && lifetime.key && row)
                        pending.set(row, lifetime.key)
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
        floor: options.accounting.floor,
        async prepared(input) {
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
            logger(input.sessionID).debug("Prepared observed", {
                assistantMessageID: input.assistantMessageID,
                attempt: input.attempt,
                revision: input.revision,
                floor: input.floor,
            })
            await options.accounting.prepared(input)
            await snapshot
            // Post-floor notice assembly is not installed: a directive-only
            // addendum would lose v1's phase/figure/topology/footer carrier.
        },
    }
    return { context, hooks, observeFacts, dispose: () => factsBySession.clear() }
}
