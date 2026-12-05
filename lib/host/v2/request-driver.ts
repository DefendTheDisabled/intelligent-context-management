import type { Message, SystemPart } from "@opencode/ai/effect"
import type { Agent } from "@opencode/schema/agent"
import type { Model } from "@opencode/schema/model"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { PluginConfig } from "../../config"
import type { Logger } from "../../logger"
import { deriveEffectiveProtection } from "../../effective-protection"
import type { SessionState } from "../../state/types"
import { resolveRequestMode } from "../../request-mode"
import { renderIcmSystemPrompt, shouldSaveContextSnapshot } from "../../hooks"
import { insertManagementContext, settleUnwoundOnPathA, type UnwoundTerminalDisposition } from "../../messages/inject"
import { storePreparedNotice, type PreparedIcmNotice } from "../../messages/stored-notices"
import { observePreparedPopulation } from "./policy-view"
import type { IcmV2OwnerSession } from "./owner"
import type { OwnerHooks, PreRenderFacts, View } from "./owner-contract"
import type { createAppliedCallReconciler } from "./applied-calls"
import { observeManagementTools } from "./management-capabilities"
import { rearmStoredNoticeKeys } from "../../state/notice-delivery"
import { markPersistPending } from "../../state/persistence"
import { accumulationAnchorFor } from "./state"
import { knownWindow } from "./accounting-facts"
import type { LifecycleEvent } from "./owner-contract"
import type { FloorFacts, FloorReceipt } from "./floor"
import { CorePreInstallRefusal } from "./records/errors"
import { buildOverflowWarnings } from "../../messages/overflow-protection"
import { COMMIT_DEGRADED_USER_WARNING } from "../../state/bind"
import { buildUnrenderableBlocksWarning } from "../../state/compress-journal"
import { awaitIcmApplication, icmApplicationRunning, IcmV2ReadinessDeclined, IcmV2CaptureDeferred, ICM_CAPTURE_WAIT_MS, icmApplicationsBegun, holdIcmReceiptDecision, settleIcmReceiptDecision } from "./state-commit"
import { createSnapshotPublicationNames } from "../../log-paths"
import { isBareContextStatus, preparationNoticeRow, type NoticeWithdraw } from "./stale-status"
import { samplePhase, snapshotFacts, type SnapshotCapture, type SnapshotCaptureRecord, type SnapshotPhase } from "./snapshot-record"

export { ICM_CAPTURE_WAIT_MS }
/** A row's observation witness, as of its context hook: the prepared row whose response its capture observes as
 * terminal (F5), and the observation itself once made (F10). */
export interface IcmV2TerminalAt {
    readonly prepared: string | undefined
    /** The row's observation, kept by its first capture attempt; a retried take reuses it (F10). */
    observed?: { readonly isNewTurn: boolean }
}
/** A capture this row deferred behind ICM's own application: the ordinary one or a floor suffix. */
type Deferred = { suffix: boolean; take: () => Promise<RowDraft> }

/** The ACF additions are structural: published stock SDK declarations omit them. */
export interface IcmV2ContextEvent {
    readonly sessionID: Session.ID
    readonly assistantMessageID?: SessionMessage.ID
    readonly agent: Agent.ID
    readonly model: Model.Ref
    /** The model ID Core sends to the provider (`session.context`, model-request.ts). */
    readonly apiModelID?: string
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
    /** R91: this context's own N predicts a floor round, not its acceptance. */
    overflowPending?: boolean
}
/** Scalar causality only: a new row/terminal/plan, phase entry, reset or lifecycle repair
 * invalidates an older decision. Application evidence A/Q and accounting are NOT restored. */
const terminalScope = (state: SessionState) => [
    state.transformGeneration, state.lastObservedTerminalAssistantId,
    state.managementActivityGeneration, state.phaseReason, state.checkpointEpoch,
    state.resetActive, state.resetCount, state.contextAwareness.managementCycleCount,
    state.accumulationZeroing?.serial ?? 0, JSON.stringify(state.initControlRecord),
] as const
interface RowDraft {
    readonly id: SessionMessage.ID
    readonly notice?: PreparedIcmNotice
    readonly tail: Message[]
    readonly snapshot: boolean
    /** CP-ctx-081: the snapshot header's phase, sampled beside `snapshot` (absent when snapshots are off). */
    readonly phase?: SnapshotPhase
    storedAttempted: boolean
    persistAttempted: boolean
    /** `deferred`: unwound to wait for THIS row's floor (R-91), not yet decided. `pathAFailed`: the
     * row's prepared found PATH A failing at the final projection, so the next row decides it. */
    terminal?: { value: UnwoundTerminalDisposition; scope: ReturnType<typeof terminalScope>; application: number
        deferred: boolean; pathAFailed?: boolean }
}

let absentToastShown = false

/** Keep only the bounded first-sight/cadence dependencies, never a notice log. */
export interface NoticeReceipt {
    id: string
    kind: "waiting" | "stored" | "unknown"
    /** Actual native row seq, never the enqueue tail or a presentation ordinal. */
    seq?: number
    /** O1: this stored synthetic row was read, its seq not. Core deletes rows only by revert, as the
     * suffix `seq >= boundary`, and delivers the event after (session/projector.ts RevertEvent.Committed),
     * so whether the row survives a revert IS whether `seq < boundary`: revert reads that presence. */
    rowSeen?: true
}
/** The stored-notice keys a cadence slot or a checkpoint/management lifetime still names: their receipts are the evidence
 * that slot's or lifetime's first sight and repair read. */
export function noticeDependencyKeys(notice: SessionState["noticeDelivery"]): Set<string | null | undefined> {
    return new Set([
        ...Object.values(notice.successfulKeys).map((item) => item.key),
        notice.checkpoint?.key,
        notice.management?.key,
    ])
}
export function retainNoticeReceiptRows<T>(
    rows: Map<string, T>,
    notice: SessionState["noticeDelivery"],
    storing?: { has(key: string): boolean },
) {
    const keep = noticeDependencyKeys(notice)
    // A key another store is still writing keeps its receipt: that store's shown callbacks may yet bind a slot or
    // lifetime to it (CP-ctx-094 review r16 S1).
    for (const key of rows.keys()) if (!keep.has(key) && !storing?.has(key)) rows.delete(key)
}

/** Per-row policy and notice capture, not a second loader or presentation layer.
 * The only retained content is the approved once-captured notice draft. Raw views
 * and requests are never cached across rows. Core hooks still use owner.ts's
 * runtime/disposal gate and C0 budgets. Assembly must gate and own the context
 * callback's outstanding work as well, before it enables enrollment. */
export function createIcmV2RequestDriver(options: {
    config: PluginConfig
    /** CP-ctx-080 I-4: the host carries the instruction-refresh seam (activation's detection). */
    instructionRefresh?: boolean
    logger: Logger
    getSlot: (sessionID: Session.ID) => IcmV2OwnerSession | undefined
    active: () => boolean
    synthetic: (input: {
        sessionID: Session.ID
        text: string
        metadata: { stored_notice: { producer: string; key: string; kind?: string } }
    }) => Promise<{ readonly id: string; readonly kind?: "waiting" | "stored"
        /** The notice Core admitted (CP-ocp-124 hosts return the whole synthetic): a same-key write returns the copy
         * already admitted, whose text can differ from this draft (CP-ctx-094 C-2). */
        readonly payload?: { readonly text?: unknown } }>
    warn: (message: string) => Promise<void>
    /** Q-AT: the warnings v1 put in chat (V `lib/hooks.ts` `emitUserFacingWarnings`: overflow, degraded
     * commit, unrenderable blocks) become a user-only note where Core stores one; absent, `warn`. */
    chat?: (sessionID: Session.ID, message: string) => Promise<void>
    /** Once per NEW row, over this event's messages. M2a supplies the figure at
     * this boundary; M2b's policy uses it before v1's producers capture the draft. */
    reconcile: (
        event: IcmV2ContextEvent,
        facts: PreRenderFacts,
        entry: IcmV2OwnerSession,
        /** The terminal response as this row's context hook saw it, for a capture run later (F5). */
        terminalAt?: IcmV2TerminalAt,
    ) => Promise<IcmV2PolicyRender>
    accounting: Pick<OwnerHooks, "project" | "floor" | "prepared"> & Partial<Pick<OwnerHooks, "preRender">>
    /** Already proved by floor.preRender, never proposals, a figure, or prepared.floor. */
    floorFacts?: (sessionID: string) => FloorFacts | undefined
    /** N-2: the row whose own tier-zero failure the floor settled (v1's settlement consumes its exit). */
    floorFailedRow?: (sessionID: string) => string | undefined
    /** Current figure/render only, including real withholding metadata from its one fresh
     * management read. MUST NOT run beginNoticePreparation or the semantic phase clock. */
    reconcileAfterFloor?: (
        event: IcmV2ContextEvent,
        facts: PreRenderFacts,
        entry: IcmV2OwnerSession,
    ) => Promise<IcmV2PolicyRender>
    /** Same reconciler/selector as the application bridge; activation owns its jobs. */
    appliedCalls: Pick<ReturnType<typeof createAppliedCallReconciler>, "preRender"> &
        Partial<Pick<ReturnType<typeof createAppliedCallReconciler>, "observePrepared">>
    persist: (
        sessionID: Session.ID,
        entry: IcmV2OwnerSession,
        accumulationAnchor?: number | null,
    ) => Promise<boolean>
    /** Test seam for ICM_CAPTURE_WAIT_MS. */
    captureWaitMs?: number
    /** The owner's preparation this request skipped behind a running own application, if any is owed. */
    prepareSkipped?: (sessionID: Session.ID) => Promise<void> | undefined
    /** Recheck R3.1: called first in every context hook, before any early return. */
    beginContext?: (event: IcmV2ContextEvent) => void
    /** O1: the stored rows with these ids (Core's `bodies`, unpresented), for revert's receipt presence. */
    storedRows?: (sessionID: Session.ID, ids: readonly string[]) => Promise<readonly { readonly id: string; readonly type: string }[]>
}) {
    const factsBySession = new Map<Session.ID, PreRenderFacts>()
    const drafts = new WeakMap<
        IcmV2OwnerSession,
        { id: SessionMessage.ID; value: Promise<RowDraft>; captured?: RowDraft; suffix?: Promise<RowDraft>; ownFloorRevision?: number; warnedFloor?: number
            /** Captures this row deferred past their bound behind ICM's own running application. */
            deferred: Deferred[]; recompute?: Promise<void> }
    >()
    // A receipt is an event, not a perpetual reason to publish. Only this numeric watermark
    // crosses rows; the floor owns the bounded proof metadata and no request is retained here.
    const consumedFloor = new WeakMap<IcmV2OwnerSession, number>()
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
    /** CP-ctx-094 C-2: the preparation notices stored for the latest row, each with the receipt Core returned, the text
     * that receipt holds and when its figure was read (`readAt`), and the row whose own execute-management applied a
     * queue. Process memory only: a restart forgets both, and the stale status then shows once, as before C-2. */
    type RowNotice = { id: string; text: string | undefined; read: number | undefined }
    const rowNotices = new WeakMap<IcmV2OwnerSession, { row: string; notices: Map<string, RowNotice> }>()
    /** The row whose own execute-management applied a queue, with what that execute bound BEFORE its application began
     * (review r14 B1, S2): the policy it applied to, how many ICM applications the entry had then begun (`before`), and
     * Core's withdrawal. */
    type AppliedRow = { row: string; policy: SessionState; before: number; withdraw: NoticeWithdraw }
    const appliedRow = new WeakMap<IcmV2OwnerSession, AppliedRow>()
    /** How many ICM applications the entry had begun when each captured notice's text was composed: taken in the same
     * synchronous step that reads and formats its figure, after the capture's last await, so it is never earlier than
     * the figure's own measurement (review r14 B1). A reused draft keeps its own: never stamped at store time. */
    const readAt = new WeakMap<PreparedIcmNotice, number>()
    /** The figure was read while no more applications had begun than had begun when the execute bound itself, so before
     * that execute's application began: it describes the context before it. Anything else is uncertain and kept: a
     * missed withdrawal shows the old figure once (R-1, R-6), a wrong one would lose the current figure. */
    const predates = (read: number | undefined, applied: AppliedRow) => read !== undefined && read <= applied.before
    /** Keys whose store is still running, per entry (review r15 blocking): Core's receipt is recorded before the draft's
     * shown callbacks run, and a callback can bind a cadence slot or lifetime to that key. Until those callbacks have run
     * the receipt is the store's to decide, never the execute pass's. A count, since two stores can share a key. */
    const storing = new WeakMap<IcmV2OwnerSession, Map<string, number>>()
    const storingCount = (entry: IcmV2OwnerSession, key: string, delta: number) => {
        const keys = storing.get(entry) ?? new Map<string, number>()
        const count = (keys.get(key) ?? 0) + delta
        if (count > 0) keys.set(key, count)
        else keys.delete(key)
        storing.set(entry, keys)
    }
    /** A request's notice first-sight probe and (CP-ctx-081 C-2) Core's source map and `project` facts, kept from
     * `project` to the same preparation's `prepared`. Keyed by the request's MESSAGE LIST, not the request object:
     * when Core's max-tokens refit changes the output limit it hands `prepared` a new request object over the same
     * messages (`prepare.ts` `fitted`, a shallow copy), and an object key then lost both entries. Each entry also
     * names Core's preparation identity (row, attempt and revision, the triple `ContextReadings.bind` records), so it
     * credits only that preparation. A floor rerender is a new revision and a new list with its own `project`. Never
     * looked up by session, row or content, so an entry is never borrowed from another attempt. */
    type Preparation = { row: string; attempt: number; revision: number }
    const samePreparation = (kept: Preparation | undefined, input: { assistantMessageID: string; attempt: number; revision: number }) =>
        kept?.row === input.assistantMessageID && kept.attempt === input.attempt && kept.revision === input.revision
    const probes = new WeakMap<object, Preparation & { keys: Set<string> }>()
    const captures = new WeakMap<object, Preparation & { record: SnapshotCaptureRecord }>()
    const samplePhaseFor = (state: SessionState) =>
        options.config.snapshots === "off" ? undefined : samplePhase(state, "row-capture")
    const absentLogged = new Set<Session.ID>()
    const logger = (id: Session.ID) => options.logger.forSession(id)
    const floorProposal = (batch: Awaited<ReturnType<OwnerHooks["floor"]>>["commit"]) =>
        batch && { base: batch.base, records: batch.records.map((record) => record.id), retired: [...(batch.retire ?? [])] }
    // XR-5: proposals, never acceptance evidence. Only whether each of the last two returns
    // since prepared (late + prepare) proposed a batch, for v1's prevention-failed warning.
    const floorReturns = new Map<Session.ID, { mode: "prepare" | "late"; proposed: boolean }[]>()
    const entryFor = (id: Session.ID) => {
        if (!options.active()) return undefined
        const entry = options.getSlot(id)
        return entry?.policy ? entry : undefined
    }
    const current = (id: Session.ID, entry: IcmV2OwnerSession, policy: SessionState) =>
        entryFor(id) === entry && entry.policy === policy
    const userWarning = (sessionID: Session.ID, message: string) =>
        options.chat ? options.chat(sessionID, message) : options.warn(message)
    const warnOverflow = (state: SessionState) => {
        const outcome = state.lastOverflowProjection?.outcome
        const warnings = outcome ? buildOverflowWarnings(outcome) : []
        for (const warning of warnings) void userWarning(state.sessionId as Session.ID, warning.message)
        return warnings.length > 0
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
                    `ICM requires the notice stack of acf-opencode v2.2.5-acf.1 or later (missing ${missing}). Using stored notices.`,
                )
            } catch (error) {
                logger(id).error("Notice stack operator warning failed", { error: String(error) })
            }
        }
    }
    /**
     * CP-ctx-094 C-2: decides one stored preparation notice of the applied row, once; the execute's withdrawal pass and a
     * late store acknowledgement (review r14 S1) share it. Withdraws, by its exact receipt and key, only a notice whose
     * admitted text is the bare figure, whose figure was read before the application began, and whose key no cadence slot
     * or checkpoint/management lifetime names (its receipt is then that slot's or lifetime's first-sight evidence: review
     * r12 B1). Anything else stays as it was. False, deciding nothing, once the entry or the policy the execute bound is
     * no longer current (a replacement: set-aside, re-enrollment, cold restore; Astra item 6, review r14 S2).
     */
    const decideStale = async (sessionID: Session.ID, entry: IcmV2OwnerSession, applied: AppliedRow, key: string): Promise<boolean> => {
        if (!current(sessionID, entry, applied.policy)) return false
        const held = rowNotices.get(entry)
        const notice = held?.row === applied.row ? held.notices.get(key) : undefined
        if (!notice) return true
        // Its store is still running: the store decides it once its shown callbacks have run (review r15 blocking).
        if (storing.get(entry)?.has(key)) return true
        held!.notices.delete(key)
        if (notice.text === undefined) {
            logger(sessionID).debug("ICM stale status kept: Core returned no notice text", { key })
            return true
        }
        if (!isBareContextStatus(notice.text)) return true
        if (!predates(notice.read, applied)) {
            logger(sessionID).debug("ICM stale status kept: its figure was read after the application began", { key })
            return true
        }
        if (noticeDependencyKeys(applied.policy.noticeDelivery).has(key)) {
            logger(sessionID).debug("ICM stale status kept: a notice lifetime depends on it", { key })
            return true
        }
        const started = Date.now()
        const outcome = await applied.withdraw({ sessionID, noticeID: notice.id, key })
        const detail = { key, outcome, ms: Date.now() - started }
        if (outcome === "withdrawn") {
            const rows = noticeRows.get(entry)
            for (const [stored, receipt] of [...rows ?? []]) if (receipt.id === notice.id) rows!.delete(stored)
            logger(sessionID).info("ICM stale status withdrawn", detail)
        } else if (outcome === "delivered" || outcome === "absent") logger(sessionID).debug("ICM stale status not withdrawn", detail)
        else logger(sessionID).warn("ICM stale status not withdrawn", detail)
        return true
    }
    const store = async (id: Session.ID, entry: IcmV2OwnerSession, notice?: PreparedIcmNotice) => {
        const policy = entry.policy!
        if (!current(id, entry, policy)) return
        policy.requestContext.store = async (input) => {
            if (!current(id, entry, policy)) throw new Error("ICM notice delivery lost its entry authority")
            // CP-ctx-094 C-2: a bare status whose figure was read before its row's own execute-management began applying a
            // queue predates that application (a draft a carrier change stores late, say). Never admit it: Core admits a
            // withdrawn key anew (CP-ocp-124 P-9), and the next row composes the current figure. A figure read once that
            // application had begun may already describe it, as a capture deferred behind ICM's own application and taken
            // later does (DeepSeek F3, review r14 B1): it is stored as usual, as is one with no read recorded.
            const row = preparationNoticeRow(input.key)
            const applied = row === undefined ? undefined : appliedRow.get(entry)
            const read = notice === undefined ? undefined : readAt.get(notice)
            // Only a mark made under this same policy governs this store (review r15 should-fix).
            if (applied !== undefined && applied.row === row && applied.policy === policy && isBareContextStatus(input.text) &&
                predates(read, applied))
                return "withheld"
            const receipt = await options.synthetic({
                sessionID: id,
                text: input.text,
                metadata: {
                    stored_notice: { producer: input.producer, key: input.key, kind: input.kind },
                },
            })
            if (!current(id, entry, policy)) throw new Error("ICM notice receipt lost its entry authority")
            if (typeof receipt?.id !== "string" || !receipt.id) return "refused"
            const rows = noticeRows.get(entry) ?? new Map<string, NoticeReceipt>()
            const existing = rows.has(input.key)
            rows.set(input.key, { id: receipt.id, kind: receipt.kind ?? "unknown" })
            noticeRows.set(entry, rows)
            // C-2: taken here, before `retainNoticeReceiptRows` trims the receipt map below (CP-ocp-124 consumer note 1).
            if (row !== undefined) {
                let held = rowNotices.get(entry)
                if (held?.row !== row) rowNotices.set(entry, held = { row, notices: new Map() })
                // Two writes of one key share Core's one copy (its dedupe returns the copy admitted first), so the copy is
                // dated by the later of their reads, and by none if either was not recorded: a copy any of them read after
                // the application began is kept (review r16 B1).
                const prior = held.notices.get(input.key)
                const dated = prior?.id !== receipt.id ? read
                    : prior.read === undefined || read === undefined ? undefined : Math.max(prior.read, read)
                held.notices.set(input.key, { id: receipt.id,
                    text: typeof receipt.payload?.text === "string" ? receipt.payload.text : undefined, read: dated })
            }
            return existing ? "existing" : "stored"
        }
        // C-2 (review r15 blocking): the receipt this store records is not the execute pass's to decide until the draft's
        // shown callbacks have run; until then a lifetime they bind to its key is not yet visible.
        const key = notice?.key
        if (key) storingCount(entry, key, 1)
        try {
            await storePreparedNotice(policy, notice, logger(id))
        } finally {
            if (key) storingCount(entry, key, -1)
        }
        if (!current(id, entry, policy)) return
        // C-2 (review r14 S1, r15 blocking): decide this store's receipt now, with no await since its shown callbacks ran,
        // so a lifetime they bound is seen: when the execute's pass ran while this store was running, or before Core
        // acknowledged the write, the pass left it here. Before this store returns, so before Core's next step boundary.
        const applied = appliedRow.get(entry)
        if (key && applied) await decideStale(id, entry, applied, key)
        // At most five cadence dependencies, including the two open lifetimes.
        // Lifecycle's targeted deletion/re-arm wiring remains an assembly gate.
        const rows = noticeRows.get(entry)
        if (rows) retainNoticeReceiptRows(rows, policy.noticeDelivery, storing.get(entry))
    }
    const capture = async (
        event: IcmV2ContextEvent,
        facts: PreRenderFacts,
        entry: IcmV2OwnerSession,
        afterFloor = false,
        retained?: RowDraft["terminal"],
        carried?: RowDraft["terminal"],
        terminalAt?: IcmV2TerminalAt,
    ) => {
        const state = entry.policy!
        const rendered = await (afterFloor ? options.reconcileAfterFloor!(event, facts, entry) : options.reconcile(event, facts, entry, terminalAt))
        // F1-R1: a receipt decision begun across that await re-arms notices before injection reads them.
        const settling = settleIcmReceiptDecision(entry)
        if (settling) await settling
        if (!current(event.sessionID, entry, state))
            throw new Error("ICM row capture was superseded")
        // C-2 (review r14 B1): taken after the capture's last await, in the same synchronous step that reads the figure
        // from live state and formats it (insertManagementContext below), so an application begun before the read counts.
        const read = icmApplicationsBegun(entry)
        const messages = [...rendered.messages]
        const length = messages.length
        const snapshot = shouldSaveContextSnapshot(options.config.snapshots, state)
        const phase = samplePhaseFor(state)
        const resetCount = state.resetCount
        const nativeTail: string[] = []
        const key = `prep:${event.assistantMessageID}${afterFloor ? ":floor" : ""}`
        let notice: PreparedIcmNotice | undefined
        let terminal: RowDraft["terminal"]
        const currentScope = retained && terminalScope(state)
        const resume = retained && state.contextAwareness.managementPhaseActive && !state.cooldownPending &&
            state.lastExitTier === null && retained.scope.every((value, index) => value === currentScope![index])
            ? { voluntary: retained.value.voluntary, tier: retained.value.tier,
                // Successful application resolved old retry evidence. Withholding did not.
                retry: retained.value.retry && retained.application === state.queueApplicationGeneration }
            : undefined
        // N-2: the previous row's exit, unwound for a floor that accepted no prepare batch and not
        // settled by PATH A at that row's prepared, resolves in this row's ordinary decision: a
        // one-request delay like P-18 (2458), never a loss. Its own floor has passed, so it does not
        // wait for this row's. A newer exit, management activity or phase/reset change supersedes it.
        // Outside that scope: the new row's presentation generation and the response to the old row,
        // which this row necessarily observes; a new admitted exit arrives as cooldownPending instead.
        const carriedScope = terminalScope(state).slice(2)
        const carriedValue = !afterFloor && carried && state.contextAwareness.managementPhaseActive && !state.cooldownPending &&
            state.lastExitTier === null && carried.scope.slice(2).every((value, index) => value === carriedScope[index])
            ? { voluntary: carried.value.voluntary, tier: carried.value.tier,
                retry: carried.value.retry && carried.application === state.queueApplicationGeneration,
                pathAFailed: carried.pathAFailed === true }
            : undefined
        // Only the key changes. The actual response identity stays the row for both the
        // deferred shown closures and v1's later-row/first-sight clocks.
        state.requestContext.noticeKey = afterFloor ? key : undefined
        try {
            notice = insertManagementContext(
                state,
                options.config,
                logger(event.sessionID),
                messages,
                rendered.regions,
                rendered.regionEvidenceReadFailed,
                rendered.active,
                rendered.topology,
                (texts) => nativeTail.push(...texts),
                afterFloor ? { resume } : { beforeOverflow: rendered.overflowPending, carried: carriedValue, onUnwind: (value) => {
                    terminal = { value, scope: terminalScope(state), application: state.queueApplicationGeneration,
                        deferred: !!rendered.overflowPending }
                } },
            )
        } finally { state.requestContext.noticeKey = undefined }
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
                      key,
                      shown: [],
                  }
                : undefined)
        if (captured) readAt.set(captured, read)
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
            phase,
            storedAttempted: false,
            persistAttempted: false,
            terminal,
        }
    }
    const consumeFloor = (entry: IcmV2OwnerSession, receipts: readonly FloorReceipt[]) => {
        if (!receipts.length) return
        const state = entry.policy!
        const revision = Math.max(...receipts.map((receipt) => receipt.revision))
        consumedFloor.set(entry, revision)
        state.overflowEventThisStep = true
        const queues = receipts.flatMap((receipt) => receipt.queueApplied ? [receipt.queueApplied] : [])
        state.overflowQueueAppliedThisStep = queues.length ? {
            opCount: queues.reduce((n, queue) => n + queue.opCount, 0),
            // CP-ctx-094 C-4: a sum with an unknown term is unknown, never the known terms' total.
            totalDelta: queues.some((queue) => queue.totalDelta === null) ? null
                : queues.reduce((n, queue) => n + (queue.totalDelta ?? 0), 0),
            completedReset: queues.some((queue) => queue.completedReset),
            guardedRemoval: queues.some((queue) => queue.guardedRemoval),
        } : undefined
        // This is the complete v1 event composition, not a directive-only addendum. Make its
        // phase/footer part of this carrier even when the overflow nested in an existing phase;
        // status and topology already use the ordinary applied-transformation predicate.
        state.noticeDelivery.phaseLine = null
        state.noticeDelivery.footer = undefined
        return revision
    }
    const captureFailed = (event: IcmV2ContextEvent, entry: IcmV2OwnerSession, policy: SessionState, afterFloor = false) => (error: unknown): RowDraft => {
        const live = current(event.sessionID, entry, policy)
        if (live) logger(event.sessionID).error("ICM row capture failed; row consumed", {
            error: String(error), afterFloor,
        })
        return { id: event.assistantMessageID!, tail: [],
            snapshot: live && shouldSaveContextSnapshot(options.config.snapshots, policy),
            phase: live ? samplePhaseFor(policy) : undefined,
            storedAttempted: true, persistAttempted: true }
    }
    const deferredDraft = (event: IcmV2ContextEvent, policy: SessionState): RowDraft => ({ id: event.assistantMessageID!, tail: [],
        snapshot: shouldSaveContextSnapshot(options.config.snapshots, policy), phase: samplePhaseFor(policy),
        storedAttempted: true, persistAttempted: true })
    /** A capture declined behind ICM's own application before it spent any of the row's policy is deferred
     * like one past its wait bound (F4): a management tool or the next row runs it. Any other failure
     * consumes the row. */
    const deferOrFail = (event: IcmV2ContextEvent, entry: IcmV2OwnerSession, policy: SessionState, frame: { deferred: Deferred[] },
        retry: Deferred, afterFloor = false) => (error: unknown): RowDraft => {
        if (!(error instanceof IcmV2CaptureDeferred) || !current(event.sessionID, entry, policy)) return captureFailed(event, entry, policy, afterFloor)(error)
        frame.deferred.push(retry)
        logger(event.sessionID).info("ICM row capture deferred behind its own application", { assistantMessageID: event.assistantMessageID, afterFloor })
        return deferredDraft(event, policy)
    }
    const captureWait = async (sessionID: Session.ID, entry: IcmV2OwnerSession) => !icmApplicationRunning(undefined, sessionID, entry) ||
        awaitIcmApplication(undefined, sessionID, entry, options.captureWaitMs ?? ICM_CAPTURE_WAIT_MS)
    const persistParts = async (sessionID: Session.ID, entry: IcmV2OwnerSession, state: SessionState, parts: readonly RowDraft[]) => {
        for (const part of parts) if (!part.persistAttempted) {
            if (!current(sessionID, entry, state)) return false
            part.persistAttempted = true
            const pending = pendingAnchor.get(entry)
            if (
                pending &&
                (pending.previous !== entry.ownerState.accumulationAnchor ||
                    pending.marker !== entry.ownerState.compactionProcessedSeq)
            )
                pendingAnchor.delete(entry)
            try {
                const saved = await options.persist(sessionID, entry, pendingAnchor.get(entry)?.anchor)
                if (!current(sessionID, entry, state)) return false
                if (saved)
                    pendingAnchor.delete(entry)
            } catch (error) {
                if (!current(sessionID, entry, state)) return false
                logger(sessionID).error("ICM policy event deferred", { error: String(error) })
            }
        }
        return true
    }
    /** `prepared` is false for a context event without a preparation of its own (Core skipped the owner's
     *  preRender for it): the session's latest facts then belong to an earlier request. */
    const context = async (event: IcmV2ContextEvent, prepared = true) => {
        options.beginContext?.(event)
        const entry = entryFor(event.sessionID)
        if (!entry) return
        const id = event.assistantMessageID
        const state = entry.policy!
        if (!state.protectionConfigLogged) {
            const protection = deriveEffectiveProtection(options.config)
            logger(event.sessionID).debug("Protection (effective)", {
                settingsProtectedTools: protection.settingsProtectedTools.join(", "),
                compressProtectedTools: protection.compressProtectedTools.join(", "),
                commandsProtectedTools: protection.commandsProtectedTools.join(", "),
                protectedUserMessages: protection.protectedUserMessages,
                protectedCompressedBlocks: protection.protectedCompressedBlocks,
                protectedDistilledOutputs: protection.protectedDistilledOutputs,
                filePatterns: protection.protectedFilePatterns.length,
                stepHold: protection.stepHoldLog,
                promotionEnabled: protection.promotionEnabled,
            })
            state.protectionConfigLogged = true
        }
        const facts = factsBySession.get(event.sessionID)
        Object.assign(state.requestContext, {
            sessionID: event.sessionID,
            responseID: id,
            noticeKey: undefined,
            purpose: "prompt",
            servingModel: { providerID: event.model.providerID, modelID: event.model.id },
            requestOnly: event.notices?.requestOnly,
            store: undefined,
            declare: undefined,
        })
        observeManagementTools(event, state, options.config)
        // Every attempt chooses its own mode (CP-ctx-089 D7): Core can retry under the same row on another
        // serving route or delivery policy. Only the mode and its source change; the row's capture, stored
        // write and clocks below still run once per row, and the prompt and tools follow this attempt's mode.
        resolveRequestMode(
            state,
            options.config,
            undefined,
            (message, detail) => logger(event.sessionID).warn(message, detail),
            {
                apiModelId: event.apiModelID,
                agentName: event.agent,
                // `auto` chooses by this request's own window (its preRender capacity): a preparation skipped
                // behind ICM's own application has not yet bound it, and the cached one is the previous request's.
                // An unknown window, no preRender facts, or facts from an earlier request (no preparation of
                // this one's own) is 0 (unknown), never the cached or an earlier window.
                contextLimit: prepared && facts && knownWindow(facts.capacity.context) ? facts.capacity.context : 0,
                debug: (message, detail) => logger(event.sessionID).debug(message, detail),
            },
        )
        const appendSystem = () => {
            if (!current(event.sessionID, entry, state)) return
            const system = renderIcmSystemPrompt(state, options.config, { instructionRefresh: options.instructionRefresh })
            if (system !== undefined) event.system.push({ type: "text", text: system })
        }
        if (!id || !facts) {
            logger(event.sessionID).error("ICM context capture skipped", {
                missing: !id ? "assistantMessageID" : "preRender facts",
            })
            appendSystem()
            return
        }
        const stored = event.notices?.requestOnly !== "allow" || !Array.isArray(event.tail)
        if (!event.notices) await absent(event.sessionID, "notices")
        else if (event.notices.requestOnly === "allow" && !Array.isArray(event.tail))
            await absent(event.sessionID, "tail")
        if (!current(event.sessionID, entry, state)) return
        // Mode has already read the actual policy. Producer clocks read the
        // actual carrier (stored on either absence path), never assume compact.
        state.requestContext.requestOnly = stored ? "refuse" : "allow"
        const freshFloor = () => options.floorFacts?.(event.sessionID)?.acceptedReceipts.filter((receipt) =>
            receipt.revision <= facts.revision && receipt.revision > (consumedFloor.get(entry) ?? -1)) ?? []
        let row = drafts.get(entry)
        if (row?.id !== id) {
            // Presentation freshness, not a policy step. Invalidate before any capture
            // await can fail; retries and accepted-floor suffixes keep this generation.
            state.transformGeneration++
            state.observationSpine = null
            state.overflowEventThisStep = false
            state.overflowQueueAppliedThisStep = undefined
            // A late accept causes a NEW row. Its complete event belongs in the ordinary
            // prep:<newRow> draft, not a suffix or a made-up response identity.
            const ownFloorRevision = consumeFloor(entry, freshFloor())
            // N-2: the previous row's exit still awaited its floor, no accepted prepare receipt resumed
            // it there (a suffix), and PATH A did not settle it at prepared, so this row decides it.
            const previous = row?.captured?.terminal
            const carried = previous?.deferred && !row!.suffix && options.floorFailedRow?.(event.sessionID) !== row!.id
                ? previous : undefined
            // Behind ICM's own application a late hook left running, wait as v1's transform followed the
            // lane, but bounded: Core sets this hook no budget. Past the bound the request goes without the
            // row's capture; a management tool runs it first (beforeTool), or the next row decides policy.
            const settled = !icmApplicationRunning(undefined, event.sessionID, entry) || await captureWait(event.sessionID, entry)
            if (!current(event.sessionID, entry, state)) return
            // A preparation this request skipped behind the application runs first: the capture decides
            // on this request's own capacity and usage facts, never the previous request's.
            const skipped = settled ? options.prepareSkipped?.(event.sessionID) : undefined
            if (skipped) { await skipped; if (!current(event.sessionID, entry, state)) return }
            // F5: a capture run later still observes the terminal response this row's context hook saw, not
            // this request's own row, which its prepared hook makes the latest prepared population.
            const terminalAt: IcmV2TerminalAt = { prepared: entry.preparedPopulation?.assistantMessageID }
            // Reconcile may have spent a clock before failing. Without proof of the contrary, consume this
            // row rather than double-spend on retry; a decline before it spent any (F4) is deferred instead.
            const frame: NonNullable<typeof row> = { id, ownFloorRevision, value: Promise.resolve(deferredDraft(event, state)), deferred: [] }
            const take = (): Promise<RowDraft> => capture(event, facts, entry, false, undefined, carried, terminalAt)
                .catch(deferOrFail(event, entry, state, frame, { suffix: false, take }))
            if (settled) frame.value = take()
            else {
                frame.deferred.push({ suffix: false, take })
                logger(event.sessionID).info("ICM row capture deferred behind its own running application", { assistantMessageID: id })
            }
            row = frame
            drafts.set(entry, row)
        }
        const draft = await row.value
        if (!current(event.sessionID, entry, state)) return
        row.captured = draft
        const prepareReceipts = freshFloor().filter((receipt) => receipt.mode === "prepare" && receipt.assistantMessageID === id)
        if (!row.suffix && prepareReceipts.length && options.reconcileAfterFloor) {
            row.ownFloorRevision = consumeFloor(entry, prepareReceipts)
            // Accepted records changed the presentation. A failed suffix must not
            // leave its prior observation usable; this is still the SAME row/clock.
            state.presentationCoordinate = null
            state.observationSpine = null
            // A second context after acceptance reuses ordinary policy/text, adding just this
            // once-captured event. A retry after P10 failure consumes the same suffix too.
            const failedAttempt = state.turnHasUnresolvedManagementRetry && prepareReceipts.some((receipt) => receipt.tier0Failed)
            const frame = row
            const take = (): Promise<RowDraft> => capture(event, facts, entry, true, failedAttempt ? undefined : frame.captured?.terminal)
                .catch(deferOrFail(event, entry, state, frame, { suffix: true, take }, true))
            frame.suffix = Promise.resolve(deferredDraft(event, state))
            if (icmApplicationRunning(undefined, event.sessionID, entry) && !await captureWait(event.sessionID, entry)) frame.deferred.push({ suffix: true, take })
            else if (current(event.sessionID, entry, state)) frame.suffix = take()
        }
        const parts = [draft, ...(row.suffix ? [await row.suffix] : [])]
        for (const part of parts) {
            if (!current(event.sessionID, entry, state)) return
            if (stored) {
                // P10 consumes even a refused/failed write. A retry never resends it.
                if (!part.storedAttempted) {
                    part.storedAttempted = true
                    await store(event.sessionID, entry, part.notice)
                }
            } else event.tail!.push(...part.tail)
        }
        if (!await persistParts(event.sessionID, entry, state, parts)) return
        appendSystem()
    }
    /** v1's tools ran after the lane's application and after their row's transform. Before a management
     * tool, wait, unbounded, for this session's running ICM application; then run the capture this row
     * deferred past its bound, so the tool meets the policy v1's transform would have given it. Its
     * notice takes the stored carrier (next call), as when a host offers no tail: its request has gone. */
    const beforeTool = async (sessionID: Session.ID) => {
        const entry = entryFor(sessionID)
        if (!entry) return
        // F9: a take that defers again behind a later application is completed for this same tool call. F11: a
        // capture defers only behind a running application of ICM's own, which may begin and stop within the pass;
        // a pass that defers again with none begun or resumed while it ran made no progress, and the tool proceeds.
        for (;;) {
            if (icmApplicationRunning(undefined, sessionID, entry)) await awaitIcmApplication(undefined, sessionID, entry)
            const row = drafts.get(entry), state = entry.policy
            if (!row || !state || !current(sessionID, entry, state)) return
            if (row.recompute) { await row.recompute; continue }
            if (!row.deferred.length) return
            const begun = icmApplicationsBegun(entry)
            row.recompute = (async () => {
                const skipped = options.prepareSkipped?.(sessionID)
                if (skipped) { await skipped; if (!current(sessionID, entry, state)) return }
                state.requestContext.requestOnly = "refuse"
                const drafted: RowDraft[] = []
                const queued = row.deferred
                row.deferred = []
                for (const { suffix, take } of queued) {
                    if (!current(sessionID, entry, state)) return
                    const part = await take()
                    // Deferred again: its placeholder is not the row's capture; the next pass runs it (F9).
                    if (row.deferred.some((item) => item.take === take)) continue
                    if (suffix) row.suffix = Promise.resolve(part)
                    else { row.value = Promise.resolve(part); row.captured = part }
                    if (!current(sessionID, entry, state)) return
                    part.storedAttempted = true
                    await store(sessionID, entry, part.notice)
                    drafted.push(part)
                }
                await persistParts(sessionID, entry, state, drafted)
            })().finally(() => { row.recompute = undefined })
            await row.recompute
            if (row.deferred.length && icmApplicationsBegun(entry) === begun) {
                logger(sessionID).warn("ICM row capture deferred again with no own application begun; the tool proceeds", { assistantMessageID: row.id })
                return
            }
        }
    }
    const preparedSnapshots = new WeakMap<Parameters<OwnerHooks["prepared"]>[0], SnapshotCapture>()
    const work: Omit<OwnerHooks, "lifecycle"> = {
        async preRender(facts) {
            const entry = entryFor(facts.sessionID)
            if (!entry || factsBySession.get(facts.sessionID) !== facts) return
            const policy = entry.policy!
            entry.boundary = facts.model
            await options.accounting.preRender?.(facts)
            if (!current(facts.sessionID, entry, policy)) return
            // A preparation Core stopped waiting for, already overtaken by the next one: the newer preparation owns the
            // restore selection and runs its own applied-call pass. Running this one would only refuse on stale facts.
            if (factsBySession.get(facts.sessionID) !== facts) return
            try {
                await options.appliedCalls.preRender(facts, entry)
            } catch (error) {
                if (!current(facts.sessionID, entry, policy)) return
                // The reconciler contains its known restoration-defect path.
                // An unexpected failure must not veto peer accounting/floor work.
                logger(facts.sessionID).error(
                    "ICM applied-call preparation failed; peer work continues",
                    {
                        error: String(error),
                        ...(error instanceof CorePreInstallRefusal ? { detail: error.detail } : {}),
                    },
                )
                void options.warn(
                    "ICM applied-call preparation failed; existing input may remain. See the session log.",
                )
            }
        },
        async project(input) {
            const entry = entryFor(input.sessionID)
            const policy = entry?.policy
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
                    probes.set(input.request.messages, {
                        row: input.assistantMessageID,
                        attempt: input.attempt,
                        revision: input.revision,
                        keys,
                    })
                }
            }
            // CP-ctx-081 C-2: recorded before the first await, so its facts reach the snapshot even when the count
            // finishes after `prepared` froze the header; only `figure` changes later, on this same record.
            const record: SnapshotCaptureRecord | undefined = options.config.snapshots === "off" ? undefined
                : { sources: input.sources, facts: snapshotFacts(input), figure: { state: "pending" } }
            if (record) captures.set(input.request.messages, { row: input.assistantMessageID, attempt: input.attempt,
                revision: input.revision, record })
            // First-sight evidence survives a counting failure/timeout. That
            // failure must not turn a genuinely shown opener into an unseen one.
            let projected: Awaited<ReturnType<typeof options.accounting.project>>
            try {
                projected = await options.accounting.project(input)
            } catch (error) {
                if (record) record.figure = { state: "failed" }
                throw error
            }
            if (record) record.figure = {
                state: "done",
                projected: typeof projected?.figure === "number" ? projected.figure : null,
                overTrigger: typeof projected?.overTrigger === "boolean" ? projected.overTrigger : null,
            }
            if (entry && policy && current(input.sessionID, entry, policy) &&
                policy.lastOverflowProjection?.projectedTokens === projected.figure) {
                const row = drafts.get(entry), revision = row?.ownFloorRevision
                // Only an own event already consumed into THIS row can warn here. Its final
                // request includes the tail/suffix and peer edits; M4's governing severity stays put.
                // Phase exit may clear its legacy flags, not this row's accepted receipt provenance.
                if (row?.id === input.assistantMessageID && revision !== undefined &&
                    revision <= input.revision && row.warnedFloor !== revision && warnOverflow(policy))
                    row.warnedFloor = revision
            }
            return projected
        },
        async floor(input) {
            const entry = entryFor(input.sessionID), policy = entry?.policy
            const queued = policy?.stagedOps.length ?? 0
            const result = await options.accounting.floor(input)
            const returned = { mode: input.mode, proposed: !!(result.commit || result.fallback) }
            floorReturns.set(input.sessionID, [...(floorReturns.get(input.sessionID) ?? []), returned].slice(-2))
            // The one debug line at the floor's return; the floor runs only above its trigger.
            logger(input.sessionID).debug("ICM floor returned", { floorReturn: JSON.stringify({ mode: input.mode,
                revision: input.revision, commit: floorProposal(result.commit), fallback: floorProposal(result.fallback) }) })
            if (!result.commit && !result.fallback && entry && policy && current(input.sessionID, entry, policy) &&
                policy.lastOverflowProjection?.projectedTokens === input.projected) {
                // N-4, v1's image rule (V `lib/messages/overflow-protection.ts:1234-1262`): with nothing
                // selected and no queue applied, a projection that crosses the trigger only by the image
                // heuristic is not an overflow, so it warns no one. A late round follows an actual
                // provider rejection, so the heuristic cannot excuse it.
                const images = policy.nextRequestEstimate?.count === input.projected ? policy.nextRequestEstimate.imageMediaTokens : 0
                const trigger = policy.lastOverflowProjection.triggerThreshold
                if (input.mode === "prepare" && policy.stagedOps.length === queued && images > 0 && trigger !== undefined && input.projected - images <= trigger)
                    logger(input.sessionID).debug("Overflow trigger suppressed — image heuristic was the sole threshold-crossing component", {
                        projected: input.projected, projectedWithoutImageMedia: input.projected - images,
                        imageMediaTokens: images, triggerThreshold: trigger,
                        effectiveBoundary: policy.lastOverflowProjection.effectiveBoundary })
                else warnOverflow(policy)
            }
            return result
        },
        async prepared(input) {
            // R-77 also observes a timed-out cold restoration before any policy
            // entry exists. Accepted writes are not evidence about this load.
            options.appliedCalls.observePrepared?.(input)
            const ownFloorReturns = floorReturns.get(input.sessionID) ?? []
            floorReturns.delete(input.sessionID)
            const entry = entryFor(input.sessionID)
            const frame = entry && drafts.get(entry)
            const draft = frame?.id === input.assistantMessageID ? frame.captured : undefined
            const snapshots = options.config.snapshots
            const phaseHeld = !!draft?.snapshot ||
                (snapshots === "management" && !!entry && shouldSaveContextSnapshot("management", entry.policy!))
            const floorAccepted = !!input.floor && input.floor.accepted !== "none"
            const save = snapshots !== "off" &&
                (phaseHeld || snapshots === "all" || (snapshots === "management" && floorAccepted))
            // CP-ctx-081 C-4: the header is frozen here, synchronously and before this hook's first await, as a
            // copy: a count that finishes later, or policy state that changes later, does not alter it. The
            // deferred writer reads only this capture and Core's immutable request and source map.
            // Taken only by its own preparation: another preparation's `prepared` leaves it for that one.
            const captured = captures.get(input.request.messages)
            const record = samePreparation(captured, input) ? captured!.record : undefined
            if (record) captures.delete(input.request.messages)
            let snapshot: SnapshotCapture | undefined
            if (save) {
                const reasons: ("phase" | "floor")[] = []
                if (snapshots === "management") {
                    if (phaseHeld) reasons.push("phase")
                    if (floorAccepted) reasons.push("floor")
                }
                snapshot = {
                    names: createSnapshotPublicationNames(),
                    header: {
                        sessionID: input.sessionID,
                        assistantMessageID: input.assistantMessageID,
                        attempt: input.attempt,
                        revision: input.revision,
                        capture: { mode: snapshots === "management" ? "management" : "all", reasons },
                        // No policy entry: phase state is unavailable, never work-phase defaults (§4.2).
                        phase: draft?.phase ?? (entry ? samplePhase(entry.policy!, "prepared") : null),
                        figure: record ? { ...record.figure } : { state: "none" },
                        floor: input.floor ?? null,
                        messages: Array.isArray(input.request.messages) ? input.request.messages.length : 0,
                    },
                    facts: record?.facts ?? null,
                    sources: record?.sources,
                }
                // Cost fix D3: handed to the logger by the wrapper below once this hook's own work has
                // settled; the hook never waits for it (Core runs prepared inside its bounded wait).
                preparedSnapshots.set(input, snapshot)
            }
            logger(input.sessionID).debug("Prepared observed", {
                assistantMessageID: input.assistantMessageID, attempt: input.attempt,
                revision: input.revision, floor: input.floor && JSON.stringify(input.floor),
                snapshot: snapshot ? snapshot.names.finalName : "none",
            })
            if (!entry) return
            const state = entry.policy!
            if (input.floor?.accepted === "none" && ownFloorReturns.some((returned) => returned.mode === input.floor!.mode &&
                returned.proposed)) warnOverflow(state)
            // One validated probe serves both notice writes below, and only its own preparation consumes it.
            const kept = probes.get(input.request.messages)
            const probe = samePreparation(kept, input) ? kept! : undefined
            if (probe) probes.delete(input.request.messages)
            if (probe)
                for (const key of probe.keys) {
                    const receipt = noticeRows.get(entry)?.get(key)
                    if (receipt) receipt.kind = "stored" // presentation proves a stored row; an ack does not
                }
            for (const lifetime of [
                state.noticeDelivery.checkpoint,
                state.noticeDelivery.management,
            ]) {
                const sourced = !!probe && !!lifetime?.key && probe.keys.has(lifetime.key)
                if (lifetime && !lifetime.requestOnly && !lifetime.firstResponseID && sourced)
                    lifetime.firstResponseID = input.assistantMessageID
            }
            observePreparedPopulation(entry, input)
            // ICM's own unsettled application defers only the readiness-bound work: floor observation
            // (the next preparation's) and PATH A below, whose exit then carries to the next row. The
            // drains are still owed now (D1).
            let settledAccounting = true
            try { await options.accounting.prepared(input) }
            catch (error) {
                if (!(error instanceof IcmV2ReadinessDeclined)) throw error
                settledAccounting = false
                logger(input.sessionID).debug("ICM prepared deferred behind its own application", { assistantMessageID: input.assistantMessageID })
            }
            // N-2: this row's exit waited for its floor and no accepted prepare batch resumed it. v1
            // resolves it after the overflow round (V `lib/messages/inject.ts` resolvePostOverflowDisposition),
            // and with nothing accepted the post-round figure is this final projection. PATH A holding
            // here is v1's answer on this request; otherwise the next row resolves the exit.
            // A settled tier-zero failure for this row already consumed the exit, as v1's settlement
            // does (G-1); the accepted-suffix path has the same precedence (failedAttempt).
            const unwound = draft?.terminal
            if (settledAccounting && unwound?.deferred && !frame!.suffix && current(input.sessionID, entry, state)) {
                const scope = terminalScope(state)
                if (options.floorFailedRow?.(input.sessionID) === input.assistantMessageID) unwound.deferred = false
                else if (state.contextAwareness.managementPhaseActive && !state.cooldownPending && state.lastExitTier === null &&
                    unwound.scope.every((value, index) => value === scope[index])) {
                    if (settleUnwoundOnPathA(state, options.config, logger(input.sessionID), unwound.value)) unwound.deferred = false
                    else unwound.pathAFailed = true
                }
            }
            // F-6, v1's per-step drain (V `lib/hooks.ts:3068-3080`): degrades counted by explicit
            // execute or by an accepted floor batch become ONE operator warning, on the channel the
            // overflow warnings use, never in the model's context.
            if (current(input.sessionID, entry, state) && state.pendingDegradeWarnings > 0) {
                logger(input.sessionID).debug("Degraded commit reported to the operator", { events: state.pendingDegradeWarnings })
                state.pendingDegradeWarnings = 0
                void userWarning(input.sessionID, COMMIT_DEGRADED_USER_WARNING)
            }
            // F-17, v1's next drain (V `lib/hooks.ts:3087-3092`): blocks the policy read newly
            // suppressed (once per block per process, `noteUnrenderableBlocks`) become ONE operator
            // warning naming them all, on the same channel.
            if (current(input.sessionID, entry, state) && state.pendingUnrenderableBlockIds.length > 0) {
                const blockIds = [...state.pendingUnrenderableBlockIds]
                state.pendingUnrenderableBlockIds = []
                logger(input.sessionID).warn("Unrenderable compression blocks reported to the operator", { blockIds })
                void userWarning(input.sessionID, buildUnrenderableBlocksWarning(blockIds))
            }
        },
    }
    const hooks: Omit<OwnerHooks, "lifecycle"> = {
        ...work,
        /** Cost fix D3: the snapshot is handed over only after the hook's own awaited work, in
         * `finally`, and the logger serializes it a macrotask later (logger.ts). Core's bounded wait
         * ends when this promise settles, in a microtask, so serialization never runs inside it. */
        async prepared(input) {
            try {
                await work.prepared(input)
            } finally {
                const snapshot = preparedSnapshots.get(input)
                if (snapshot) {
                    preparedSnapshots.delete(input)
                    void logger(input.sessionID).savePreparedRequest(input.sessionID, input.request, snapshot)
                }
            }
        },
    }
    return {
        context, hooks, observeFacts, beforeTool,
        /** Stored seq >= Core's inclusive boundary proves deletion; unknown stored/ambiguous
         * receipts re-arm conservatively. Known waiting receipts use Q-AJ2, never a tail guess.
         * O1: a receipt whose row was seen without its seq is decided by one read of those rows,
         * now, after Core's deletion: absent is exactly `seq >= boundary` (NoticeReceipt.rowSeen).
         * A failed read re-arms them, as an unread seq always has; so does one still unread at `waitMs`,
         * the owner hook's remaining wait share. Synchronous when none is owed. Until it settles, the
         * entry holds a receipt decision every preparation hook and tool waits behind (review F1): no
         * new row spends the notice cadence the decision may re-arm. */
        revert(event: Extract<LifecycleEvent, { type: "revert" }>, waitMs = Infinity): void | Promise<void> {
            const dropped = Array.isArray(event.droppedSyntheticIDs) ? new Set<string>(event.droppedSyntheticIDs) : null
            if (dropped === null)
                logger(event.sessionID).warn("ICM revert lacks droppedSyntheticIDs; re-arming unobserved notice receipts", { boundary: event.boundary })
            const entry = entryFor(event.sessionID)
            const rows = entry && noticeRows.get(entry)
            if (!entry) return
            const policy = entry.policy!
            const removed: [string, NoticeReceipt][] = []
            const seen: [string, NoticeReceipt][] = []
            for (const [key, receipt] of rows ?? []) {
                if (receipt.kind !== "waiting" && receipt.seq === undefined && receipt.rowSeen) seen.push([key, receipt])
                else if (receipt.kind === "waiting"
                    ? dropped === null || dropped.has(receipt.id)
                    : receipt.seq === undefined || receipt.seq >= event.boundary) removed.push([key, receipt])
            }
            const settle = () => {
                const keys = new Set<string>()
                // A receipt this revert did not decide (stored meanwhile under the same key) stays.
                for (const [key, receipt] of removed) if (rows!.get(key) === receipt) {
                    keys.add(key)
                    rows!.delete(key)
                }
                const changed = rearmStoredNoticeKeys(policy, keys)
                if (rearmUnknownReset(entry, rows) || changed)
                    markPersistPending(policy, "removed-stored-reset-availability")
            }
            if (!seen.length || !options.storedRows) {
                removed.push(...seen)
                return settle()
            }
            const read = options.storedRows
            const release = holdIcmReceiptDecision(entry) // before the first await
            return (async () => {
                try {
                    let present: Set<string> | null
                    let timer: ReturnType<typeof setTimeout> | undefined
                    try {
                        const rows = Promise.resolve(read(event.sessionID, seen.map(([, receipt]) => receipt.id)))
                        rows.catch(() => {}) // a read still pending at the bound may fail later, unobserved
                        const expired = new Promise<never>((_, fail) => {
                            if (waitMs !== Infinity) timer = setTimeout(fail, Math.max(0, waitMs), new Error(`unread after ${Math.max(0, Math.round(waitMs))} ms`))
                        })
                        present = new Set((await Promise.race([rows, expired]))
                            .filter((row) => row.type === "synthetic").map((row) => row.id))
                    } catch (error) {
                        logger(event.sessionID).warn("ICM notice receipt rows unavailable at revert; re-arming them conservatively", { error: String(error) })
                        present = null
                    } finally {
                        if (timer !== undefined) clearTimeout(timer)
                    }
                    if (!current(event.sessionID, entry, policy)) return
                    for (const item of seen) if (present === null || !present.has(item[1].id)) removed.push(item)
                    settle()
                } finally { release() }
            })()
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
        /** O1: a stored synthetic row read by id (Core's `bodies` carry no seq). Durability evidence,
         * NOT first sight, as below; revert reads the row's presence again when it needs the answer. */
        observeReceiptPresence(id: Session.ID, stored: readonly { readonly id: string; readonly type: string }[]) {
            const entry = entryFor(id)
            const receipts = entry && noticeRows.get(entry)
            if (!receipts?.size) return
            const byID = new Map([...receipts.values()].map((receipt) => [receipt.id, receipt]))
            for (const row of stored) {
                const receipt = byID.get(row.id)
                if (receipt && row.type === "synthetic") {
                    receipt.kind = "stored"
                    if (receipt.seq === undefined) receipt.rowSeen = true
                }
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
        /**
         * CP-ctx-094 C-2 (Sean's DD-1). execute-management binds this synchronously BEFORE its application begins (review
         * r14 S2, B1): the session's entry, the policy it applies to, and how many ICM applications the entry had then begun.
         * Undefined, so nothing is withdrawn, when the session has no entry or its policy is not the one execute applies to.
         * The function returned is called after that execute's own accepted application of a non-empty queue, before the
         * tool returns, so before Core's next step boundary promotes what waits. It marks the row, so a later write of a
         * pre-application bare status is withheld (the store above) and a late acknowledgement is decided there; then it
         * decides each notice ICM stored while preparing `row` (`decideStale`): the bare figure read before the application
         * began is withdrawn by its exact receipt and key; a notice with anything else in it, one whose text Core did not
         * return, one whose figure may follow the application, and one a cadence slot or lifetime names stay as they were.
         * Each notice is decided once. Never throws, retries or touches the applied queue. The binding is rechecked before
         * each dispatch: a replaced entry or policy (a set-aside, re-enrollment or cold restore) stops it, and what remains
         * is left as it was. An in-place reset of the same policy does not: the notice is still ICM's own figure from before
         * the application.
         */
        bindStaleStatus(sessionID: Session.ID, policy: SessionState, withdraw: NoticeWithdraw): ((row: string) => Promise<void>) | undefined {
            const entry = entryFor(sessionID)
            if (!entry || entry.policy !== policy) return undefined
            const before = icmApplicationsBegun(entry)
            return async (row) => {
                // The mark is the binding's too: a replaced entry or policy marks nothing (review r15 should-fix).
                if (!current(sessionID, entry, policy)) {
                    logger(sessionID).debug("ICM stale status withdrawal stopped: the session's entry changed", { row })
                    return
                }
                const applied: AppliedRow = { row, policy, before, withdraw }
                appliedRow.set(entry, applied)
                for (const key of [...rowNotices.get(entry)?.notices.keys() ?? []])
                    if (!await decideStale(sessionID, entry, applied, key)) {
                        logger(sessionID).debug("ICM stale status withdrawal stopped: the session's entry changed", { key })
                        return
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
