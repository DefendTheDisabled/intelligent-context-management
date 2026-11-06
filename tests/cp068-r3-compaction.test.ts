/**
 * CP-ctx-068 R3 — recognise a compaction ICM has already processed (§6 T10–T14c).
 *
 * Every restore here goes into a FRESH state with empty in-process stores. "Reset" is read from
 * `checkSession`'s own event, because both outcomes leave `lastCompaction` at the summary time.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState, restoreFromPersistence } from "../lib/state/state.js"
// v1's installing-caller check, a test fixture since necessity N3: these cases pin the kept restore
// chain's compaction seed (for the M3 converter) against the caller it was designed for.
import { checkSession } from "./v1-sidecar-save.js"
import { findLastCompactionTimestamp } from "../lib/state/utils.js"
import { establishExactAcceptedReading } from "./ordinary-epoch-fixture.js"
import {
    A, T, addRevision, assistantMessage, compactedTranscript, liveState, makeLogger, newSessionId,
    revisionCount, saveAndRestore, timedPruneRevision, userMessage,
} from "./cp068-fixture.js"
import type { SessionState, WithParts } from "../lib/state/types.js"

const RESET = "Detected compaction - reset stale state"
const resets = (logger: any): number => logger.events.filter((e: any) => e.message === RESET).length

/** OpenCode's `filterCompacted` view: the compaction pair first, then what it keeps. */
export function filteredView(storage: readonly WithParts[], U: WithParts, S: WithParts, hiddenBefore: number): WithParts[] {
    return [U, S, ...storage.filter((m) => m !== U && m !== S && m.info.time.created >= hiddenBefore)]
}

/** Restore as an installing caller does: restore, then `checkSession` on the same transcript. */
async function restoreAndProcess(state: SessionState, logger: any, saveRaw: WithParts[], restoreRaw = saveRaw) {
    const fresh = await saveAndRestore(state, logger, saveRaw, restoreRaw)
    const before = resets(logger)
    await checkSession(fresh, logger, restoreRaw)
    return { fresh, reset: resets(logger) > before }
}

describe("CP-ctx-068 R3 — completed compactions only (T12)", () => {
    for (const [label, summary, parentless] of [
        ["error without finish", { finish: null, error: { name: "ContextOverflowError" } }, false],
        ["finish with error", { finish: "stop", error: { name: "MessageAbortedError" } }, false],
        ["parent without a compaction part", { finish: "stop" }, true],
    ] as const) {
        it(`T12 ${label}: no compaction, no reset`, async () => {
            const sid = newSessionId("t12")
            const t = compactedTranscript(sid, { summary })
            if (parentless) t.U.parts.splice(0, t.U.parts.length, { id: "U-text", type: "text", text: "plain" } as any)
            assert.equal(findLastCompactionTimestamp(t.storage), 0, "a failed or orphan summary is no compaction")
            const logger = makeLogger()
            const state = liveState(sid)
            addRevision(state, "c-old", timedPruneRevision(t.a1, t.storage))
            await checkSession(state, logger, t.storage)
            assert.equal(resets(logger), 0)
            assert.equal(state.lastCompaction, 0)
            assert.equal(revisionCount(state), 1, "the management entry survives")
        })
    }
    it("T12 control: the completed summary counts", () => {
        const t = compactedTranscript(newSessionId("t12c"))
        assert.equal(findLastCompactionTimestamp(t.storage), T)
    })
})

describe("CP-ctx-068 R3 — restore decides from what the saved state holds (T10, T11*)", () => {
    for (const view of ["storage", "filtered"] as const) {
        it(`T10/T11c (${view}): an entry authored after the summary keeps a processed state; binding on the retained tail`, async () => {
            const sid = newSessionId("t10")
            const t = compactedTranscript(sid)
            const logger = makeLogger()
            const state = liveState(sid)
            establishExactAcceptedReading(state, t.a2, A)
            state.lastCompaction = T
            addRevision(state, "c-new", timedPruneRevision(t.a3, t.storage))
            const raw = view === "storage" ? t.storage : filteredView(t.storage, t.U, t.S, 100)
            const { fresh, reset } = await restoreAndProcess(state, logger, t.storage, raw)
            assert.equal(fresh.acceptedReadingBinding?.reading.messageId, "a2", "premise: binding names the retained tail")
            assert.equal(reset, false, "no reset: the post-summary entry dates the state as processed")
            assert.equal(fresh.lastCompaction, T)
            assert.equal(revisionCount(fresh), 1, "the entry survives the first transform's checkSession")
        })

        it(`T11/T11c (${view}): entries authored before the summary reset, and the reset is saved`, async () => {
            const sid = newSessionId("t11")
            const t = compactedTranscript(sid)
            const logger = makeLogger()
            const state = liveState(sid)
            establishExactAcceptedReading(state, t.a2, A)
            addRevision(state, "c-old", timedPruneRevision(t.a1, t.storage))
            const preRaw = t.storage.slice(0, 4)
            const raw = view === "storage" ? t.storage : filteredView(t.storage, t.U, t.S, 100)
            const { fresh, reset } = await restoreAndProcess(state, logger, preRaw, raw)
            assert.equal(reset, true)
            assert.equal(revisionCount(fresh), 0)
            const again = createSessionState()
            again.sessionId = sid
            assert.ok(await restoreFromPersistence(again, sid, logger, raw))
            assert.equal(revisionCount(again), 0, "the reset was saved")
            // Residual (d), "counters re-zeroed, nothing erased": checkSession's own save holds no
            // entries and its binding predates the summary, so a second restart resets again -
            // which can clear only counters and latches, since no entry remains.
            assert.equal(again.lastCompaction, 0, "residual (d): the saved reset is reset again")
        })
    }

    it("T11g: a post-summary entry with an authoring time votes by its time, not by the old message it names", async () => {
        const sid = newSessionId("t11g")
        const t = compactedTranscript(sid)
        const logger = makeLogger()
        const state = liveState(sid)
        establishExactAcceptedReading(state, t.a2, A)
        state.lastCompaction = T
        addRevision(state, "c-old", timedPruneRevision(t.a3, t.storage))
        const { fresh, reset } = await restoreAndProcess(state, logger, t.storage)
        assert.equal(reset, false)
        assert.equal(revisionCount(fresh), 1)
    })

    const bindingCases = [
        { label: "at or after the summary", bind: "a3", restoreWithout: null, expectReset: false },
        { label: "before the summary", bind: "a2", restoreWithout: null, expectReset: true },
        { label: "absent from the transcript, later saved time", bind: "a3", restoreWithout: "a3", expectReset: false },
        { label: "absent from the transcript, saved time 0", bind: "zero", restoreWithout: "zero", expectReset: true },
    ] as const
    for (const c of bindingCases) {
        it(`T11b no entries; saved reading ${c.label}`, async () => {
            const sid = newSessionId("t11b")
            const t = compactedTranscript(sid)
            const zero = assistantMessage(sid, "zero", 0, { tokens: 10_000 })
            const storage = c.bind === "zero" ? [...t.storage, zero] : t.storage
            const logger = makeLogger()
            const state = liveState(sid)
            establishExactAcceptedReading(state, c.bind === "zero" ? zero : c.bind === "a3" ? t.a3 : t.a2, A)
            state.lastCompaction = T
            state.initManagementUsedThisEpoch = true
            state.checkpointEpoch = 3
            const restoreRaw = c.restoreWithout ? storage.filter((m) => m.info.id !== c.restoreWithout) : storage
            const { fresh, reset } = await restoreAndProcess(state, logger, storage, restoreRaw)
            assert.equal(reset, c.expectReset)
            assert.equal(fresh.initManagementUsedThisEpoch, !c.expectReset, "only counters and latches are at stake")
        })
    }

    it("T11e: an older writer's sweep after a new compaction (binding on the summary, old floor, after-part marks) resets", async () => {
        const sid = newSessionId("t11e")
        const t = compactedTranscript(sid, { post: false })
        const logger = makeLogger()
        const state = liveState(sid)
        establishExactAcceptedReading(state, t.S, A)
        state.outputAuthority.legacyCompressedMessageIds = ["a1"]
        addRevision(state, "c-tail", { representation: { kind: "prune" }, commit: { kind: "after-part", messageId: "S", partId: "S-text" }, source: "sweep" })
        const { fresh, reset } = await restoreAndProcess(state, logger, t.storage)
        assert.equal(reset, true, "the pre vote wins over the sweep's own post marks")
        assert.deepEqual(fresh.outputAuthority.legacyCompressedMessageIds, [])
        assert.equal(revisionCount(fresh), 0)
    })

    it("T11h (residual d): the same mixed sidecar is kept, stale, through the filterCompacted view", async () => {
        const sid = newSessionId("t11h")
        const t = compactedTranscript(sid, { post: false })
        const logger = makeLogger()
        const state = liveState(sid)
        establishExactAcceptedReading(state, t.S, A)
        state.outputAuthority.legacyCompressedMessageIds = ["a1"]
        addRevision(state, "c-tail", { representation: { kind: "prune" }, commit: { kind: "after-part", messageId: "S", partId: "S-text" }, source: "sweep" })
        const view = filteredView(t.storage, t.U, t.S, 100)
        const { fresh, reset } = await restoreAndProcess(state, logger, t.storage, view)
        assert.equal(reset, false, "documented restore-view boundary: the hidden floor message cannot vote")
        assert.deepEqual(fresh.outputAuthority.legacyCompressedMessageIds, ["a1"])
    })

    it("T11f: timeless entries vote by hidden history; one naming only the retained tail leaves the binding to decide", async () => {
        for (const [floor, expectReset] of [["a1", true], ["a2", false]] as const) {
            const sid = newSessionId("t11f")
            const t = compactedTranscript(sid)
            const logger = makeLogger()
            const state = liveState(sid)
            establishExactAcceptedReading(state, t.a3, A)
            state.lastCompaction = T
            state.outputAuthority.legacyCompressedMessageIds = [floor]
            const { reset } = await restoreAndProcess(state, logger, t.storage)
            assert.equal(reset, expectReset, `floor ${floor}`)
        }
    })

    it("a restore with no completed compaction seeds 0 and logs nothing about compaction", async () => {
        const sid = newSessionId("none")
        const t = compactedTranscript(sid)
        const raw = t.storage.slice(0, 4)
        const logger = makeLogger()
        const state = liveState(sid)
        establishExactAcceptedReading(state, t.a2, A)
        const fresh = await saveAndRestore(state, logger, raw)
        assert.equal(fresh.lastCompaction, 0)
    })
})
