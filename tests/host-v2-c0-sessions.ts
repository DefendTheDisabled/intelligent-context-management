/**
 * Sessions built from C0's shared fixture pool, and Core's floor tail, at CP-ocp-097 v0.73 (Q-AT).
 *
 * Q-AT added user-only note rows (`msg_note_*`, marked and confusable alike) that reuse seqs of
 * earlier pool rows (ICM's C0 delta review, F-1), so the pool is no longer one session. Core's own
 * runner now asserts unique seqs per case; ICM's sessions do the same here.
 */
import assert from "node:assert/strict"
import { fixtureRows } from "../.c0/packages/core/test/acf/context/suite"
import { userOnly } from "../.c0/packages/plugin/src/promise/acf-context"

type Row = ReturnType<typeof fixtureRows>[number]

const qat = (row: Row) => row.message.id.startsWith("msg_note_")

function uniqueSeqs(rows: Row[]): Row[] {
    const seen = new Set<number>()
    for (const row of rows) {
        assert.ok(!seen.has(row.seq), `session fixture repeats seq ${row.seq}`)
        seen.add(row.seq)
    }
    return rows
}

/** C0's pool without the Q-AT rows: every earlier class, as one possible session. */
export function poolRows(): Row[] {
    return uniqueSeqs(fixtureRows().filter((row) => !qat(row)))
}

/** A session selected from that pool. Tests that need a note build their own note rows. */
export function sessionRows(select: (row: Row) => boolean): Row[] {
    return uniqueSeqs(poolRows().filter(select))
}

/** Core's floor `tailSeq` (C0 `suite.ts`, eligible tail): the newest stored row that is neither a
 * user-only note nor an assistant without `time.completed`. `except` is the prepared assistant. */
export function eligibleFloorTail(
    rows: readonly { readonly seq: number; readonly message: Row["message"] }[],
    except?: string,
): number {
    return Math.max(
        -1,
        ...rows
            .filter(({ message }) => message.id !== except && !userOnly(message) &&
                (message.type !== "assistant" || message.time.completed !== undefined))
            .map((row) => row.seq),
    )
}
