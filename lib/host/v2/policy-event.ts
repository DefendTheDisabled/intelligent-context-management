import type { Session } from "@opencode/schema/session"
import type { Logger } from "../../logger"
import type { SessionState } from "../../state/types"
import type { IcmV2OwnerSession } from "./owner"
import type { ContextDomain } from "./owner-contract"
import { decodeIcmV2State, createIcmV2State, readingBindingFor, type IcmV2State, type IcmV2ReadingBinding } from "./state"
import { commitIcmV2State, commitIcmV2StateRebased, encodeIcmV2StateForSession } from "./state-commit"
import { applyPolicyHistory } from "./lifecycle"
import { lifetimeTenureOf, observeStateOnlyAccountingCommit } from "./accounting-facts"
import { refuseLifetime, tenureChanged, tenureStartOf } from "./handover"

const flags = [
    "activated",
    "capacityManagementOccurred",
    "initManagementUsedThisEpoch",
    "resetNoticeShown",
] as const
const counters = ["checkpointEpoch", "managementCycleCount", "resetCount"] as const
const history = (policy: SessionState) => ({
    activated: policy.contextAwareness.activated,
    checkpointEpoch: policy.checkpointEpoch,
    managementCycleCount: policy.contextAwareness.managementCycleCount,
    capacityManagementOccurred: policy.capacityManagementOccurred,
    resetCount: policy.resetCount,
    initManagementUsedThisEpoch: policy.initManagementUsedThisEpoch,
    resetNoticeShown: policy.resetNoticeShown,
})

/** R-92. What restore's verdict depends on. v1 saves the binding with every write, at every new
 * reading; application commits carry it here too (`readingBindingFor`), and this writer adds a write
 * only when the epoch, identity, session or conflict mark changes. An older reading of the same
 * identity restores the same continuity, since every reading after it shares that identity
 * (`readingsBetweenAgree`), and it costs no Core commit per row. */
const bindingKey = (value: IcmV2ReadingBinding | null) =>
    value && JSON.stringify([value.epoch, value.binding.sessionId, value.binding.identity, value.binding.conflicted === true])

/** One context-hook call site for C-9. The irreducible policy fields are a small
 * event patch; stats, import provenance, label high-water and the normalized
 * compaction marker belong to their other writers and are never transplanted.
 * A normal row changes none of these fields and performs no read or write.
 * `accumulationAnchor` is the zeroing's token anchor (`accumulationAnchorFor`): undefined is no
 * event, null the deferred anchor, a number the figure-currency anchor. */
export function createPolicyEventWriter(core: ContextDomain, logger: Logger, authority: {
    getSlot(sessionID: Session.ID): IcmV2OwnerSession | undefined
    active(): boolean
}) {
    /** O2: the raw K-8 this writer last read or committed, and the revision it was read or committed at.
     * Core writes K-8 only with a revision advance (projector.ts, Committed) and never rewrites a revision's
     * row, so a CAS Core accepts at `revision` finds exactly `state` stored: the full read would have returned
     * the same pair. Not `entry.latestViewRevision`, which other paths advance without installing K-8. */
    const bases = new WeakMap<IcmV2OwnerSession, { readonly revision: number; readonly state: IcmV2State }>()
    return async (
        sessionID: Session.ID,
        entry: IcmV2OwnerSession,
        accumulationAnchor?: number | null,
    ): Promise<boolean> => {
        // A fresh Core head proves neither this map slot nor this policy lifetime.
        // Capture only while owned; a revoked event never becomes successor intent.
        const live = () => authority.active() && authority.getSlot(sessionID) === entry
        if (!live()) return false
        const policy = entry.policy
        if (!policy) return false
        const current = () => live() && entry.policy === policy
        const check = () => {
            if (!current()) throw new Error("ICM policy event lost its entry authority")
        }
        const pendingReason = policy.persistPendingReason
        const before = entry.ownerState
        const wanted = history(policy)
        // A new checkpoint owns its unused latch even if the BOOLEAN equals the
        // old held value: a pending old init may already have spent the Core latch.
        const changedFlags = flags.filter((key) => wanted[key] !== before[key] ||
            (key === "initManagementUsedThisEpoch" && wanted.checkpointEpoch !== before.checkpointEpoch))
        const changedCounters = counters.filter((key) => wanted[key] !== before[key])
        // The producer supplies the actual zeroing event, not a last-writer-wins
        // diagnostic reason. Undefined means no event; null is the deferred anchor.
        const anchorEvent =
            accumulationAnchor !== undefined && accumulationAnchor !== before.accumulationAnchor
        const binding = readingBindingFor(policy)
        const bindingEvent = bindingKey(binding) !== bindingKey(before.readingBinding)
        // A7-02 (v1 CP-ctx-068 R4): a current-epoch init record carries the phase diagnostic v1 saves
        // with every write, so only a phase open or close while such a record exists writes here.
        const phaseOpen = policy.contextAwareness.managementPhaseActive
        const heldRecord = before.initControlRecord
        const phaseEvent = !!heldRecord && heldRecord.epoch === wanted.checkpointEpoch &&
            (heldRecord.phaseOpen === true) !== phaseOpen
        if (!changedFlags.length && !changedCounters.length && !anchorEvent && !bindingEvent && !phaseEvent) return current()
        // Consume the load-normalized marker and reset evidence/latch; an ordinary
        // writer does not re-interpret a fork/compaction or claim it applied a reset.
        // R-70, as the load (loaded-state.ts): the stamp below must not promote a foreign
        // template fact into our revision space, so its label slots go unknown until this
        // session's own template commit writes exact ones. Accounting reads them raw.
        const compose = (stored: IcmV2State): IcmV2State =>
            stored.writerSessionID === sessionID
                ? stored
                : {
                      ...stored,
                      compactionProcessedSeq: before.compactionProcessedSeq,
                      capacityManagementOccurred: before.capacityManagementOccurred,
                      resetNoticeShown: before.resetNoticeShown,
                      labelTemplateBase: null,
                      labelTemplateHash: null,
                      writerSessionID: sessionID,
                  }
        const apply = (state: IcmV2State) => {
            const next = { ...state }
            for (const key of changedFlags) next[key] = wanted[key]
            for (const key of changedCounters)
                next[key] =
                    key === "managementCycleCount" && wanted[key] === 0
                        ? 0
                        : Math.max(0, state[key] + Math.max(0, wanted[key] - before[key]))
            // The zeroing's own anchor, applied only while the durable slot is still what memory held
            // AND no newer compaction reset advanced the marker: after a reset the anchor is
            // null, which can equal the held value, so only the marker proves a pre-reset anchor stale.
            if (
                anchorEvent &&
                state.accumulationAnchor === before.accumulationAnchor &&
                state.compactionProcessedSeq === before.compactionProcessedSeq
            )
                next.accumulationAnchor = accumulationAnchor
            // Only this session's kernel derives its binding, so its current value wins.
            if (bindingEvent) next.readingBinding = binding
            if (next.initControlRecord && next.initControlRecord.epoch !== next.checkpointEpoch)
                next.initControlRecord = null
            // Only the record memory held: a newer command's record keeps the diagnostic it wrote.
            const record = next.initControlRecord
            if (phaseEvent && record && heldRecord && record.messageID === heldRecord.messageID &&
                record.seq === heldRecord.seq && record.epoch === heldRecord.epoch && record.callID === heldRecord.callID) {
                const { phaseOpen: _held, ...rest } = record
                next.initControlRecord = phaseOpen ? { ...rest, phaseOpen: true } : rest
            }
            return next
        }
        const accepted = (receipt: Parameters<typeof observeStateOnlyAccountingCommit>[2], base: number) => {
            if (current()) observeStateOnlyAccountingCommit(entry, base, receipt)
        }
        let out: Awaited<ReturnType<typeof commitIcmV2StateRebased>> | undefined
        try {
            // O2: one CAS from the held pair, skipped when this entry has seen a newer revision. Core accepts
            // it only at that same revision, so it writes what the full read below would write. Any refusal
            // other than a pure stale-base is Core's verdict, as for the first attempt below; a stale base
            // wrote nothing and leaves the unchanged full-read path, whose own single rebase follows.
            const held = bases.get(entry)
            if (held && held.revision >= (entry.latestViewRevision ?? -1)) {
                const state = apply(compose(held.state))
                check()
                const first = await commitIcmV2State(core, sessionID, { base: held.revision, author: { kind: "preparation" }, state })
                if (first.ok) {
                    accepted(first, held.revision)
                    out = { status: "committed", revision: first.revision, state, rebased: false }
                } else if (!first.rejected.length || first.rejected.some((item) => item.code !== "stale-base"))
                    out = { status: "rejected", result: first, rebased: false }
                else bases.delete(entry)
            }
            if (!out) {
                const view = await core.view(sessionID, { presented: false, boundary: "latest" })
                if (!current()) return false
                // CP-ctx-103 (review F2; R5): another owner holds the session, or another tenure began (ICM's own
                // retake included). This lifetime's events are not that tenure's; refuse exactly this entry.
                if (view.owner !== "icm" || tenureChanged(view, lifetimeTenureOf(entry.accounting))) {
                    refuseLifetime(core, sessionID, entry.policy)
                    return false
                }
                const stored = view.state ? decodeIcmV2State(view.state) : createIcmV2State()
                bases.set(entry, { revision: view.revision, state: stored })
                out = await commitIcmV2StateRebased(core, sessionID, {
                    base: view.revision,
                    tenure: tenureStartOf(view),
                    author: { kind: "preparation" },
                    state: apply(compose(stored)),
                    check,
                    accepted: (receipt, _state, _delta, base) => accepted(receipt, base),
                    rebase: ({ state }) => { check(); return apply(state) },
                })
            }
        } catch (error) {
            if (!current()) return false
            throw error
        }
        // Acceptance may precede slot replacement while its reply arrives afterwards. Core
        // keeps that fact; it grants no local publication to the revoked entry.
        if (!current()) return false
        const log = logger.forSession(sessionID)
        // What Core now holds at the receipt's revision, as Core stores it; any other outcome leaves no
        // pair this writer knows to be current.
        if (out.status === "committed")
            bases.set(entry, { revision: out.revision, state: decodeIcmV2State(encodeIcmV2StateForSession(sessionID, out.state)) })
        else bases.delete(entry)
        if (out.status === "committed") {
            log.debug("Commit accepted", {
                revision: out.revision,
                authorKind: "preparation",
                records: 0,
            })
            // A late accepted receipt cannot lower a newer local observation.
            if ((entry.latestViewRevision ?? -1) <= out.revision) {
                entry.ownerState = out.state
                entry.latestViewRevision = out.revision
            }
            // Sync from the NEWEST published history, not an older receipt.
            // This proposal's own slots may take the rebased values; another
            // writer's still-unstored slots (notably stats) remain live.
            applyPolicyHistory(policy, entry.ownerState, { ...before, ...wanted })
            // This event committed even when a newer writer already published
            // locally. Clear only its still-current reason, not another event's.
            const current = history(policy)
            if (
                policy.persistPendingReason === pendingReason &&
                [...flags, ...counters].every((key) => current[key] === entry.ownerState[key])
            ) {
                policy.persistPending = false
                policy.persistPendingReason = undefined
            }
            return true
        } else {
            // The captured write is dropped, not looped. The next NEW row
            // recomposes the event from current policy and the durable state.
            log.warn(out.status === "rejected" ? "Commit rejected" : "Policy event deferred", {
                status: out.status,
                codes:
                    out.status === "rejected" ? out.result.rejected.map((item) => item.code) : [],
            })
            return false
        }
    }
}
