import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { SessionState, StagedOperation } from "../../state/types"
import { createSessionState } from "../../state/state"
import { resetOnCompaction } from "../../state/utils"
import { exitManagementPhase } from "../../state/phase-lifecycle"
import { restComposedPlan, storeComposedPlan } from "../../state/composed-plan"
import { rebuildStagedPrimaryTargets } from "../../state/staged-queue"
import type { IcmV2SessionState, IcmV2QueueBasis, IcmV2ShellResultSpan } from "./session-state"
import { createIcmV2SessionState } from "./session-state"
import { createIcmV2State, decodeIcmV2State, encodeIcmV2State, type IcmV2State } from "./state"
import { commitIcmV2State } from "./state-commit"
import type { ContextDomain, LifecycleEvent, View, CommitResult, Reading } from "./owner-contract"

/** M1b supplies these operations over its own reader. Lifecycle knows neither its
 * graph nor mapper internals. In M1c tests this is a stub, never a second reader. */
export interface IcmV2LifecycleReader<Entry> {
    restore(sessionID: Session.ID, entry: Entry, view: View): Promise<void>
    operationSurvives(sessionID: Session.ID, op: StagedOperation, view: View): Promise<boolean>
}
export interface LifecycleLog {
    (message: string, detail?: unknown): void
}

/** R-S1 is an observation, not removal-credit arithmetic (M2). */
export function logNonCreditingReadings(readings: readonly Reading[], log: LifecycleLog): void {
    const count = readings.filter((reading) => reading.revision === undefined).length
    if (count) log("Reading non-crediting", { count })
}

/** Irreducible history only. Never restores phases, queues, grants or population.
 * Accounting re-derivation and enrollment mode selection belong to M2. */
export function restorePolicyHistory(state: IcmV2State, sessionID: Session.ID): SessionState {
    const policy = createSessionState()
    policy.sessionId = sessionID
    applyPolicyHistory(policy, state)
    return policy
}

function applyPolicyHistory(policy: SessionState, state: IcmV2State): void {
    policy.contextAwareness.activated = state.activated
    policy.contextAwareness.managementCycleCount = state.managementCycleCount
    policy.checkpointEpoch = state.checkpointEpoch
    policy.capacityManagementOccurred = state.capacityManagementOccurred
    policy.resetCount = state.resetCount
    policy.initManagementUsedThisEpoch = state.initManagementUsedThisEpoch
    policy.resetNoticeShown = state.resetNoticeShown
    policy.stats = structuredClone(state.stats)
    policy.outputAuthority.nextCompressBlockId = state.blockLabelHighWater + 1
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
        super(`ICM lifecycle state commit rejected: ${result.rejected.map((r) => r.code).join(", ")}`)
    }
}

export function createIcmV2Lifecycle<
    Basis extends IcmV2QueueBasis, Span extends IcmV2ShellResultSpan,
>(options: {
    context: ContextDomain
    sessions: Map<Session.ID, IcmV2SessionState<Basis, Span>>
    reader: IcmV2LifecycleReader<IcmV2SessionState<Basis, Span>>
    invalidatePlaceholders: (sessionID: Session.ID) => void
    queueDropped: (sessionID: Session.ID, count: number) => void
    log: LifecycleLog
}) {
    type Entry = IcmV2SessionState<Basis, Span>
    const { context, sessions, reader } = options
    const dropPopulation = (entry: Entry) => {
        entry.preparedPopulation = null
        entry.population = null
        entry.queueBasis = null
        entry.shellResultSpans.clear()
    }
    const release = (sessionID: Session.ID) => {
        const entry = sessions.get(sessionID)
        if (entry) entry.released = true
        sessions.delete(sessionID)
    }
    const write = async (sessionID: Session.ID, view: View, next: IcmV2State) => {
        const result = await commitIcmV2State(context, sessionID, {
            base: view.revision, author: { kind: "preparation" }, state: next,
        })
        if (!result.ok) throw new IcmV2CommitRejected(result)
        return result.revision
    }
    const persistedState = (view: View) => view.state ? decodeIcmV2State(view.state) : createIcmV2State()
    const readState = (view: View) => {
        const state = persistedState(view)
        // Release clears K-8, not its historical records. Never reuse a bN that
        // a live, retired or released record already issued (M1b uses this seed).
        for (const record of view.records) {
            const meta = record.meta
            if (meta && typeof meta === "object" && "blockId" in meta &&
                typeof meta.blockId === "number" && Number.isSafeInteger(meta.blockId) && meta.blockId > state.blockLabelHighWater) {
                state.blockLabelHighWater = meta.blockId
            }
        }
        return state
    }
    const dropDeadQueue = async (sessionID: Session.ID, entry: Entry, view: View) => {
        const policy = entry.policy
        if (!policy || !policy.stagedOps.length) return
        const dead = new Set<StagedOperation>()
        for (const op of [...policy.stagedOps]) {
            if (!(await reader.operationSurvives(sessionID, op, view))) dead.add(op)
        }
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
        else storeComposedPlan(policy, {
            valid: false, displaySummaries: [],
            errors: [{ code: "lifecycle-targets-changed", message: "Rebuild the staged plan against current history before applying it." }],
        })
        entry.queueBasis = null
        options.queueDropped(sessionID, dropped)
    }
    const repairInvoker = async (
        sessionID: Session.ID, state: IcmV2State, view: View,
    ): Promise<"absent" | "retained" | "epoch-cleared" | "boundary-gone"> => {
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
            const bodies = await context.bodies(sessionID, [row!.id as SessionMessage.ID], { presented: false })
            survives = bodies.some((message) => message.type === "assistant" &&
                message.content.some((item) => item.type === "tool" && item.id === record.callID))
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
    const restore = async (sessionID: Session.ID, view: View): Promise<Entry | null> => {
        if (view.released) { release(sessionID); return null }
        const entry = createIcmV2SessionState<Basis, Span>()
        entry.ownerState = readState(view)
        entry.latestViewRevision = view.revision
        entry.policy = restorePolicyHistory(entry.ownerState, sessionID)
        await reader.restore(sessionID, entry, view)
        sessions.set(sessionID, entry)
        return entry
    }
    const react = async (event: LifecycleEvent): Promise<void> => {
        const sessionID = event.sessionID
        if (event.type === "release") { release(sessionID); return }
        let entry = sessions.get(sessionID)
        try {
            const view = await context.view(sessionID, { presented: false })
            if (view.released) { release(sessionID); return }
            if (event.type === "fork" || event.type === "import" || !entry) {
                entry = (await restore(sessionID, view))!
            }
            // The value and base belong to the same fresh read. A current base
            // must never authorize overwriting newer K-8 with stale memory.
            const next = readState(view)
            let invoker: Awaited<ReturnType<typeof repairInvoker>> = "absent"
            if (event.type === "fork") {
                entry.forkRemap = event.rows
                const record = next.initControlRecord
                const mapped = record && new Map(event.rows).get(record.messageID as SessionMessage.ID)
                if (record && mapped && record.messageID !== mapped) {
                    record.messageID = mapped
                }
            }
            if (event.type === "fork" || event.type === "reconcile") {
                logNonCreditingReadings(await context.readings(sessionID, {}), options.log)
            }
            if (event.type === "fork" || event.type === "reconcile" || event.type === "revert") {
                invoker = await repairInvoker(sessionID, next, view)
            }
            if (event.type === "compaction") {
                next.initControlRecord = null
                next.initManagementUsedThisEpoch = false
                next.capacityManagementOccurred = false
                next.resetNoticeShown = false
                next.accumulationEpochStart = event.boundary
            }
            const changed = JSON.stringify(encodeIcmV2State(next)) !== JSON.stringify(encodeIcmV2State(persistedState(view)))
            if (changed) entry.latestViewRevision = await write(sessionID, view, next)
            else entry.latestViewRevision = view.revision
            // Only after the state commit succeeds may the local compaction reset
            // or orphan close run. The missed-compaction durable marker is a CP
            // checkpoint, not silently invented here (review S-3).
            if (event.type === "compaction" && entry.policy) resetCompactedPolicy(entry.policy)
            if (invoker === "boundary-gone" && entry.policy?.contextAwareness.managementPhaseActive &&
                entry.policy.phaseReason === "optimization-checkpoint") {
                const dropped = entry.policy.stagedOps.length
                exitManagementPhase(entry.policy)
                if (dropped) options.queueDropped(sessionID, dropped)
            }
            if (event.type === "revert" || event.type === "retired" || event.type === "reconcile") {
                await dropDeadQueue(sessionID, entry, view)
            }
            entry.ownerState = next
            if (entry.policy) applyPolicyHistory(entry.policy, next)
            dropPopulation(entry)
            entry.reconcilePending = false
            options.invalidatePlaceholders(sessionID)
            options.log("Lifecycle reconcile", { sessionID, type: event.type, stateChanged: changed })
        } catch (error) {
            if (entry) entry.reconcilePending = true
            throw error // Core owns missed-callback reconciliation; never swallow a failed write.
        } finally {
            if (entry) entry.forkRemap = null // current reaction only, never deferred work
        }
    }
    // Core may time out a callback while its asynchronous work is still running.
    // Serialize reactions for that session; a later Core reconciliation waits for
    // the earlier work instead of concurrently editing the same live policy.
    const pending = new Map<Session.ID, Promise<void>>()
    const lifecycle = (event: LifecycleEvent): Promise<void> => {
        const previous = pending.get(event.sessionID) ?? Promise.resolve()
        const current = previous.catch(() => {}).then(() => react(event))
        pending.set(event.sessionID, current)
        void current.finally(() => {
            if (pending.get(event.sessionID) === current) pending.delete(event.sessionID)
        }).catch(() => {})
        return current
    }
    return { lifecycle, restore, release }
}
