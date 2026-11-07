import { createHash } from "node:crypto"
import type { SessionChanges } from "../../lib/host/v2/withholding-recovery"
import type { RowSource, SessionChangesRevision } from "../../lib/host/v2/row-index"

type Entries = Awaited<ReturnType<SessionChanges>>["entries"]

/**
 * Cost fix S2: an S14 double with Core's multi-consumer semantics (b31af261 `change-log.ts`). Every
 * issued revision stays valid: `changes({after})` returns exactly the rows inserted or changed since
 * that revision, and resets (returning every row) for an unknown cursor or a removed row. Two
 * consumers with independent cursors, as R-93 requires, therefore see what Core would show them.
 * `changesRevision` issues a revision without returning rows (Q-AO). It retains hashes, not
 * bodies. This is consumer evidence, not a native SQLite/change-log run.
 */
export function createS14Log(rows: () => Entries, observed: {
    changes?: (after: string | undefined) => void
    capture?: () => void
} = {}) {
    const snapshots = new Map<string, Map<string, string>>()
    let serial = 0
    const take = () => {
        const current = rows()
        const hashes = new Map(current.map(({ message }) => [message.id,
            createHash("sha256").update(JSON.stringify(message)).digest("hex")]))
        const revision = `log:${++serial}`
        snapshots.set(revision, hashes)
        return { revision, current, hashes }
    }
    const changes: SessionChanges = async (input) => {
        observed.changes?.(input.after)
        const { revision, current, hashes } = take()
        const previous = input.after === undefined ? undefined : snapshots.get(input.after)
        const reset = !previous || [...previous.keys()].some((id) => !hashes.has(id))
        const entries = reset ? current : current.filter(({ message }) => previous.get(message.id) !== hashes.get(message.id))
        return { revision, reset, entries }
    }
    const changesRevision: SessionChangesRevision = async () => {
        observed.capture?.()
        return { revision: take().revision }
    }
    return { changes, changesRevision }
}

/** Whether a fixture should run the S2 indexed path by default (a whole-suite differential run). */
export const rowIndexByDefault = () => process.env.ICM_TEST_ROW_INDEX === "1"

/** Cold fix: a management-state action builds the stored-row index lazily, in the background. A test
 * whose subject is a consumer of an INDEXED read first publishes the index through that same production
 * path (an action that declines and queues the build), then awaits the build. */
export async function primeRowIndex(rows: RowSource | undefined, sessionID: string,
    view: (boundary: unknown) => Promise<unknown>): Promise<void> {
    if (!rows) throw new Error("test premise: the stored-row index is wired")
    if (rows.published(sessionID)) return
    await rows.hydrate({ sessionID: sessionID as never, view: view as never, select: () => "latest", demand: {}, check: () => {} })
    await rows.pending(sessionID)
    if (!rows.published(sessionID)) throw new Error("test premise: the stored-row index published")
}