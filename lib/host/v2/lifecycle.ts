import type { Session } from "@opencode/schema/session"
import { commitRefusalMessage, lifetimeEnded, tenureStartOf } from "./handover"
import { IcmV2Superseded } from "./superseded"
import { sessionLifetimes, type LifetimeToken } from "./lifetimes"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { SessionState, StagedOperation } from "../../state/types"
import { resolveEnrolledContextAwarenessPolicy, type ContextAwarenessConfig } from "../../config"
import { createSessionState } from "../../state/state"
import { restoreAcceptedReadingBinding } from "../../state/reading-provenance"
import { resetOnCompaction } from "../../state/utils"
import { exitManagementPhase } from "../../state/phase-lifecycle"
import { restComposedPlan, storeComposedPlan } from "../../state/composed-plan"
import { rebuildStagedPrimaryTargets } from "../../state/staged-queue"
import type { IcmV2SessionState, IcmV2QueueBasis, IcmV2ShellResultSpan } from "./session-state"
import { createIcmV2SessionState } from "./session-state"
import { encodeIcmV2State, type IcmV2State } from "./state"
import { loadIcmV2State } from "./loaded-state"
import { commitIcmV2StateRebased, assertIcmReady, releaseIcmApplication, IcmV2ReadinessDeclined, type IcmV2FreshState } from "./state-commit"
import { observeStateOnlyAccountingCommit } from "./accounting-facts"
import type { ContextDomain, LifecycleEvent, View } from "./owner-contract"
import type { CoreResult as CommitResult } from "./records/types"

/** M1b supplies these operations over its own reader. Lifecycle knows neither its
 * graph nor mapper internals. In M1c tests this is a stub, never a second reader. */
export interface IcmV2LifecycleReader<Entry> {
    restore(sessionID: Session.ID, entry: Entry, view: View): Promise<void>
    /** One invocation-local serving population; K-8/reset reads keep their neutral view. */
    queuePopulation?(sessionID: Session.ID, entry: Entry, view: View): Promise<NonNullable<View["population"]>>
    /** One survival verdict per staged operation, in order, from one read of the reaction's history. */
    operationsSurvive(sessionID: Session.ID, ops: readonly StagedOperation[], view: View, population?: View["population"]): Promise<boolean[]>
}
export interface LifecycleLog {
    (message: string, detail?: unknown): void
}

/** Irreducible history only. Never restores phases, queues, grants or population.
 * Accounting re-derivation and enrollment mode selection belong to M2. */
/** F-1: the enrolled context-awareness policy is process-derived and never saved (K-8 has none, as v1's sidecar had
 * none). The owner enrolls it at the session's first preRender (owner.ts, applyEnrollmentContextAwarenessPolicy with
 * the agent and serving model ID). A cold state built before that, or detached from the owner, resolves the same
 * policy here from the same identity: the lifecycle entry's restoration work, the applied-call restore read-model and
 * a cold withholding-recovery valuation. That is expected, not the missing-policy repair that
 * ensureEnrolledContextAwarenessPolicy warns about, which stays for a live state that has lost its policy. A state
 * that already has a policy keeps it. */
export function enrollColdPolicy(
    state: SessionState,
    contextAwareness: ContextAwarenessConfig,
    facts: {
        readonly agent: string
        readonly model: { readonly id: string; readonly providerID?: string }
        readonly apiModelID?: string
    },
) {
    // CP-ctx-089: the route reaches only the built-in choice; the enrollment order is unchanged.
    state.enrolledContextAwareness ??= resolveEnrolledContextAwarenessPolicy(contextAwareness, facts.agent, facts.model.id,
        undefined, { providerId: facts.model.providerID, apiModelId: facts.apiModelID })
    return state.enrolledContextAwareness
}

export function restorePolicyHistory(state: IcmV2State, sessionID: Session.ID): SessionState {
    const policy = createSessionState()
    policy.sessionId = sessionID
    applyPolicyHistory(policy, state)
    // R41: a stored token anchor is rebuilt against the first governing figure, v1's resume
    // rebuild (accounting.ts restoreWork); the counter itself is never restored. A null anchor is v1's
    // never-saved session: nothing to derive, the first clean figure seeds it.
    if (state.accumulationAnchor !== null) {
        policy.accumulationAnchor = state.accumulationAnchor
        policy.accumulationNeedsDerive = true
    }
    return policy
}

/** A7-02, v1 CP-ctx-068 R4 (V `lib/state/state.ts:820-851`): return the init opportunity a restart
 * cut short, not its phase. A fresh entry never restores a phase, so a current-epoch record whose
 * saved diagnostic says its phase was open beside a spent latch is the opportunity of a phase that
 * no longer exists: reinstate the record's pre-command latch. A normally closed record (no
 * diagnostic) stays spent; a stale-epoch record proves nothing. Phase, queue and grants never revive.
 * The K-8 record is left for revert repair (`repairInvoker`); the policy-event writer stores the
 * returned latch and clears the diagnostic at the next row, as v1's pending persist does.
 * Fresh entries only: valuation clones and warm reads keep the stored latch. */
export function returnInterruptedInitOpportunity(policy: SessionState, state: IcmV2State): boolean {
    const record = state.initControlRecord
    if (!record || record.phaseOpen !== true || record.epoch !== state.checkpointEpoch ||
        !state.initManagementUsedThisEpoch || policy.contextAwareness.managementPhaseActive ||
        policy.checkpointEpoch !== state.checkpointEpoch)
        return false
    policy.initManagementUsedThisEpoch = record.used
    return true
}

/** R-92: v1's restore ingress for the saved binding and its epoch (V lib/state/state.ts:548-581), then v1's
 * anchor gate (V :782-791). A saved anchor is derived from only when that binding, its epoch and this build's
 * counter agree. Otherwise v1 keeps no numeric continuity from it: no counted work, no anchor, and a re-anchor
 * owed at the first clean figure, so an invalid or foreign binding leaves no restorable anchor. `policy` is
 * `restorePolicyHistory(saved)`, which applied the anchor before the binding could be checked. */
export async function restoreSavedCurrency(policy: SessionState, saved: IcmV2State, sessionID: string): Promise<boolean> {
    const bound = await restoreAcceptedReadingBinding(policy, saved.readingBinding?.binding, saved.readingBinding?.epoch, sessionID)
    if (!bound && saved.accumulationAnchor !== null) {
        policy.accumulationCounter = 0
        policy.accumulationAnchor = undefined
        policy.accumulationNeedsDerive = false
        policy.accumulationAnchorNeedsReset = true
    }
    return bound
}

/** Value equality that ignores key order and undefined-valued keys. */
const canonical = (value: unknown) =>
    JSON.stringify(value, (_key, item) =>
        item && typeof item === "object" && !Array.isArray(item)
            ? Object.fromEntries(
                  Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
              )
            : item,
    )

/** Durable history into the kernel. `held` is what memory last held of K-8 (absent for a new
 * entry: everything applies). A kernel slot that differs from it was moved by a warm writer
 * that has not stored it yet: newer than this read, so it stays. Phases, grants and the queue
 * are never touched, and neither is the kernel's live accumulation anchor and counter: K-8's
 * `accumulationAnchor` only rebuilds them after a restart (`restorePolicyHistory`).
 * Without `held`, EVERY history slot is rewritten, `stats` included. */
export function applyPolicyHistory(
    policy: SessionState,
    state: IcmV2State,
    held?: IcmV2State,
): void {
    const follows = (kernel: unknown, was: unknown) =>
        held === undefined || canonical(kernel) === canonical(was)
    const aware = policy.contextAwareness
    if (follows(aware.activated, held?.activated)) aware.activated = state.activated
    if (follows(aware.managementCycleCount, held?.managementCycleCount))
        aware.managementCycleCount = state.managementCycleCount
    if (follows(policy.checkpointEpoch, held?.checkpointEpoch))
        policy.checkpointEpoch = state.checkpointEpoch
    if (follows(policy.capacityManagementOccurred, held?.capacityManagementOccurred))
        policy.capacityManagementOccurred = state.capacityManagementOccurred
    if (follows(policy.resetCount, held?.resetCount)) policy.resetCount = state.resetCount
    // The latch belongs to its checkpoint. A warm new epoch must not inherit an
    // older Core latch while the new checkpoint's C9 write is still pending.
    if (policy.checkpointEpoch === state.checkpointEpoch &&
        follows(policy.initManagementUsedThisEpoch, held?.initManagementUsedThisEpoch))
        policy.initManagementUsedThisEpoch = state.initManagementUsedThisEpoch
    if (follows(policy.resetNoticeShown, held?.resetNoticeShown))
        policy.resetNoticeShown = state.resetNoticeShown
    if (follows(policy.stats, held?.stats)) policy.stats = structuredClone(state.stats)
    // The block-label high-water only rises: a warm compile may have allocated past K-8.
    // Cost fix D4: a graph may be shared with a valuation clone, so raise it by replacement, never
    // in place, and only when it moves (an unchanged graph keeps its identity).
    const next = Math.max(policy.outputAuthority.nextCompressBlockId, state.blockLabelHighWater + 1)
    if (next !== policy.outputAuthority.nextCompressBlockId)
        policy.outputAuthority = { ...policy.outputAuthority, nextCompressBlockId: next }
}

/** v1's policy reset without retiring the record-derived graph. Legacy scratch
 * and ref maps are rebuilt by M1b, not preserved as an alternate ordinal authority. */
export function resetCompactedPolicy(policy: SessionState): void {
    const graph = policy.outputAuthority
    const regions = { ...policy.manage }
    resetOnCompaction(policy)
    policy.outputAuthority = graph
    policy.manage = regions
}

export class IcmV2CommitRejected extends Error {
    constructor(readonly result: Extract<CommitResult, { ok: false }>) {
        super(
            commitRefusalMessage(result),
        )
    }
}

type Invoker = "absent" | "retained" | "epoch-cleared" | "boundary-gone"
/** One derivation of this reaction's owned K-8 slots from one loaded read. */
interface Derived {
    readonly loaded: Pick<IcmV2FreshState, "state" | "resetOwed">
    readonly invoker: Invoker
    /** A reset, repair or remap owes a write; normalization alone does not. */
    readonly changed: boolean
}

export function createIcmV2Lifecycle<
    Basis extends IcmV2QueueBasis,
    Span extends IcmV2ShellResultSpan,
>(options: {
    context: ContextDomain
    sessions: Map<Session.ID, IcmV2SessionState<Basis, Span>>
    reader: IcmV2LifecycleReader<IcmV2SessionState<Basis, Span>>
    observe?: (sessionID: Session.ID, entry: IcmV2SessionState<Basis, Span>, view: View) => Promise<void | (() => void)>
    /** QF4's warm reset check precedes the init-control repair on the same raw read. */
    reconcileResetInvoker?: (event: LifecycleEvent, entry: IcmV2SessionState<Basis, Span>, view: View) => Promise<void>
    invalidatePlaceholders: (sessionID: Session.ID) => void
    queueDropped: (sessionID: Session.ID, count: number) => void
    log: LifecycleLog
    active?: () => boolean
}) {
    type Entry = IcmV2SessionState<Basis, Span>
    const { context, sessions, reader } = options
    const lifetimes = sessionLifetimes(context)
    // A successful CAS can consume the invoker before its reaction loses the final
    // publication race. A fresh read cannot reconstruct that owed close. Retain only
    // its existing phase scope and captured completion callbacks in THIS coordinator.
    type Checkpoint = { policy: SessionState; epoch: number }
    type Duty = { entry: Entry | undefined; enrolledSeq?: number; checkpoint?: Checkpoint; completions: Set<() => void> }
    // An unpublished cold target must not be this metadata's only reachable key.
    // No entry/body is retained for a cold duty; the first raw view binds its enrollment.
    const owed = new Map<Session.ID, Duty>()
    const duties = (sessionID: Session.ID, entry: Entry | undefined) => {
        let value = owed.get(sessionID)
        if (!value || value.entry !== entry) {
            value = { entry, enrolledSeq: entry?.accounting?.enrolledSeq, completions: new Set() }
            owed.set(sessionID, value)
        }
        return value
    }
    const checkpoint = (entry: Entry | undefined): Checkpoint | undefined => {
        const policy = entry?.policy
        return policy?.contextAwareness.managementPhaseActive && policy.phaseReason === "optimization-checkpoint"
            ? { policy, epoch: policy.checkpointEpoch } : undefined
    }
    const sameCheckpoint = (entry: Entry, scope: Checkpoint | undefined) => !!scope &&
        entry.policy === scope.policy && scope.policy.checkpointEpoch === scope.epoch &&
        scope.policy.contextAwareness.managementPhaseActive && scope.policy.phaseReason === "optimization-checkpoint"
    const dropPopulation = (entry: Entry) => {
        entry.preparedPopulation = null
        entry.population = null
        entry.queueBasis = null
        entry.shellResultSpans.clear()
    }
    const drop = (sessionID: Session.ID, reason?: string) => {
        const entry = sessions.get(sessionID)
        releaseIcmApplication(context, sessionID, entry, reason)
        owed.delete(sessionID)
        if (entry) entry.policy = null
        sessions.delete(sessionID)
        // CP-ctx-103 A2: a set-aside ends the session's lifetime: what its work writes later reaches no successor.
        lifetimes.end(sessionID)
    }
    /** CP-ctx-103 A2: an entry is published only in the lifetime whose view composed it. */
    const assertLifetime = (sessionID: Session.ID, token: LifetimeToken) => {
        if (!lifetimes.current(sessionID, token)) throw new IcmV2Superseded("ICM lifecycle publication belongs to an ended lifetime")
    }
    const assertOwned = (sessionID: Session.ID, previous: Entry | undefined) => {
        assertIcmReady(context, sessionID, previous)
        if (options.active?.() === false || sessions.get(sessionID) !== previous)
            throw new Error("ICM lifecycle observation lost authority before publication")
    }
    const assertPublication = (sessionID: Session.ID, previous: Entry | undefined, entry: Entry | undefined, revision: number, head: View) => {
        assertOwned(sessionID, previous)
        if (head.revision !== revision || (previous?.latestViewRevision ?? 0) > revision ||
            (entry?.latestViewRevision ?? 0) > revision)
            throw new Error("ICM lifecycle observation lost authority before publication")
    }
    const completeDuty = (sessionID: Session.ID, entry: Entry, head: View, duty: Duty | undefined) => {
        if (!duty || owed.get(sessionID) !== duty) return
        if (head.owner !== "icm" || duty.enrolledSeq === undefined || head.enrolledSeq !== duty.enrolledSeq) {
            owed.delete(sessionID)
            return
        }
        duty.entry = entry // publication is the first cold entry's lifetime, never a later replacement
        for (const done of duty.completions) {
            assertOwned(sessionID, entry)
            if (owed.get(sessionID) !== duty) return
            done()
            duty.completions.delete(done)
        }
        if (owed.get(sessionID) === duty) owed.delete(sessionID)
    }
    /** The only lifecycle write. One attempt from `view`; after a lost compare-and-set, ONE
     * rebase: a fresh read, re-deriving only the slots this reaction owns (never the first
     * attempt's blob), committed once. A second refusal throws with nothing installed; Core's
     * reconcile, or the next preRender, recomposes from a fresh read. No lock, no retry loop. */
    const writeOwned = async (
        sessionID: Session.ID,
        view: View,
        first: Derived,
        rederive: (fresh: IcmV2FreshState) => Promise<Derived>,
        previous: Entry | undefined,
    ) => {
        let derived = first
        let current = view
        let resetOwed = first.loaded.resetOwed
        let stateOnly: { base: number; revision: number } | undefined
        const policy = previous?.policy
        const outcome = await commitIcmV2StateRebased(context, sessionID, {
            base: view.revision,
            tenure: tenureStartOf(view),
            author: { kind: "preparation" },
            state: first.loaded.state,
            ownsReset: true,
            check: () => assertOwned(sessionID, previous),
            accepted: (receipt, _state, _delta, base) => {
                if (receipt.ok) stateOnly = { base, revision: receipt.revision }
                if (previous && options.active?.() !== false && sessions.get(sessionID) === previous &&
                    previous.policy === policy)
                    observeStateOnlyAccountingCommit(previous, base, receipt)
            },
            rebase: async (fresh) => {
                derived = await rederive(fresh)
                current = fresh.view
                resetOwed ||= fresh.resetOwed // the local reset is owed whoever advanced the marker
                return derived.changed ? fresh.state : null
            },
        })
        if (outcome.rebased)
            options.log("Lifecycle state write rebased", { sessionID, status: outcome.status })
        if (outcome.status === "rejected") throw new IcmV2CommitRejected(outcome.result)
        // CP-ctx-103 R5: another tenure began after `view` (another owner's takeover, or ICM's own retake elsewhere).
        // Nothing was written; the next preparation restores from Core, or the load refuses another owner's state.
        if (outcome.status === "superseded") throw new IcmV2Superseded("ICM lifecycle write was superseded: another tenure began")
        return {
            derived,
            view: current,
            resetOwed,
            revision: outcome.revision,
            wrote: outcome.status === "committed",
            rebased: outcome.rebased,
            stateOnly,
        }
    }
    const findDeadQueue = async (sessionID: Session.ID, entry: Entry, view: View) => {
        const policy = entry.policy
        if (!policy || !policy.stagedOps.length) return
        const operations = [...policy.stagedOps], boundary = canonical(entry.boundary)
        const population = reader.queuePopulation ? await reader.queuePopulation(sessionID, entry, view) : undefined
        const survives = await reader.operationsSurvive(sessionID, operations, view, population)
        const dead = new Set(operations.filter((_, index) => !survives[index]))
        return { operations: dead, current: () => entry.policy === policy && canonical(entry.boundary) === boundary }
    }
    const dropDeadQueue = (sessionID: Session.ID, entry: Entry, dead: Set<StagedOperation> | undefined) => {
        const policy = entry.policy
        if (!policy || !dead?.size) return
        assertIcmReady(context, sessionID, entry)
        // Staging/IPC may have changed the queue during the reader awaits. Only
        // remove the exact dead objects still present, never transplant an old list.
        const kept = policy.stagedOps.filter((op) => !dead.has(op))
        const dropped = policy.stagedOps.length - kept.length
        if (!dropped) return
        policy.stagedOps = kept
        // The cached valuation/target gates no longer describe this queue. Rebuild
        // at its next staging/execute boundary; no stale composed plan may apply.
        rebuildStagedPrimaryTargets(policy)
        if (kept.length === 0) restComposedPlan(policy)
        else
            storeComposedPlan(policy, {
                valid: false,
                displaySummaries: [],
                errors: [
                    {
                        code: "lifecycle-targets-changed",
                        message:
                            "Rebuild the staged plan against current history before applying it.",
                    },
                ],
            })
        entry.queueBasis = null
        options.queueDropped(sessionID, dropped)
    }
    const repairInvoker = async (
        sessionID: Session.ID,
        state: IcmV2State,
        view: View,
    ): Promise<Invoker> => {
        const record = state.initControlRecord
        if (!record) return "absent"
        if (record.epoch !== state.checkpointEpoch) {
            state.initControlRecord = null
            return "epoch-cleared"
        }
        // One resolver for fork, missed fork and revert-after-missed-fork. The
        // post-event raw view is the survival evidence; seqs survive fork gaps.
        let row = view.rows.find((row) => row.id === record.messageID)
        if (!row) row = view.rows.find((row) => row.seq === record.seq)
        let survives = row !== undefined && row.seq === record.seq
        if (survives && record.source === "tool") {
            const bodies = await context.bodies(sessionID, [row!.id as SessionMessage.ID], {
                presented: false,
            })
            survives = bodies.some(
                (message) =>
                    message.type === "assistant" &&
                    message.content.some(
                        (item) => item.type === "tool" && item.id === record.callID,
                    ),
            )
        } else if (survives) {
            survives = row!.type === "shell"
        }
        if (!survives) {
            state.initManagementUsedThisEpoch = record.used
            state.initControlRecord = null
            return "boundary-gone"
        }
        if (record.messageID !== row!.id) {
            record.messageID = row!.id
        }
        return "retained"
    }
    /** The slots this reaction owns, applied in memory to one loaded K-8; the caller writes.
     * The first attempt and the single rebase run this same code, the rebase on a fresh read. */
    const derive = async (
        event: LifecycleEvent,
        sessionID: Session.ID,
        view: View,
        loaded: Derived["loaded"],
    ): Promise<Derived> => {
        const next = loaded.state
        const baseline = JSON.stringify(encodeIcmV2State(next))
        if (event.type === "fork") {
            const record = next.initControlRecord
            const mapped = record && new Map(event.rows).get(record.messageID as SessionMessage.ID)
            if (record && mapped && record.messageID !== mapped) {
                record.messageID = mapped
            }
        }
        const invoker: Invoker =
            event.type === "fork" || event.type === "reconcile" || event.type === "revert"
                ? await repairInvoker(sessionID, next, view)
                : "absent"
        // Normalization alone is memory-only. A reset, invoker repair or remap
        // is a real write, carrying the normalized marker and current writer.
        const changed = loaded.resetOwed || JSON.stringify(encodeIcmV2State(next)) !== baseline
        return { loaded, invoker, changed }
    }
    const newEntry = async (
        sessionID: Session.ID,
        view: View,
        state: IcmV2State,
        revision: number,
        resetOwed: boolean,
    ): Promise<Entry> => {
        const entry = createIcmV2SessionState<Basis, Span>()
        entry.enrollment = view.enrolledSeq // CP-ctx-103 R6: the enrollment this lifetime belongs to
        entry.ownerState = state
        entry.labelEnrollmentPending = view.state === undefined
        entry.latestViewRevision = revision
        entry.policy = restorePolicyHistory(entry.ownerState, sessionID)
        if (returnInterruptedInitOpportunity(entry.policy, entry.ownerState))
            options.log("Init latch restored - the phase it opened did not survive the restart", {
                sessionID, restoredLatch: entry.policy.initManagementUsedThisEpoch,
            })
        if (resetOwed) resetCompactedPolicy(entry.policy)
        await reader.restore(sessionID, entry, view)
        return entry
    }
    const restore = async (sessionID: Session.ID, view: View): Promise<Entry | null> => {
        // CP-ctx-103 A2: `view` already arrived through the observer, so this is the lifetime it composes.
        const token = lifetimes.token(sessionID)
        const previous = sessions.get(sessionID)
        let duty = owed.get(sessionID)
        if (duty && (duty.entry !== previous || view.owner !== "icm" || duty.enrolledSeq === undefined ||
            duty.enrolledSeq !== view.enrolledSeq)) {
            owed.delete(sessionID)
            duty = undefined
        }
        assertPublication(sessionID, previous, previous, view.revision, view)
        const loaded = await loadIcmV2State(context, sessionID, view)
        if (loaded.normalizations.length) throw new Error("ICM normalization must settle before lifecycle publication")
        let { state } = loaded
        let current = view
        let revision = view.revision
        let resetOwed = loaded.resetOwed
        let stateOnly: { base: number; revision: number } | undefined
        if (resetOwed) {
            const written = await writeOwned(
                sessionID,
                view,
                { loaded, invoker: "absent", changed: true },
                async (fresh) => ({ loaded: fresh, invoker: "absent", changed: fresh.resetOwed }),
                previous,
            )
            // The rebase may have adopted a fresher read; the entry restores from that one.
            ;({ view: current, revision, resetOwed, stateOnly } = written)
            state = written.derived.loaded.state
        }
        // Do not publish a half-restored cold entry. A rejected first preRender
        // can retry this same load path next time, without relying on a Core flag.
        const entry = await newEntry(sessionID, current, state, revision, resetOwed)
        if (stateOnly) entry.ownStateOnly = stateOnly
        const publishObservation = await options.observe?.(sessionID, entry, current)
        const head = await context.view(sessionID, { presented: false, boundary: "latest" })
        assertPublication(sessionID, previous, entry, revision, head)
        assertLifetime(sessionID, token)
        publishObservation?.()
        sessions.set(sessionID, entry)
        try { completeDuty(sessionID, entry, head, duty) }
        catch (error) { entry.reconcilePending = true; throw error }
        return entry
    }
    const react = async (event: LifecycleEvent, complete?: () => void): Promise<void> => {
        const sessionID = event.sessionID
        const previous = sessions.get(sessionID)
        const originalCheckpoint = checkpoint(previous)
        let duty = owed.get(sessionID)
        if (duty && duty.entry !== previous) { owed.delete(sessionID); duty = undefined }
        if (!duty && (complete || originalCheckpoint)) duty = duties(sessionID, previous)
        const checkpointDuty = duty
        if (complete) duty!.completions.add(complete)
        const bindEnrollment = (current: View, incoming?: () => void) => {
            if (!duty || owed.get(sessionID) !== duty) return // drop cannot be undone by a late reader
            // Core's return from handover has a new enrolledSeq. Keep the existing
            // publication/readiness gates too; this is an observed scope, not a lease.
            if (current.owner !== "icm" || current.enrolledSeq === undefined) {
                owed.delete(sessionID); duty = undefined; return
            }
            if (duty.enrolledSeq !== undefined && duty.enrolledSeq !== current.enrolledSeq) {
                owed.delete(sessionID)
                duty = incoming ? duties(sessionID, previous) : undefined
                if (incoming) duty!.completions.add(incoming)
            }
            if (duty) duty.enrolledSeq = current.enrolledSeq
        }
        const retainCheckpoint = (candidate: Derived) => {
            if (duty && duty === checkpointDuty && owed.get(sessionID) === duty && previous &&
                sameCheckpoint(previous, originalCheckpoint) && candidate.invoker === "boundary-gone" &&
                candidate.loaded.state.checkpointEpoch === originalCheckpoint!.epoch)
                duty.checkpoint = originalCheckpoint
        }
        let entry = previous
        // CP-ctx-103 R6 (review r5 finding 3): the entry this reaction may publish into. The first view's arrival ends the
        // previous entry's lifetime when it shows a newer enrollment or another owner (it is set aside there); the
        // reaction then restores afresh from that view, as a cold restore would, and no transient phase, queue or grant
        // of the earlier enrollment is carried forward, even when another controller already stored the reset.
        let authority = previous
        try {
            assertIcmReady(context, sessionID, entry)
            let view = await context.view(sessionID, { presented: false, boundary: "latest" })
            // CP-ctx-103 A2: this view composes what the reaction publishes; its arrival has already ended any lifetime
            // it shows to be over, so the token is the one it belongs to.
            const token = lifetimes.token(sessionID)
            // Only a return re-admits: an entry set aside for any other reason (a handover, another owner) keeps the old
            // authority, which then refuses publication as before.
            if (previous && sessions.get(sessionID) !== previous && lifetimeEnded(view, previous.enrollment) === "returned") {
                authority = undefined; entry = undefined
            }
            bindEnrollment(view, complete)
            const reconcileReset = async (current: View) => {
                if (entry) await options.reconcileResetInvoker?.(event, entry, current)
            }
            await reconcileReset(view)
            // The value and base belong to the same fresh read. A current base
            // must never authorize overwriting newer K-8 with stale memory.
            const loaded = await loadIcmV2State(context, sessionID, view)
            // A readiness refusal, as state-commit's rebase refusal is: settlement owns it (N-1, G-2).
            if (loaded.normalizations.length) throw new IcmV2ReadinessDeclined("ICM normalization must settle before a lifecycle writer")
            if (event.type === "fork" && entry) entry.forkRemap = event.rows
            let derived = await derive(event, sessionID, view, loaded)
            retainCheckpoint(derived)
            let revision = view.revision
            let resetOwed = loaded.resetOwed
            let wrote = false
            let rebased = false
            if (derived.changed) {
                const written = await writeOwned(sessionID, view, derived, async (fresh) => {
                    await reconcileReset(fresh.view)
                    return derive(event, sessionID, fresh.view, fresh)
                }, authority)
                // After a rebase these are the surviving attempt's, from the fresher read.
                ;({ derived, view, resetOwed, revision, wrote, rebased } = written)
            }
            bindEnrollment(view)
            // A lost CAS can first discover the missing invoker on its surviving fresh read.
            retainCheckpoint(derived)
            const next = derived.loaded.state
            assertIcmReady(context, sessionID, entry)
            const cold = !entry || event.type === "import"
            if (cold) entry = await newEntry(sessionID, view, next, revision, resetOwed)
            const target = entry!
            // A successful CAS is this write's authority. Install its K-8 synchronously
            // before any later reader can let another writer compose from stale memory.
            // A separately published newer entry wins; the final read below still gates
            // the no-write path and all later queue/observation publication.
            let installed = false
            if (!cold && wrote) {
                assertOwned(sessionID, authority)
                if ((target.latestViewRevision ?? 0) > revision) { target.reconcilePending = true; return }
                const held = target.ownerState
                if (resetOwed && target.policy) resetCompactedPolicy(target.policy)
                target.ownerState = next
                target.latestViewRevision = revision
                if (target.policy) applyPolicyHistory(target.policy, next, held)
                installed = true
            }
            const closeScope = duty && owed.get(sessionID) === duty ? duty.checkpoint : undefined
            const endCheckpoint = !resetOwed && !next.initControlRecord && sameCheckpoint(target, closeScope)
            const dead = !resetOwed && !endCheckpoint &&
                (event.type === "revert" || event.type === "retired" || event.type === "reconcile")
                ? await findDeadQueue(sessionID, target, view) : undefined
            const publishObservation = await options.observe?.(sessionID, target, view)
            // Last await before any live state/queue publication; this is not a Core lease.
            const head = await context.view(sessionID, { presented: false, boundary: "latest" })
            if (options.active?.() === false) return
            if (sessions.get(sessionID) === authority &&
                (head.revision !== revision || (target.latestViewRevision ?? 0) > revision)) {
                target.reconcilePending = true
                if (cold) throw new Error("ICM cold lifecycle publication moved; retry restoration")
                return
            }
            assertPublication(sessionID, authority, target, revision, head)
            assertLifetime(sessionID, token)
            if (dead && !dead.current()) { target.reconcilePending = true; return }
            const held = cold ? undefined : target.ownerState
            if (!cold && !installed && resetOwed && target.policy) resetCompactedPolicy(target.policy)
            target.latestViewRevision = revision
            if (endCheckpoint && sameCheckpoint(target, closeScope) && target.policy) {
                const dropped = target.policy.stagedOps.length
                exitManagementPhase(target.policy)
                if (dropped) options.queueDropped(sessionID, dropped)
            }
            dropDeadQueue(sessionID, target, dead?.operations)
            target.ownerState = next
            if (target.policy) {
                applyPolicyHistory(target.policy, next, held)
                // A7-02: a cold entry's publication rewrites every history slot from K-8 (no `held`),
                // which puts back the spent latch newEntry returned. Return it again from the same K-8,
                // by the same test, so the published entry keeps the repair (logged once, by newEntry).
                if (cold) returnInterruptedInitOpportunity(target.policy, next)
            }
            dropPopulation(target)
            publishObservation?.()
            target.reconcilePending = false
            sessions.set(sessionID, target)
            options.invalidatePlaceholders(sessionID)
            completeDuty(sessionID, target, head, duty)
            options.log("Lifecycle reconcile", {
                sessionID,
                type: event.type,
                stateChanged: wrote,
                rebased,
            })
        } catch (error) {
            if (entry && sessions.get(sessionID) === entry) entry.reconcilePending = true
            if (duty && duty.enrolledSeq === undefined && owed.get(sessionID) === duty) owed.delete(sessionID)
            throw error // Core owns missed-callback reconciliation; never swallow a failed write.
        } finally {
            if (entry) entry.forkRemap = null // current reaction only, never deferred work
        }
    }
    // One session lane includes cold initialization as well as lifecycle.
    // A timed-out callback can finish late; it must never publish an old
    // cold entry over a request's newer phase, grants or queue (M1c §9.5).
    const pending = new Map<Session.ID, Promise<unknown>>()
    const runSession = <T>(sessionID: Session.ID, work: () => Promise<T>): Promise<T> => {
        const previous = pending.get(sessionID) ?? Promise.resolve()
        const current = previous.catch(() => {}).then(work)
        pending.set(sessionID, current)
        void current
            .finally(() => {
                if (pending.get(sessionID) === current) pending.delete(sessionID)
            })
            .catch(() => {})
        return current
    }
    const lifecycle = (event: LifecycleEvent, complete?: () => void) => runSession(event.sessionID, () => react(event, complete))
    const retry = (sessionID: Session.ID) => runSession(sessionID, () => react({ type: "reconcile", sessionID }))
    return { lifecycle, restore, drop, runSession, retry, dispose: () => owed.clear() }
}
