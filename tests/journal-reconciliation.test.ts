import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import { ensureEnrolledContextAwarenessPolicy } from "../lib/config.js"
import { computeReconciliation } from "../lib/messages/sync.js"
import { computeJournalReconciliation } from "../lib/messages/journal-reconciliation.js"
import {
    collectMessageContents,
    estimateTokensBatch,
    resolveOverflowTokenCounter,
} from "../lib/token-utils.js"
import { legacyOmitFloor } from "../lib/state/compress-journal.js"

/**
 * CP-038 §2.8 PA-1 + §9.4 — the pre-accounting JOURNAL reconciliation.
 *
 * The audit closure this file answers, verbatim: *"cleanup selecting a larger predecessor
 * must produce nonempty `selectedRevisionChanges` and positive `growthCharge`; unchanged
 * survival must produce neither."* Every positive below is therefore paired with the
 * negative control that would also pass a test asserting only zeros.
 */

// --- fixtures ---------------------------------------------------------------

const cfg = (): any => ({
    contextAwareness: {
        enabled: true,
        mode: "optimize",
        modeAutoThreshold: 400_000,
        thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
        accumulationInterval: { cyclic: 0, optimize: 150_000 },
        assessmentStepLimit: 3,
        hardFloor: { enabled: false, retentionPct: 0.5 },
        sunsetSteps: 6,
    },
})

function makeState(): any {
    const state = createSessionState() as any
    state.agentName = "test-agent"
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.contextAwareness.activated = true
    state.resolvedMode = "optimize"
    ensureEnrolledContextAwarenessPolicy(state, cfg().contextAwareness, () => {})
    return state
}

/** o200k — the counter a GPT-family session resolves (§8.3). */
const gptCounter = resolveOverflowTokenCounter({ modelId: "gpt-5.6" })

/** Large enough that a prune to the stub is a genuine shrink — see TINY_OUTPUT below. */
const RAW_OUTPUT = "line of ordinary tool output that a prune would remove\n".repeat(12)
/** Smaller than the prune stub, so pruning it GROWS the rendered body. */
const TINY_OUTPUT = "ok"
const SMALL_TEXT = "a terse distillation"
const LONG_TEXT =
    "A distillation LONGER than the output it replaced. Unusual, but legal, and exactly the " +
    "output-journal growth case: the matrix permits a re-distill on an ordinary completed " +
    "body, and nothing bounds the authored text by the length of what it replaces. ".repeat(20)
/**
 * Deliberately mixes prose with digit runs. Tokenizers split digits very differently, so
 * this body makes the overflow counter and the display estimator PROVABLY disagree — which
 * is what lets the C-4 currency test discriminate instead of passing on a collision.
 */
const RESTORED_BODY =
    "Restored conversation content a compression block had suppressed. 1234567890 9876543210 ".repeat(
        40,
    )

function toolPart(callID: string, output: string): any {
    return {
        id: `prt_${callID}`,
        type: "tool",
        callID,
        tool: "bash",
        state: { status: "completed", input: { command: "ls" }, output },
    }
}

/**
 * a1 (holds the managed tool c1) → a2 (THE READING, carries the tokens and a step-finish)
 * → a3 (holds the `execute-management` part every commit below binds to).
 *
 * a3 is the undo surface: dropping it is a cleanup that removes a commit boundary while
 * leaving the reading in place, which is the only shape a contiguous-branch cleanup can
 * produce.
 */
function conversation(opts: { withA3?: boolean; extra?: any[]; c1Output?: string } = {}): any[] {
    const msgs: any[] = [
        { info: { id: "u1", role: "user", time: { created: 500 } }, parts: [] },
        {
            info: { id: "a1", role: "assistant", time: { created: 1000 } },
            parts: [toolPart("c1", opts.c1Output ?? RAW_OUTPUT)],
        },
        ...(opts.extra ?? []),
        {
            info: {
                id: "a2",
                role: "assistant",
                time: { created: 2000 },
                tokens: { input: 400_000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
            },
            // The PA-3 shape: this message's OWN `execute-management` call precedes its
            // physical step-finish, while the usage it carries records the request that
            // was assembled before that call ran.
            parts: [
                {
                    id: "prt_exec2",
                    type: "tool",
                    callID: "exec2",
                    tool: "execute-management",
                    state: { status: "completed", input: {}, output: "applied" },
                },
                { id: "prt_sf_a2", type: "step-finish" },
            ],
        },
    ]
    if (opts.withA3 !== false) {
        msgs.push({
            info: { id: "a3", role: "assistant", time: { created: 3000 } },
            parts: [
                {
                    id: "prt_exec3",
                    type: "tool",
                    callID: "exec3",
                    tool: "execute-management",
                    state: { status: "completed", input: {}, output: "applied" },
                },
            ],
        })
    }
    return msgs
}

const CUTOFF = { messageId: "a2", partId: "prt_sf_a2" }

/** A commit bound to a1's tool part — BEFORE the reading, so `included-in-reading`. */
const commitInA1 = { kind: "tool-call", messageId: "a1", partId: "prt_c1", callId: "c1" } as any
/** A commit bound to the reading message itself — PA-3's same-assistant case. */
const commitInA2 = {
    kind: "tool-call",
    messageId: "a2",
    partId: "prt_exec2",
    callId: "exec2",
} as any
/** A commit bound to a3 — after the reading, and removable by dropping a3. */
const commitInA3 = {
    kind: "tool-call",
    messageId: "a3",
    partId: "prt_exec3",
    callId: "exec3",
} as any

function exactRecord(over: Record<string, any>): any {
    return {
        kind: "exact-compress",
        authoredKey: {
            messageOrdinal: 3,
            messageCreatedAt: 3000,
            messageId: "a3",
            partIndex: 0,
            partId: "prt_exec3",
            callId: "exec3",
        },
        selectedSourceMessageIds: [],
        removableMessageIds: [],
        omittedMessageIds: [],
        retainedMessageIds: [],
        marginallyNewlyOmittedMessageIds: [],
        inducedOutputIds: [],
        createdBlockId: 1,
        anchorMessageId: "a1",
        storedSummary: "[block b1] a summary",
        consumedBlocks: [],
        preserveEvidence: [],
        commit: commitInA3,
        originProof: { kind: "bound-candidate", originBoundFingerprint: "fp" },
        forkLineage: [],
        recordIntegrityFingerprint: "fp",
        ...over,
    }
}

function run(state: any, messages: any[], counter = gptCounter) {
    return computeJournalReconciliation({ state, messages, counter, cutoff: CUTOFF })
}

// ============================================================================
// 1. Output journal — `from` is what the reading saw, `to` is what renders next
// ============================================================================

describe("CP-038 PA-1 — output-revision selection against the reading", () => {
    it("NEGATIVE CONTROL: unchanged survival produces neither a change nor a charge", () => {
        const state = makeState()
        state.manage.revisions.c1 = [
            { representation: { kind: "extract-distill", text: LONG_TEXT }, commit: commitInA1 },
        ]

        const result = run(state, conversation())

        assert.deepEqual(result.changes, [])
        assert.equal(result.postReadingOutputGrowth, 0)
        assert.equal(result.compressionUndoGrowth, 0)
    })

    it("a post-reading revision LARGER than what the reading saw is reported and charged", () => {
        const state = makeState()
        state.manage.revisions.c1 = [
            { representation: { kind: "extract-distill", text: LONG_TEXT }, commit: commitInA3 },
        ]

        const result = run(state, conversation())

        assert.equal(result.changes.length, 1)
        assert.equal(result.changes[0].callID, "c1")
        assert.equal(result.changes[0].from, null, "the reading saw raw")
        assert.equal((result.changes[0].to as any).kind, "extract-distill")
        assert.equal(result.changes[0].relation, "post-reading")

        const expected = gptCounter.count(LONG_TEXT) - gptCounter.count(RAW_OUTPUT)
        assert.ok(expected > 0, "fixture must actually grow")
        assert.equal(result.postReadingOutputGrowth, expected)
    })

    it("PA-3: a commit inside the READING message classifies same-assistant-post-reading", () => {
        const state = makeState()
        state.manage.revisions.c1 = [
            { representation: { kind: "extract-distill", text: LONG_TEXT }, commit: commitInA2 },
        ]

        const result = run(state, conversation())

        assert.equal(result.changes.length, 1)
        assert.equal(result.changes[0].relation, "same-assistant-post-reading")
        assert.ok(
            result.postReadingOutputGrowth > 0,
            "the reading's own request predates its tool calls, so this growth is uncharged otherwise",
        )
    })

    it("a post-reading SHRINK is reported but never credited (§9.4 prefers overestimation)", () => {
        const state = makeState()
        state.manage.revisions.c1 = [{ representation: { kind: "prune" }, commit: commitInA3 }]

        const result = run(state, conversation())

        assert.equal(result.changes.length, 1, "the transition still reports the transition")
        assert.equal((result.changes[0].to as any).kind, "prune")
        assert.equal(result.postReadingOutputGrowth, 0, "shrinkage earns no negative charge")
    })

    it("a prune whose STUB exceeds a tiny output is growth, and is charged as growth", () => {
        // Found by this suite rather than reasoned about in advance: the removal stub is a
        // fixed ~48-character string, so pruning an output shorter than it makes the
        // rendered body BIGGER. Small in absolute terms, but it is real growth and the
        // charge is unit-driven rather than operation-driven — a rule that assumed "prune
        // always shrinks" would be wrong here, and silently.
        const state = makeState()
        state.manage.revisions.c1 = [{ representation: { kind: "prune" }, commit: commitInA3 }]

        const result = run(state, conversation({ c1Output: TINY_OUTPUT }))

        assert.ok(
            result.postReadingOutputGrowth > 0,
            "the stub is longer than the output it replaced",
        )
    })

    it("the newest INCLUDED revision is `from`, not the newest revision", () => {
        const state = makeState()
        state.manage.revisions.c1 = [
            { representation: { kind: "extract-distill", text: SMALL_TEXT }, commit: commitInA1 },
            { representation: { kind: "extract-distill", text: LONG_TEXT }, commit: commitInA3 },
        ]

        const result = run(state, conversation())

        assert.equal(result.changes.length, 1)
        assert.equal(
            (result.changes[0].from as any).text,
            SMALL_TEXT,
            "the reading was denominated against the a1 revision",
        )
        assert.equal((result.changes[0].to as any).text, LONG_TEXT)
    })
})

// ============================================================================
// 2. Compression journal — the skip IS the undo (CJ-1), valued read-only
// ============================================================================

describe("CP-038 PA-1 — compression-undo growth from a read-only survival pass", () => {
    it("NEGATIVE CONTROL: every commit surviving charges nothing", () => {
        const state = makeState()
        state.compressJournal = [exactRecord({ omittedMessageIds: ["old1"] })]

        const result = run(
            state,
            conversation({
                extra: [
                    {
                        info: { id: "old1", role: "assistant", time: { created: 800 } },
                        parts: [{ id: "prt_old1", type: "text", text: RESTORED_BODY }],
                    },
                ],
            }),
        )

        assert.equal(result.compressionUndoGrowth, 0)
    })

    it("a commit removed by cleanup charges the source its skip restores", () => {
        const state = makeState()
        state.compressJournal = [exactRecord({ omittedMessageIds: ["old1"] })]
        const restored = {
            info: { id: "old1", role: "assistant", time: { created: 800 } },
            parts: [{ id: "prt_old1", type: "text", text: RESTORED_BODY }],
        }

        const result = run(state, conversation({ withA3: false, extra: [restored] }))

        assert.equal(
            result.compressionUndoGrowth,
            gptCounter.countBatch(collectMessageContents(restored as any)),
        )
        assert.ok(result.compressionUndoGrowth > 0)
    })

    it("PRODUCTION SHAPE: the flat floor holds the source, so valuation and render agree at zero", () => {
        // The test above is the fixture the delta re-audit called false-shaped, and it is:
        // it installs `compressJournal` alone, while `installQueueApplication` ALWAYS also
        // writes each commit's omissions to `manage.messageIds`. This pins what production
        // actually does, so the pair reads as one truth rather than one truth and one wish.
        const state = makeState()
        state.compressJournal = [exactRecord({ omittedMessageIds: ["old1"] })]
        state.manage.messageIds.add("old1") // ← the write production always performs
        const restored = {
            info: { id: "old1", role: "assistant", time: { created: 800 } },
            parts: [{ id: "prt_old1", type: "text", text: RESTORED_BODY }],
        }

        const result = run(state, conversation({ withA3: false, extra: [restored] }))

        // Zero, and NOT a missing charge. `legacyOmitFloor` unions `manage.messageIds`, seeds
        // both replays, and outlives the record whose skip was meant to be the undo — so the
        // source stays omitted and there is genuinely nothing restored to charge for.
        assert.equal(result.compressionUndoGrowth, 0)

        // The half that makes the zero CORRECT rather than merely consistent: the
        // authoritative renderer computes its floor from the identical function, so the same
        // message does not render either. Charging here would project bytes the next request
        // will not carry. Both move together when §15 step 9 demotes the flat field.
        assert.equal(
            legacyOmitFloor(state).includes("old1"),
            true,
            "the renderer's floor still omits it — so the projection is right not to charge",
        )
    })

    it("a message the undo did NOT bring back into raw is not charged", () => {
        const state = makeState()
        state.compressJournal = [exactRecord({ omittedMessageIds: ["never-in-raw"] })]

        const result = run(state, conversation({ withA3: false }))

        assert.equal(result.compressionUndoGrowth, 0, "absent from raw contributes nothing")
    })

    it("a consumed predecessor block that renders again is charged its summary", () => {
        const state = makeState()
        // b1 survives (bound to a1); b2 consumed it and is bound to the removed a3.
        state.compressJournal = [
            exactRecord({ createdBlockId: 1, commit: commitInA1, storedSummary: "[b1] first" }),
            exactRecord({
                createdBlockId: 2,
                anchorMessageId: "u1",
                storedSummary: "[b2] second",
                consumedBlocks: [
                    {
                        blockId: 1,
                        producerKind: "exact-compress",
                        anchorMessageId: "a1",
                        storedSummaryFingerprint: "fp",
                    },
                ],
            }),
        ]

        const withB2 = run(state, conversation())
        assert.equal(withB2.compressionUndoGrowth, 0, "NEGATIVE CONTROL: b2 still stands")

        const undone = run(state, conversation({ withA3: false }))
        assert.equal(undone.compressionUndoGrowth, gptCounter.count("[b1] first"))
    })
})

// ============================================================================
// 3. §9.4 currency (C-4) — overflow's counter, never the display estimator
// ============================================================================

describe("CP-038 §9.4 C-4 — the charge is denominated in the overflow counter", () => {
    it("resolves a DIFFERENT charge per model family, and none of them is the estimator", () => {
        const state = makeState()
        state.compressJournal = [exactRecord({ omittedMessageIds: ["old1"] })]
        const restored = {
            info: { id: "old1", role: "assistant", time: { created: 800 } },
            parts: [{ id: "prt_old1", type: "text", text: RESTORED_BODY }],
        }
        const messages = conversation({ withA3: false, extra: [restored] })

        const o200k = run(state, messages, resolveOverflowTokenCounter({ modelId: "gpt-5.6" }))
        const claude = run(
            state,
            messages,
            resolveOverflowTokenCounter({ modelId: "claude-opus-5", anthropicTokenFactor: 1.35 }),
        )
        const bytes = run(
            state,
            messages,
            resolveOverflowTokenCounter({ modelId: "an-unrecognized-model" }),
        )

        const contents = collectMessageContents(restored as any)
        const display = estimateTokensBatch(contents)

        // FIXTURE PRECONDITION, asserted rather than assumed: an earlier draft of this test
        // used a prose-only body for which the estimator and o200k happened to return the
        // SAME number, so the discrimination below passed on a collision. If a future edit
        // reintroduces that, this line fails and says why.
        assert.notEqual(
            gptCounter.countBatch(contents),
            display,
            "fixture must use a body whose units provably differ, or this test discriminates nothing",
        )

        // Positive identification: each charge equals its own counter's arithmetic exactly.
        assert.equal(
            o200k.compressionUndoGrowth,
            resolveOverflowTokenCounter({ modelId: "gpt-5.6" }).countBatch(contents),
        )
        assert.equal(
            bytes.compressionUndoGrowth,
            resolveOverflowTokenCounter({ modelId: "an-unrecognized-model" }).countBatch(contents),
        )

        // Three counters, three answers — the charge tracks the RESOLVED counter, which is
        // the whole content of the C-4 ruling.
        assert.notEqual(o200k.compressionUndoGrowth, bytes.compressionUndoGrowth)
        assert.notEqual(o200k.compressionUndoGrowth, claude.compressionUndoGrowth)
        assert.ok(
            bytes.compressionUndoGrowth > o200k.compressionUndoGrowth,
            "bytelen is the conservative upper bound (§8.3)",
        )
        assert.notEqual(
            o200k.compressionUndoGrowth,
            display,
            "the display estimator must not be the unit of an overflow-base adjustment",
        )
    })
})

// ============================================================================
// 4. The seam: growthCharge reaches the transition, bounded by carried-count state
// ============================================================================

describe("CP-038 §9.4 — growthCharge in the pre-accounting transition", () => {
    const conversationWithRestored = () => {
        const restored = {
            info: { id: "old1", role: "assistant", time: { created: 800 } },
            parts: [{ id: "prt_old1", type: "text", text: RESTORED_BODY }],
        }
        return conversation({ withA3: false, extra: [restored] })
    }

    /** CP-ctx-051 §4.4 boundary-1 replay result, derived directly from the fixture's OWN
     *  compressJournal (mirroring what a full replay would union for these single/simple-chain
     *  records) rather than invoking the certifying `deriveCurrentCompressionSnapshot` pipeline,
     *  which expects commit/fingerprint machinery these hand-built journal records do not carry. */
    function currentOmittedIds(state: any): Set<string> {
        const ids = new Set<string>()
        for (const record of state.compressJournal ?? []) {
            for (const id of record.omittedMessageIds ?? []) ids.add(id)
        }
        return ids
    }

    function reconcile(state: any, messages: any[]) {
        const config = cfg()
        return computeReconciliation({
            state,
            config,
            policy: state.enrolledContextAwareness,
            messages,
            compressionOmittedMessageIds: currentOmittedIds(state),
            isNewTurn: false,
            journalReconciliation: (cutoff) =>
                computeJournalReconciliation({ state, messages, counter: gptCounter, cutoff }),
        }) as any
    }

    it("charges compression-undo growth while the count is a CARRIED estimate", () => {
        const state = makeState()
        state.compressJournal = [exactRecord({ omittedMessageIds: ["old1"] })]
        // The sticky baseline armed at the (now removed) management step: the reading is
        // older than the anchor, so the resolver HOLDs and reports baselineCount + growth —
        // and post-anchor growth finds nothing, because the anchor itself is gone.
        state.contextAwareness.postManagementBaseline = {
            active: true,
            baselineCount: 120_000,
            baselineUsagePct: 12,
            anchorMessageId: "a3",
            anchorCreatedAt: 3000,
            overflowReasoningCarry: 0,
        }

        const outcome = reconcile(state, conversationWithRestored())

        assert.equal(outcome.readingUsable, true)
        assert.equal(
            outcome.transition.resultingContextAwareness.count.provenance,
            "derived",
            "precondition: this is the stale-low regime §9.4 exists for",
        )
        assert.ok(
            outcome.transition.overflow.growthCharge > 0,
            "the first post-cleanup projection must not reuse the stale base unadjusted",
        )
    })

    it("NEGATIVE CONTROL: a MEASURED reading takes no compression charge", () => {
        const state = makeState()
        state.compressJournal = [exactRecord({ omittedMessageIds: ["old1"] })]

        const outcome = reconcile(state, conversationWithRestored())

        assert.equal(outcome.transition.resultingContextAwareness.count.provenance, "measured")
        assert.equal(
            outcome.transition.overflow.growthCharge,
            0,
            "a surviving measured reading necessarily predates the undone compression",
        )
    })

    it("output growth is charged on a measured step and reaches selectedRevisionChanges", () => {
        const state = makeState()
        state.manage.revisions.c1 = [
            { representation: { kind: "extract-distill", text: LONG_TEXT }, commit: commitInA3 },
        ]

        const outcome = reconcile(state, conversation())

        assert.equal(outcome.transition.selectedRevisionChanges.length, 1)
        assert.equal(outcome.transition.selectedRevisionChanges[0].callID, "c1")
        assert.ok(outcome.transition.overflow.growthCharge > 0)
    })

    it("a session with neither journal reports no change and no charge", () => {
        const state = makeState()

        const outcome = reconcile(state, conversation())

        assert.deepEqual(outcome.transition.selectedRevisionChanges, [])
        assert.equal(outcome.transition.overflow.growthCharge, 0)
    })
})
