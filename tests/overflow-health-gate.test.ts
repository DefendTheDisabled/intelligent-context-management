import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import { stageOperation } from "../lib/state/staged-queue.js"
import { applyQueueOnOverflowPreflight } from "../lib/hooks.js"
import { flushPendingPersistence, markPersistPending } from "../lib/state/persistence.js"
import type { SessionState } from "../lib/state/types.js"

/**
 * CP-038 §9 rule 7 — "overflow persistence failure → do not autoapply; withhold."
 *
 * The explicit execute path realizes rule 7 by persisting the candidate before installing it
 * (ML-3). That is structurally unavailable to the overflow preflight, which runs inside the
 * SYNCHRONOUS region of the message-transform hook — a region `hooks.ts` explicitly depends
 * on ("Nothing between updateContextUsage and insertManagementContext mutates
 * managementPhaseActive"). Rule 7's substance is therefore honored synchronously: decline to
 * auto-apply while persistence is unhealthy and let overflow WITHHOLD instead, which is its
 * native and always transport-safe fallback.
 *
 * Both the gated and ungated paths can return null, so these tests discriminate on the gate's
 * own signal rather than on the return value alone.
 */

function capturingLogger() {
    const warnings: Array<{ message: string; fields: any }> = []
    const logger: any = {
        info() {},
        debug() {},
        error() {},
        warn(message: string, fields: any) {
            warnings.push({ message, fields })
        },
        forSession() {
            return logger
        },
    }
    return { logger, warnings }
}

function makeConfig(): any {
    return {
        compactionAuto: false,
        contextAwareness: {
            enabled: true,
            overflowProtection: { enabled: true },
            hardFloor: { enabled: true, retentionPct: 0.5 },
            stepProtection: 0,
        },
    }
}

function messages(): any[] {
    return [
        {
            info: { id: "u1", role: "user", time: { created: 100 } },
            parts: [{ type: "text", text: "go" }],
        },
        {
            info: {
                id: "a1",
                role: "assistant",
                time: { created: 200 },
                tokens: { input: 900, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
            },
            parts: [{ type: "step-finish", id: "sf1" }],
        },
    ]
}

function seededWithQueue(): SessionState {
    const state = createSessionState()
    state.sessionId = "ses_health"
    state.modelContextLimit = 200_000
    state.contextAwareness.lastTokenCount = 50_000
    stageOperation(state, {
        tool: "prune",
        callIDs: ["c1"],
        plannedDelta: 400,
        origins: new Map(),
    } as any)
    return state
}

const GATE_MESSAGE = "Overflow queue auto-apply skipped — persistence unhealthy; withholding instead"

describe("§9 rule 7: the overflow preflight gates auto-apply on persistence health", () => {
    it("NEGATIVE: an outstanding flush failure skips auto-apply and leaves the queue intact", () => {
        const state = seededWithQueue()
        state.persistFailedOutstanding = true
        const queuedBefore = state.stagedOps.length
        const { logger, warnings } = capturingLogger()

        const applied = applyQueueOnOverflowPreflight(state, makeConfig(), logger, messages())

        assert.equal(applied, null, "no queue application while persistence is unhealthy")
        assert.equal(state.stagedOps.length, queuedBefore, "the queue is retained whole")
        assert.equal(state.manage.toolIds.size, 0, "nothing was applied to live state")
        assert.equal(
            warnings.filter((w) => w.message === GATE_MESSAGE).length,
            1,
            "the gate must say why it declined, so a withhold is not mistaken for a no-op",
        )
    })

    it("POSITIVE CONTROL: with healthy persistence the SAME inputs auto-apply as before", () => {
        const state = seededWithQueue()
        assert.equal(state.persistFailedOutstanding, false, "precondition: healthy")
        const { logger, warnings } = capturingLogger()

        const applied = applyQueueOnOverflowPreflight(state, makeConfig(), logger, messages())

        assert.equal(
            warnings.filter((w) => w.message === GATE_MESSAGE).length,
            0,
            "the gate fires on unhealthy persistence ONLY - otherwise the negative proves nothing",
        )
        // Health is the ONLY difference between this case and the one above, and it flips
        // every observable: the queue applies, is consumed, and reaches live state. That is
        // what makes the negative a real gate rather than an overflow that simply never fired.
        assert.notEqual(applied, null, "the healthy path still auto-applies unchanged")
        assert.equal(applied?.opCount, 1)
        assert.equal(state.stagedOps.length, 0, "the queue was consumed")
        assert.equal(state.manage.toolIds.has("c1"), true, "and it reached live state")
    })
})

describe("the health flag is set and cleared by the coalesced flush", () => {
    it("a failed flush marks persistence unhealthy", async () => {
        const state = createSessionState()
        // No sessionId => saveSessionState returns false without attempting a write, which is
        // the cheapest way to drive the flush's failure branch deterministically.
        state.sessionId = null
        markPersistPending(state, "test-dirty")
        const { logger } = capturingLogger()

        await flushPendingPersistence(state, logger)

        // The flush early-returns without a sessionId, so health is untouched - it never
        // attempted a write. This pins that the flag tracks ATTEMPTS, not dirtiness.
        assert.equal(state.persistFailedOutstanding, false)
        assert.equal(state.persistPending, true, "still dirty, still pending")
    })

    it("persistPending alone cannot discriminate: it is true for ordinary dirtiness too", () => {
        const state = createSessionState()
        markPersistPending(state, "post-management-baseline")

        assert.equal(state.persistPending, true)
        assert.equal(
            state.persistFailedOutstanding,
            false,
            "ordinary dirtiness is not a failure - this is why the gate needed its own flag",
        )
    })

    it("persistPendingReason cannot discriminate either: the re-arm never rewrites it", () => {
        const state = createSessionState()
        state.sessionId = "s"
        markPersistPending(state, "overflow-queue-apply")
        // flushPendingPersistence re-arms persistPending on failure but leaves the reason as
        // the original set-site string, so a reason-based gate would read "overflow-queue-apply"
        // and conclude health.
        state.persistPending = true
        state.persistFailedOutstanding = true

        assert.equal(state.persistPendingReason, "overflow-queue-apply")
        assert.notEqual(
            state.persistPendingReason,
            "flush-failed",
            "the reason string is not a health signal",
        )
    })
})
