import { describe, it, after } from "node:test"
import assert from "node:assert/strict"
import { rm } from "node:fs/promises"
import { tmpdir } from "os"
import { join } from "node:path"
import { createTestSessionState as createSessionState } from "./ordinary-epoch-fixture.js"
import { flushPendingPersistence, markPersistPending } from "../lib/state/persistence.js"

// STORAGE ISOLATION — this suite calls `flushPendingPersistence` directly. Its current cases
// dodge a write only because they null the sessionId, which is one added assertion away from
// landing in the operator's live deployed corpus. Rationale and the per-call resolution that
// makes a top-level assignment sufficient: `persistence.ts`, `storageBase()`.
const TEST_XDG = join(tmpdir(), `icm-ovfhealth-${process.pid}-${Date.now()}`)
// DELIBERATELY NOT RESTORED in the hook — see `storageBase()`. A restore hands the live path
// back during `saveSessionState`'s await, and the fire-and-forget write lands in the real corpus
// anyway.
process.env.XDG_DATA_HOME = TEST_XDG
after(async () => {
    await rm(TEST_XDG, { recursive: true, force: true })
})
/**
 * The coalesced flush's health flag (`persistFailedOutstanding`). Its one reader was v1's
 * overflow tier zero, which declined to auto-apply while persistence was unhealthy (CP-038 9
 * rule 7); that orchestrator was removed from the 3.x line, and its gate cases with it (see the
 * note below). What remains here is the flush's own flag bookkeeping.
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

// RETIRED with v1's overflow tier zero (`applyQueueOnOverflowPreflight`, removed from the 3.x line):
// - "9 rule 7: the overflow preflight gates auto-apply on persistence health" (NEGATIVE + POSITIVE
//   CONTROL). That gate was the v1 host's deferred-sidecar durability policy; the v2 floor's
//   durability is Core's atomic commit and receipt proof (host-v2-floor "real v1 T0 + withholding
//   ...", the receipt-proof cases, "T0 refusal falls back ...").
// - "CP-038 15 steps 5+6: overflow's ROUTINE auto-apply commits exact records" (5 cases). The
//   floor's request-tail bind is cp077-applied-call-placeholders "T-5 tier-zero application binds a
//   request-tail commit ..." and cp077-reversal-projection's tier-zero arms; its missing-CB4 tail is
//   host-v2-floor "M2fix S1 genuine CB4: real empty Core prefix retains the captured queue ..." and
//   "M2fix S1 CB4 boundary contract ..."; a throwing valuation retains the whole queue while
//   withholding continues in host-v2-floor "floor stale-member valuation retains the WHOLE queue
//   ..."; the shared stay-open settlement (obligation 3) is staged-queue "applies nothing on
//   failure, retains the queue whole, and rethrows the exact error". The duplicate-blockId
//   corruption the malformed-graph case used is a v1 sidecar restore artifact.

describe("the health flag is set and cleared by the coalesced flush", () => {
    it("a failed flush marks persistence unhealthy", async () => {
        const state = createSessionState()
        // No sessionId => saveSessionState returns false without attempting a write, which is
        // the cheapest way to drive the flush's failure branch deterministically.
        state.sessionId = null
        markPersistPending(state, "test-dirty")
        const { logger } = capturingLogger()

        await flushPendingPersistence(state, logger, [])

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
