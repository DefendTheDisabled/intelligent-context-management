import { describe, it, beforeEach } from "node:test"
import assert from "node:assert/strict"

import {
    LaneInstallError,
    LanePoisonedError,
    LaneReentrancyError,
    __resetLanesForTests,
    isLaneHeld,
    runDurableMutation,
    runExclusive,
    runLocalMutation,
} from "../lib/state/mutation-lane.js"

beforeEach(() => __resetLanesForTests())

const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms))

// ================================================================
// The bounded live test (DD-61's discriminating interleaving)
//
// Claim under test, at 0.75 confidence before this fixture existed:
//   one assistant message carrying `execute-management` AND
//   `Bash("icm-cmd promote …")`; promote is not queue-gated, runs to completion
//   inside the persist window, and the reference-swap install then erases it —
//   after the agent was told the promotion succeeded.
//
// Reproduced here at the real mechanism shape rather than in a live session:
// a whole-object SessionState reference swap into the sessions Map (ML-3's
// install), a persist `await` that the mutation spans (persistence.ts has no
// synchronous write path), and a promote that mutates live state and reports
// success. The negative control runs the SAME prepare/persist/install shape
// with the exclusive section removed and must produce the OPPOSITE result;
// silence from one arm alone would not discriminate.
// ================================================================

interface FakeSessionState {
    sessionId: string
    promotedCallIds: Set<string>
    stagedOps: string[]
    cliManagementOccurredLastStep: boolean
}

function freshState(sessionId: string): FakeSessionState {
    return {
        sessionId,
        promotedCallIds: new Set(),
        stagedOps: ["prune:c1"],
        cliManagementOccurredLastStep: false,
    }
}

/** ML-3's install: ONE whole-object live-state reference swap. */
function installSwap(sessions: Map<string, FakeSessionState>, candidate: FakeSessionState): void {
    sessions.set(candidate.sessionId, candidate)
}

/**
 * The candidate `execute-management` builds: derived from live state as read at prepare
 * time, with the queue applied and cleared. Critically it is a SEPARATE object — which is
 * why a grant added to the live object after this point is not in it.
 */
function prepareExecuteCandidate(live: FakeSessionState): FakeSessionState {
    return {
        sessionId: live.sessionId,
        promotedCallIds: new Set(live.promotedCallIds),
        stagedOps: [],
        cliManagementOccurredLastStep: live.cliManagementOccurredLastStep,
    }
}

/** What `icm-cmd promote` does: grant on LIVE state, then report success to the agent. */
function applyPromote(sessions: Map<string, FakeSessionState>, sessionId: string, callId: string): string {
    const live = sessions.get(sessionId)!
    live.promotedCallIds.add(callId)
    live.cliManagementOccurredLastStep = true
    return `Promoted 1 item.`
}

describe("bounded live test — execute-management vs concurrent icm-cmd promote", () => {
    it("NEGATIVE CONTROL: persist-before-install WITHOUT the exclusive section erases the grant", async () => {
        const sessions = new Map([["s1", freshState("s1")]])
        let persistReleased!: () => void
        const persistGate = new Promise<void>((r) => (persistReleased = r))

        // Same prepare -> persist -> install shape as runDurableMutation, minus exclusion.
        const execute = (async () => {
            const candidate = prepareExecuteCandidate(sessions.get("s1")!)
            await persistGate // the persist `await` the mutation now spans
            installSwap(sessions, candidate)
        })()

        // The agent's promote lands inside the persist window and reports success.
        await tick()
        const promoteResult = applyPromote(sessions, "s1", "toolu_abc")
        assert.match(promoteResult, /Promoted 1 item/)
        assert.equal(sessions.get("s1")!.promotedCallIds.has("toolu_abc"), true)

        persistReleased()
        await execute

        assert.equal(
            sessions.get("s1")!.promotedCallIds.has("toolu_abc"),
            false,
            "without the exclusive section the install must erase the grant — this is the defect",
        )
        assert.equal(
            sessions.get("s1")!.cliManagementOccurredLastStep,
            false,
            "the promote's step latch is erased wholesale along with the grant",
        )
    })

    it("WITH the exclusive section the grant survives the install", async () => {
        const sessions = new Map([["s1", freshState("s1")]])
        let persistReleased!: () => void
        const persistGate = new Promise<void>((r) => (persistReleased = r))

        const execute = runDurableMutation<FakeSessionState, void>("s1", {
            prepare: () => prepareExecuteCandidate(sessions.get("s1")!),
            persist: async () => {
                await persistGate
            },
            install: (candidate) => installSwap(sessions, candidate),
        })

        // Promote now takes the same lane, so it cannot land inside the persist window.
        await tick()
        const promote = runLocalMutation("s1", () => applyPromote(sessions, "s1", "toolu_abc"))

        persistReleased()
        await execute
        const promoteResult = await promote

        assert.match(promoteResult, /Promoted 1 item/)
        assert.equal(
            sessions.get("s1")!.promotedCallIds.has("toolu_abc"),
            true,
            "the grant the agent was told succeeded must still be present after the install",
        )
        assert.equal(sessions.get("s1")!.cliManagementOccurredLastStep, true)
        assert.deepEqual(sessions.get("s1")!.stagedOps, [], "the execute's own effect is also present")
    })

    it("ordering is preserved in the other direction too: a promote already holding the lane completes first", async () => {
        const sessions = new Map([["s1", freshState("s1")]])
        const order: string[] = []

        const promote = runLocalMutation("s1", async () => {
            await tick(5)
            applyPromote(sessions, "s1", "toolu_first")
            order.push("promote")
        })
        const execute = runDurableMutation<FakeSessionState, void>("s1", {
            prepare: () => prepareExecuteCandidate(sessions.get("s1")!),
            persist: async () => tick(1),
            install: (c) => {
                installSwap(sessions, c)
                order.push("execute")
            },
        })

        await Promise.all([promote, execute])
        assert.deepEqual(order, ["promote", "execute"])
        assert.equal(
            sessions.get("s1")!.promotedCallIds.has("toolu_first"),
            true,
            "the execute's candidate was prepared AFTER the promote, so it carries the grant",
        )
    })
})

// ================================================================
// ML-3 fail-closed
// ================================================================
describe("persist-before-install is fail-closed", () => {
    it("a persistence failure installs nothing and leaves live state untouched", async () => {
        const sessions = new Map([["s1", freshState("s1")]])
        const before = sessions.get("s1")!

        await assert.rejects(
            runDurableMutation<FakeSessionState, void>("s1", {
                prepare: () => prepareExecuteCandidate(before),
                persist: async () => {
                    throw new Error("ENOSPC")
                },
                install: (c) => installSwap(sessions, c),
            }),
            /ENOSPC/,
        )

        assert.equal(sessions.get("s1"), before, "live state must be the same object")
        assert.deepEqual(sessions.get("s1")!.stagedOps, ["prune:c1"], "the queue must be unchanged")
    })

    it("prepare runs BEFORE persist, so fallible work cannot remain after the write", async () => {
        const order: string[] = []
        await assert.rejects(
            runDurableMutation<number, void>("s1", {
                prepare: () => {
                    order.push("prepare")
                    throw new Error("candidate invalid")
                },
                persist: async () => {
                    order.push("persist")
                },
                install: () => order.push("install"),
            }),
            /candidate invalid/,
        )
        assert.deepEqual(order, ["prepare"], "persist must not run when the candidate is invalid")
    })

    it("an install throw tombstones the lane rather than continuing on stale state (F-79)", async () => {
        await assert.rejects(
            runDurableMutation<number, void>("s1", {
                prepare: () => 1,
                persist: async () => {},
                install: () => {
                    throw new Error("swap blew up")
                },
            }),
            LaneInstallError,
        )
        await assert.rejects(runLocalMutation("s1", () => 1), LanePoisonedError)
        // v1 then cleared the tombstone (`clearLanePoison`) and showed the lane usable again; that
        // recovery left with v1's transform reload, and 3.x has none (necessity recheck N4).
    })

    it("a failed mutation does not poison later callers' wait on the chain", async () => {
        await assert.rejects(runLocalMutation("s1", () => Promise.reject(new Error("boom"))), /boom/)
        assert.equal(await runLocalMutation("s1", () => "ok"), "ok")
    })
})

// ================================================================
// ML-7 exclusion and re-entry
// ================================================================
describe("exclusion", () => {
    it("serializes mutations on one session — no interleaving", async () => {
        const trace: string[] = []
        const mk = (tag: string, delay: number) =>
            runLocalMutation("s1", async () => {
                trace.push(`${tag}:enter`)
                await tick(delay)
                trace.push(`${tag}:exit`)
            })

        await Promise.all([mk("a", 6), mk("b", 1), mk("c", 0)])
        assert.deepEqual(trace, ["a:enter", "a:exit", "b:enter", "b:exit", "c:enter", "c:exit"])
    })

    it("different sessions do not block each other", async () => {
        const trace: string[] = []
        let releaseA!: () => void
        const gateA = new Promise<void>((r) => (releaseA = r))

        const a = runLocalMutation("s1", async () => {
            trace.push("a:enter")
            await gateA
            trace.push("a:exit")
        })
        const b = runLocalMutation("s2", async () => {
            trace.push("b:enter")
            trace.push("b:exit")
        })

        await b
        assert.deepEqual(trace, ["a:enter", "b:enter", "b:exit"], "s2 ran while s1 was held")
        releaseA()
        await a
    })

    it("ML-7: re-entering the same lane is REFUSED, not deadlocked", async () => {
        await assert.rejects(
            runLocalMutation("s1", async () => {
                // Awaiting this would need the lane the caller is holding.
                return runLocalMutation("s1", () => "inner")
            }),
            LaneReentrancyError,
        )
        // The outer failure must not leave the lane stuck.
        assert.equal(await runLocalMutation("s1", () => "after"), "after")
    })

    it("a nested mutation on a DIFFERENT session is allowed", async () => {
        const result = await runLocalMutation("s1", async () => runLocalMutation("s2", () => "inner"))
        assert.equal(result, "inner")
    })

    it("isLaneHeld reports the held set for the current execution only", async () => {
        assert.equal(isLaneHeld("s1"), false)
        await runLocalMutation("s1", () => {
            assert.equal(isLaneHeld("s1"), true)
            assert.equal(isLaneHeld("s2"), false)
        })
        assert.equal(isLaneHeld("s1"), false)
    })

    it("runExclusive returns the callback's value and propagates its rejection", async () => {
        assert.equal(await runExclusive("s1", () => 7), 7)
        await assert.rejects(runExclusive("s1", () => Promise.reject(new Error("nope"))), /nope/)
    })
})
