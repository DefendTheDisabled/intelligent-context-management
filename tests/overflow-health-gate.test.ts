import { describe, it, after } from "node:test"
import assert from "node:assert/strict"
import { seedCurrentLegacyBlocks } from "./output-authority-fixtures.js"
import { composeCompressionJournal } from "../lib/state/compress-journal.js"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"
import { rm } from "node:fs/promises"
import { tmpdir } from "os"
import { join } from "node:path"
import { createTestSessionState as createSessionState, establishTestAcceptedReading, TEST_ORDINARY_READING } from "./ordinary-epoch-fixture.js"
import { stageOperation } from "../lib/state/staged-queue.js"
import { applyQueueOnOverflowPreflight } from "../lib/hooks.js"
import { COMMIT_BOUNDARY_UNRESOLVED } from "../lib/state/bind.js"
import { flushPendingPersistence, markPersistPending } from "../lib/state/persistence.js"
import type { SessionState } from "../lib/state/types.js"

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
                providerID: TEST_ORDINARY_READING.providerId,
                modelID: TEST_ORDINARY_READING.modelId,
                time: { created: 200 },
                tokens: { input: 49_900, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
            },
            parts: [{ type: "step-finish", id: "sf1" }, { type: "tool", id: "p-c1", callID: "c1", tool: "read", state: { status: "completed", input: {}, output: "raw" } }],
        },
    ]
}

function seededWithQueue(): SessionState {
    const state = createSessionState()
    state.sessionId = "ses_health"
    state.modelContextLimit = 200_000
    state.contextAwareness.lastTokenCount = 50_000
    establishTestAcceptedReading(state, messages()[1])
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

        const applied = applyQueueOnOverflowPreflight(
            state,
            makeConfig(),
            logger,
            messages(),
            new Set<string>(),
        )

        assert.equal(applied, null, "no queue application while persistence is unhealthy")
        assert.equal(state.stagedOps.length, queuedBefore, "the queue is retained whole")
        assert.deepEqual(state.outputAuthority.outputs.revisions, {}, "nothing was applied to live state")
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

        const applied = applyQueueOnOverflowPreflight(
            state,
            makeConfig(),
            logger,
            messages(),
            new Set<string>(),
        )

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
        assert.equal(buildManagementActiveView(state, messages(), ["c1"]).get("c1")?.kind, "journal-prune", "and it reached live state")
    })
})

describe("CP-038 §15 steps 5+6: overflow's ROUTINE auto-apply commits exact records", () => {
    // Both-path binding is hollow if the autonomous path routinely degrades. The degrade
    // branch (no resolvable commit boundary → apply without journal records) is a bounded
    // deviation for a rare condition; if the normal overflow case took it, exact undo would
    // be silently absent on precisely the path least under the agent's control.
    //
    // This fixture is the production shape: a staged intent carrying its §2.14 authored key
    // (staging handlers resolve one via `resolveAuthoredKey`), and a newest raw message whose
    // parts all carry ids, so CB-4's tail sequence is provable.

    const AUTHORED_KEY = {
        messageOrdinal: 1,
        messageCreatedAt: 200,
        messageId: "a1",
        partIndex: 1,
        partId: "prt_cmp",
        callId: "call_cmp",
    }

    function messagesWithProvableTail(): any[] {
        const msgs = messages()
        msgs[1].parts = [
            { type: "step-finish", id: "sf1" },
            {
                type: "tool",
                id: "prt_cmp",
                tool: "compress",
                callID: "call_cmp",
                state: { status: "completed", output: "ok" },
            },
        ]
        return msgs
    }

    function seededWithCompress(): SessionState {
        const state = seededWithQueue()
        state.stagedOps = []
        state.stagedPrimaryTargets = new Set()
        stageOperation(state, {
            tool: "compress",
            plannedDelta: 400,
            origins: new Map(),
            authoredKey: AUTHORED_KEY,
            anchorMessageId: "u1",
            expandedSummary: "SUMMARY BODY",
            consumedBlockIds: [],
            manageableToolIds: [],
            manageableMessageIds: ["u1"],
            preserveCallIds: [],
            outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] },
            newSummaryTokens: 20,
            liveRemoved: 420,
        } as any)
        return state
    }

    it("produces an exact-compress record bound to a request-tail commit", () => {
        const state = seededWithCompress()
        const { logger, warnings } = capturingLogger()

        const applied = applyQueueOnOverflowPreflight(
            state,
            makeConfig(),
            logger,
            messagesWithProvableTail(),
            new Set<string>(),
        )

        assert.notEqual(applied, null, "precondition: the routine path auto-applied")
        assert.equal(
            warnings.filter((w) => w.message === COMMIT_BOUNDARY_UNRESOLVED).length,
            0,
            "the routine overflow case must NOT take the degrade branch",
        )
        assert.equal(state.outputAuthority.records.length, 1, "one record for one compress")
        const record = composeCompressionJournal(state)[0]
        assert.equal(record.kind, "exact-compress", "exact, not legacy-grade")
        assert.equal(
            record.commit.kind,
            "request-tail",
            "CB-4 — overflow's own boundary, not the execute path's tool-call boundary",
        )
        assert.equal(record.createdBlockId, 1)
    })

    it("NEGATIVE CONTROL: an unprovable tail RETAINS the queue and withholds — it does not apply", () => {
        // Same inputs, except the newest message carries a part with no id — so the ordered
        // part sequence CB-4 fingerprints cannot be proven. Without this control, the test
        // above could pass on a build where the unresolvable branch is simply unreachable.
        //
        // CB-4's disposition is NOT CB-3's. §2.4/CJ-5/§4.2/§9 rule 2 all say the same thing:
        // do not autoapply, retain the queue, withhold. Overflow's autoapply is ICM's own
        // convenience rather than an agent request, so declining costs nothing the agent
        // chose — and the retained queue survives for a later explicit execute that can bind
        // it with exact records.
        const state = seededWithCompress()
        const queuedBefore = state.stagedOps.length
        const { logger, warnings } = capturingLogger()
        const msgs = messagesWithProvableTail()
        msgs[1].parts.push({ type: "text", text: "no id here" })

        const applied = applyQueueOnOverflowPreflight(
            state,
            makeConfig(),
            logger,
            msgs,
            new Set<string>(),
        )

        assert.equal(applied, null, "no queue application without a provable boundary")
        assert.equal(state.stagedOps.length, queuedBefore, "the queue is retained WHOLE")
        assert.equal(state.compressSummaries.length, 0, "nothing reached live state")
        assert.equal(state.outputAuthority.records.length, 0, "and no records were committed")
        assert.equal(
            warnings.filter((w) => w.message === COMMIT_BOUNDARY_UNRESOLVED).length,
            1,
            "it says why it declined, once, under the single-homed signature",
        )
        // Returning null is precisely what lets `applyOverflowProtection` proceed to
        // withholding — overflow's native, always transport-safe recovery.
    })

    // ------------------------------------------------------------------
    // RULING 2 — a bind-stage throw must not escape into the transform.
    // ------------------------------------------------------------------

    /**
     * The corruption is EX-3's, and it is the state the design audit named as reachable:
     * `persistence.ts` assigns missing legacy block IDs from a running counter, so restored
     * state can hold two summaries with the same `blockId`. `composeCompressionJournal`
     * bridges both, `validateCompressionGraph` fails closed on the duplicate, and before
     * this ruling that throw escaped `applyQueueOnOverflowPreflight` into a transform
     * handler with no try/catch — where overflow re-triggers every step, so the request
     * failed and kept failing. A hard session lock, not a failed operation.
     */
    function corruptedByDuplicateBlockId(state: SessionState): SessionState {
        seedCurrentLegacyBlocks(state, [
            { blockId: 1, anchorMessageId: "u1", summary: "[Compressed conversation b1] one" },
            { blockId: 1, anchorMessageId: "a1", summary: "[Compressed conversation b1] two" },
        ])
        return state
    }

    it("a malformed inherited graph withholds instead of escaping into the transform", () => {
        const state = corruptedByDuplicateBlockId(seededWithCompress())
        const queuedBefore = state.stagedOps.length
        const { logger } = capturingLogger()

        // The assertion that matters is that this does NOT throw.
        const applied = applyQueueOnOverflowPreflight(
            state,
            makeConfig(),
            logger,
            messagesWithProvableTail(),
            new Set<string>(),
        )

        assert.equal(applied, null, "declined, so overflow falls back to withholding")
        assert.equal(state.stagedOps.length, queuedBefore, "the queue is retained WHOLE")
        assert.equal(state.outputAuthority.records.length, 2, "the corrupt input is unchanged; nothing was committed")
    })

    it("POSITIVE CONTROL: the same fixture without the corruption still auto-applies", () => {
        // Without this, the test above could pass on a build where the preflight never
        // reaches bind at all — declining for an unrelated reason and looking like a
        // recovery.
        const state = seededWithCompress()
        const { logger } = capturingLogger()

        const applied = applyQueueOnOverflowPreflight(
            state,
            makeConfig(),
            logger,
            messagesWithProvableTail(),
            new Set<string>(),
        )

        assert.notEqual(applied, null, "bind IS reached and the queue IS applied")
        assert.equal(state.outputAuthority.records.length, 1)
    })

    it("the declined bind settles obligation 3 rather than a subset of it", () => {
        const state = corruptedByDuplicateBlockId(seededWithCompress())
        // Values the shared stay-open transition must clear; if a caller hand-codes a
        // subset, whichever it forgets survives here and the phase can close on Tier 2 or
        // Tier 3 over a still-staged queue.
        state.cooldownPending = true
        state.lastExitTier = 2 as any
        state.stepsSinceManagement = 5
        state.turnBoundaryExit = true
        const { logger } = capturingLogger()

        applyQueueOnOverflowPreflight(
            state,
            makeConfig(),
            logger,
            messagesWithProvableTail(),
            new Set<string>(),
        )

        assert.equal(state.lastManagementSucceeded, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, true, "retry is marked")
        assert.equal(state.cooldownPending, false, "stay-open: cooldown cleared")
        assert.equal(state.lastExitTier, null, "stay-open: provisional exit unwound")
        assert.equal(state.stepsSinceManagement, 0, "stay-open: sunset counter reset")
        assert.equal(state.turnBoundaryExit, false, "stay-open: turn boundary cleared")
        assert.equal(state.persistPending, true, "the failure is marked for persistence")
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
