import type { Session } from "@opencode/schema/session"
import type { OwnerHooks } from "./owner-contract"
import type { CoreView } from "./records/types"
import type {
    AppliedCallRestoredInput,
    AppliedCallRestoreTarget,
} from "./applied-call-restorations"

interface Observation {
    serial: number
    last?: { row: string; attempt: number }
    pending: Map<string, Pending>
}
interface Run {
    sessionID: Session.ID
    observation: Observation
    serial: number
    at: number
    cold: boolean
}
interface Pending extends AppliedCallRestoreTarget {
    start: Run
    cause: string
    count: number
    reportedPastOne: boolean
    accepted?: { revision: number; at: number }
}
const key = (target: AppliedCallRestoreTarget) => target.recordID

/** Activation-local measurement only: no bodies, policy clock, I/O or retry decisions.
 * Prepared attempts are captured loads, not proof of provider dispatch. */
export function createRestorationObservation(options: {
    now: () => number
    log: (message: string, details: Record<string, unknown>) => void
}) {
    const sessions = new Map<Session.ID, Observation>()
    const report = (message: string, pending: Pending, extra: Record<string, unknown> = {}) => {
        try {
            options.log(message, {
                sessionID: pending.start.sessionID,
                row: pending.messageID,
                call: pending.callID,
                head: pending.recordID,
                cause: pending.cause,
                count: pending.count,
                cold: pending.start.cold,
                ...extra,
            })
        } catch {
            /* Measurement cannot change restoration policy. */
        }
    }
    const delayed = (pending: Pending) => {
        if (pending.count < 2 || pending.reportedPastOne) return
        pending.reportedPastOne = true
        report("ICM applied-call restoration pending past one prepared attempt", pending, {
            acceptedRevision: pending.accepted?.revision,
            acceptedMs: pending.accepted ? pending.accepted.at - pending.start.at : undefined,
            elapsedMs: options.now() - pending.start.at,
        })
    }
    return {
        begin(sessionID: Session.ID, cold: boolean): Run {
            let observation = sessions.get(sessionID)
            if (!observation) {
                observation = { serial: 0, pending: new Map() }
                sessions.set(sessionID, observation)
            }
            return { sessionID, observation, serial: observation.serial, at: options.now(), cold }
        },
        target(run: Run, target: AppliedCallRestoreTarget, required: boolean, cause: string) {
            const observed = sessions.get(run.sessionID)
            if (observed !== run.observation) return
            if (!required) {
                if (!observed.pending.get(key(target))?.accepted)
                    observed.pending.delete(key(target))
                return
            }
            if (observed.pending.has(key(target))) return
            const pending: Pending = {
                ...target,
                start: run,
                cause,
                count: observed.serial - run.serial,
                reportedPastOne: false,
            }
            observed.pending.set(key(target), pending)
            delayed(pending)
        },
        reconcile(run: Run, view: Pick<CoreView, "revision" | "records">) {
            const observed = sessions.get(run.sessionID)
            if (observed !== run.observation || !observed.pending.size) return
            const records = new Map(view.records.map((entry) => [entry.id, entry]))
            for (const [id, pending] of observed.pending) {
                const entry = records.get(id),
                    live = entry && !entry.retired && !entry.masked
                if (pending.accepted) {
                    // Revert can revive the old head: that acceptance no longer proves
                    // an including load. An older view cannot revoke a later acceptance.
                    if (live && view.revision >= pending.accepted.revision)
                        pending.accepted = undefined
                } else if (!live) observed.pending.delete(id)
            }
        },
        accepted(
            run: Run,
            revision: number,
            inputs: readonly AppliedCallRestoredInput[],
            heads: ReadonlySet<string>,
        ) {
            const observed = sessions.get(run.sessionID)
            if (observed !== run.observation || !observed.pending.size || !inputs.length) return
            for (const pending of observed.pending.values())
                if (
                    heads.has(pending.recordID) &&
                    !pending.accepted &&
                    inputs.some(
                        (input) =>
                            input.messageID === pending.messageID &&
                            input.callID === pending.callID,
                    )
                )
                    pending.accepted = { revision, at: options.now() }
        },
        prepared(input: Parameters<OwnerHooks["prepared"]>[0]) {
            const observed = sessions.get(input.sessionID)
            if (
                !observed ||
                (observed.last?.row === input.assistantMessageID &&
                    observed.last.attempt === input.attempt)
            )
                return
            observed.last = { row: input.assistantMessageID, attempt: input.attempt }
            observed.serial++
            for (const [id, pending] of observed.pending) {
                // A late accepted commit need not be in this already captured load.
                if (pending.accepted && input.revision >= pending.accepted.revision) {
                    report("ICM applied-call restoration included in prepared load", pending, {
                        acceptedRevision: pending.accepted.revision,
                        preparedRevision: input.revision,
                        acceptedMs: pending.accepted.at - pending.start.at,
                        visibleMs: options.now() - pending.start.at,
                    })
                    observed.pending.delete(id)
                } else {
                    pending.count++
                    delayed(pending)
                }
            }
        },
        forget(sessionID: Session.ID) {
            sessions.delete(sessionID)
        },
        dispose() {
            sessions.clear()
        },
    }
}
