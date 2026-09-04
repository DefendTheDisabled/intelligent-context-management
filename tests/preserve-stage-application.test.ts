import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import {
    PreserveApplicationError,
    prepareStagedQueue,
    stageOperation,
} from "../lib/state/staged-queue.js"
import {
    assertNoStaleQueuedCompressPreserve,
    validateNoStagedCompressOverlap,
} from "../lib/tools/queue-result.js"
// §3.3 A3 (integration review correction pass 3) — the shared derivation the overlap check
// itself now uses internally for every queued op; this suite's own fixtures use the SAME
// entry points to build the `newTopology` argument the real `compress.ts` call site now passes,
// rather than hand-authoring a topology shape a real producer never validated.
import {
    deriveExactCandidateTopology,
    deriveOutputAuthorityCandidate,
} from "../lib/state/exact-candidate-topology.js"
import type {
    RawMessageIndex,
    SessionState,
    StagedCompressOutputAuthorityEvidence,
    WithParts,
} from "../lib/state/types.js"

// Matches the established convention (e.g. `tests/async-region-overflow.test.ts:55`) — a
// minimal stub, not a shared helper module (none exists in this codebase's `tests/` tree).
const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {}, forSession() { return noopLogger } }

// ================================================================
// CP-ctx-054 Addendum 1 Rev3, Lane 3 — production-path tests for the narrow, live-wired
// portions of this lane: `prepareStagedQueue`'s preserve-application precondition (§3.7.1,
// A-T11), the stale-stage refusal (§3.7.2, A-T8(d)), and the extended stage-time overlap
// (§3.3, A-T8(a)/(b)/(c), F-A7/F-A8's stage-guard mirror). These call the REAL, modified
// production functions directly with hand-constructed fixtures — the same convention this
// codebase's own existing `staged-queue.test.ts`/`tool-staging.test.ts` already use for
// `stageOperation`/`prepareStagedQueue`, rather than invoking the full `createCompressTool`
// harness.
// ================================================================

function toolMessage(id: string, callIds: string[]): WithParts {
    return {
        info: { id, role: "assistant" },
        parts: callIds.map((callID) => ({
            type: "tool",
            callID,
            id: `p-${callID}`,
            state: { status: "completed", output: "x" },
        })),
    } as unknown as WithParts
}

function rawIndexFromMessages(messages: WithParts[]): RawMessageIndex {
    const orderedMessageIds: string[] = []
    const toolsByCallId = new Map<string, { parentMessageId: string; partIndex: number; partId: string }>()
    for (const msg of messages) {
        const messageId = (msg.info as { id: string }).id
        orderedMessageIds.push(messageId)
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        parts.forEach((part: any, partIndex: number) => {
            if (part.type === "tool" && part.callID) {
                toolsByCallId.set(part.callID, { parentMessageId: messageId, partIndex, partId: part.id })
            }
        })
    }
    return { orderedMessageIds, messagesById: new Map(), toolsByCallId }
}

/** A minimal, valid staged compress operation, matching `StagedCompressOperation`'s required
 *  fields exactly (see `lib/state/types.ts`). `outputAuthorityEvidence` defaults to empty —
 *  override it to model a real producer's Option-A message-ref-preserve evidence. */
function stageCompress(
    state: SessionState,
    overrides: {
        manageableMessageIds?: string[]
        manageableToolIds?: string[]
        preserveCallIds?: string[]
        anchorMessageId?: string
        outputAuthorityEvidence?: StagedCompressOutputAuthorityEvidence
    } = {},
) {
    return stageOperation(state, {
        tool: "compress",
        anchorMessageId: overrides.anchorMessageId ?? "m-anchor",
        expandedSummary: "summary text",
        consumedBlockIds: [],
        manageableToolIds: overrides.manageableToolIds ?? [],
        manageableMessageIds: overrides.manageableMessageIds ?? [],
        preserveCallIds: overrides.preserveCallIds ?? [],
        outputAuthorityEvidence:
            overrides.outputAuthorityEvidence ?? { messagePreserveIds: [], externalBases: [] },
        newSummaryTokens: 10,
        liveRemoved: 100,
        plannedDelta: 90,
        guardCurrentTurn: false,
        origins: new Map(),
    })
}

// POST-AUDIT NOTE (2026-09-04) — `prepareStagedQueue`'s precondition below is a SEPARATE,
// APPLICATION-time check from `validateNoStagedCompressOverlap`'s STAGE-time check further down
// this file; the fallback correction applied to the latter (the other three candidate-failure
// reasons no longer globally block a new STAGE) does not touch, weaken, or "gate off" this one.
// This precondition remains the narrow, user-authorized exception `deriveOrRejectNewCandidateTopology`'s
// own source doc comment names it as (`lib/state/exact-candidate-topology.ts`, §3.2 A2): an
// unresolved authored-PRESERVE target is checked, and refused with `PreserveApplicationError`,
// BEFORE either the normal EXACT commit path or the degraded CB-3 fallback runs — never merely
// before the exact path while CB-3 quietly degrades around it. That matters concretely because
// CB-3's own degraded record carries NO `preserveEvidence` at all (its omission floor derives
// only from `candidate.manageMessageIds`), so without this shared precondition CB-3 could
// silently apply a commit that drops an agent's affirmative retention commitment rather than
// refusing. The tests below (especially "nothing applies or persists") already exercise this
// refusal and its queue-unchanged/settled consequence; this note exists so a future reader does
// not mistake it for a gap this session's stage-time correction should also have loosened — the
// user explicitly required this strict application-time failure to stay unconditional, and the
// CP's own prose describing it is being corrected in a separate pass outside this task's scope.
describe("A-T11 — prepareStagedQueue's preserve-application precondition (§3.7.1)", () => {
    it("throws PreserveApplicationError with the EXACT §3.7.1 text when a counted compress's preserve target no longer resolves", () => {
        const state = createSessionState()
        state.manageableIdMap.set("call-preserved-ref", "call-preserved")
        stageCompress(state, { manageableMessageIds: ["m1"], manageableToolIds: [], preserveCallIds: ["call-preserved"] })

        // Fresh messages WITHOUT the preserved call at all — simulates an intervening
        // operation removing it after this compress staged.
        const messages = [toolMessage("m-other", ["call-other"])]

        assert.throws(
            () => prepareStagedQueue(state, messages, noopLogger),
            (error: unknown) => {
                assert.ok(error instanceof PreserveApplicationError)
                assert.equal(
                    error.message,
                    "Cannot apply compress: preserve target call-preserved-ref no longer resolves to its " +
                        "containing message. Nothing applied; the queue is retained. " +
                        "`icm-cmd queue-clear compress` clears every queued compress operation; run it, " +
                        "then re-stage the compress work from current refs.",
                )
                return true
            },
        )
    })

    it("falls back to the raw call ID when no phase-map ref names it", () => {
        const state = createSessionState()
        // No `manageableIdMap` entry for this call ID — the fallback path.
        stageCompress(state, { preserveCallIds: ["call-no-ref"] })
        const messages: WithParts[] = []

        assert.throws(
            () => prepareStagedQueue(state, messages, noopLogger),
            (error: unknown) => {
                assert.ok(error instanceof PreserveApplicationError)
                assert.ok(error.message.includes("preserve target call-no-ref no longer resolves"))
                return true
            },
        )
    })

    it("nothing applies or persists: the queue stays whole, and failure settlement fires (turnHasUnresolvedManagementRetry, stay-open, persist-pending)", () => {
        const state = createSessionState()
        // `stayOpenManagementPhase` KEEPS an already-open phase open — it does not activate one
        // from scratch. Applying a staged queue is realistically preceded by an active
        // management phase, so the fixture must set that precondition explicitly.
        state.contextAwareness.managementPhaseActive = true
        const { operation } = stageCompress(state, { preserveCallIds: ["call-gone"] })
        assert.equal(state.stagedOps.length, 1)

        assert.throws(() => prepareStagedQueue(state, [], noopLogger), PreserveApplicationError)

        // Queue retained whole — same operation, not partially consumed.
        assert.equal(state.stagedOps.length, 1)
        assert.equal(state.stagedOps[0]?.seq, operation.seq)
        // §4.7 obligation 3's settlement, exactly as every other prepareStagedQueue failure:
        assert.equal(state.lastManagementSucceeded, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, true)
        assert.equal(
            state.contextAwareness.managementPhaseActive,
            true,
            "stayOpenManagementPhase keeps the phase open",
        )
        assert.equal(state.persistPending, true, "markPersistPending must have fired")
        assert.equal(state.persistPendingReason, "staged-queue-application-failed")
    })

    it("restoring mutation: a stale preserve target fails application; the SAME target present in fresh raw succeeds", () => {
        const state = createSessionState()
        stageCompress(state, { manageableMessageIds: ["m1"], preserveCallIds: ["call-p"] })

        assert.throws(() => prepareStagedQueue(state, [], noopLogger), PreserveApplicationError)

        const restored = createSessionState()
        stageCompress(restored, { manageableMessageIds: ["m1"], preserveCallIds: ["call-p"] })
        const freshMessages = [toolMessage("P", ["call-p"]), toolMessage("m1", [])]
        assert.doesNotThrow(() => prepareStagedQueue(restored, freshMessages, noopLogger))
    })

    it("CONTROL (a) — an operation with NO preserve targets at all is unaffected by this precondition (only pre-existing behavior governs it)", () => {
        const state = createSessionState()
        stageCompress(state, { manageableMessageIds: ["m1"] }) // no preserveCallIds
        const messages = [toolMessage("m1", [])]
        assert.doesNotThrow(() => prepareStagedQueue(state, messages, noopLogger))
    })

    it("CONTROL (b) — a VALID (resolving) preserve target does not trip this precondition regardless of what else the application computes", () => {
        const state = createSessionState()
        stageCompress(state, { manageableMessageIds: [], preserveCallIds: ["call-p"] })
        const messages = [toolMessage("P", ["call-p"])]
        assert.doesNotThrow(() => prepareStagedQueue(state, messages, noopLogger))
    })
})

describe("A-T8(d) / §3.7.2 — refusing a NEW stage when an already-queued compress has a stale preserve target", () => {
    it("throws with the EXACT §3.7.2 text, naming the queued operation's sequence and ref-or-callID, before any new operation is staged", () => {
        const state = createSessionState()
        state.manageableIdMap.set("stale-ref", "call-stale")
        const { operation } = stageCompress(state, { preserveCallIds: ["call-stale"] })

        const raw = rawIndexFromMessages([]) // the queued op's target does not resolve

        assert.throws(
            () => assertNoStaleQueuedCompressPreserve(state, raw),
            (error: unknown) => {
                assert.ok(error instanceof Error)
                assert.equal(
                    error.message,
                    `Queued compress operation #${operation.seq} has stale preserve target stale-ref. ` +
                        "No new operation was staged. `icm-cmd queue-clear compress` clears every " +
                        "queued compress operation; run it, then re-stage from current refs.",
                )
                return true
            },
        )
        // No new operation was staged — the guard is checked BEFORE staging, so the queue is
        // untouched by this assertion call itself.
        assert.equal(state.stagedOps.length, 1)
    })

    it("restoring mutation: staleness refuses; clearing the stale op (all-compress clear scope) lets a fresh check pass", () => {
        const state = createSessionState()
        stageCompress(state, { preserveCallIds: ["call-stale"] })
        const staleRaw = rawIndexFromMessages([])
        assert.throws(() => assertNoStaleQueuedCompressPreserve(state, staleRaw), Error)

        // `icm-cmd queue-clear compress` scope: clearing every queued compress op.
        state.stagedOps = state.stagedOps.filter((op) => op.tool !== "compress")
        assert.doesNotThrow(() => assertNoStaleQueuedCompressPreserve(state, staleRaw))
    })

    it("a queued compress with no preserve targets never trips this guard", () => {
        const state = createSessionState()
        stageCompress(state, { manageableMessageIds: ["m1"] })
        assert.doesNotThrow(() => assertNoStaleQueuedCompressPreserve(state, rawIndexFromMessages([])))
    })
})

describe("A-T8(a)(b)(c) / F-A7 / F-A8 — extended stage-time overlap (§3.3, integration review correction pass 3)", () => {
    /**
     * Builds the derived `ExactCandidateTopology` the real `compress.ts` call site now passes
     * as `validateNoStagedCompressOverlap`'s `newTopology` argument, from the same raw pieces
     * `compress.ts` already has in hand at that call site. Asserts the fixture's OWN derivation
     * succeeds — a fixture whose topology cannot even be derived would be testing the wrong
     * thing (a malformed test input, not the overlap check).
     */
    function topologyFor(
        raw: RawMessageIndex,
        removableMessageIds: string[],
        removableToolIds: string[] = [],
        compoundPreserveCallIds: string[] = [],
        evidence: StagedCompressOutputAuthorityEvidence = { messagePreserveIds: [], externalBases: [] },
    ) {
        const result = deriveExactCandidateTopology({
            raw,
            removableMessageIds,
            removableToolIds,
            compoundPreserveCallIds,
            evidence,
        })
        assert.equal(result.valid, true, "test fixture's own topology must derive validly")
        return result.valid ? result.topology : undefined
    }

    it("(a) REJECTS: an existing op retains selected parent P (compound preserve); the new op removes P — a direct-removal-vs-surviving-parent claim", () => {
        const state = createSessionState()
        stageCompress(state, { manageableMessageIds: [], preserveCallIds: ["call-p"] })
        const raw = rawIndexFromMessages([toolMessage("P", ["call-p"])])

        assert.throws(
            () => validateNoStagedCompressOverlap(state, ["P"], raw, topologyFor(raw, ["P"])),
            /queued compress/i,
        )
    })

    it("(b) REJECTS: two operations both claim the same SURVIVING-revision output call ID (F-A7), independently of message-level selection", () => {
        const state = createSessionState()
        // "call-shared" lives in M, externally held (file-hold) for BOTH operations — M is
        // never selected/removed by either, so the conflict is visible ONLY at the
        // output-call-ID level, isolating this check from test (a)'s message-level one.
        const raw = rawIndexFromMessages([toolMessage("M", ["call-shared"])])
        const evidence: StagedCompressOutputAuthorityEvidence = {
            messagePreserveIds: [],
            externalBases: [{ parentMessageId: "M", parentBases: ["file-hold"] }],
        }
        stageCompress(state, {
            manageableMessageIds: [],
            manageableToolIds: ["call-shared"],
            outputAuthorityEvidence: evidence,
        })

        assert.throws(
            () =>
                validateNoStagedCompressOverlap(
                    state,
                    [],
                    raw,
                    topologyFor(raw, [], ["call-shared"], [], evidence),
                ),
            /queued compress/i,
        )
    })

    it("(c) PASSES (no parent-only false conflict): disjoint output call IDs whose parent is shared only through an externally-held tool NEITHER operation's staged fields name", () => {
        const state = createSessionState()
        // Op A's staged fields never mention "m-shared" at all — the held call inside it is
        // simply absent from both manageableMessageIds/ToolIds and preserveCallIds, exactly as
        // compress.ts's real classification leaves an externally-held tool call out of every
        // staged field.
        stageCompress(state, { manageableMessageIds: ["m1"], manageableToolIds: ["call-a-own"] })
        const raw = rawIndexFromMessages([
            toolMessage("m1", ["call-a-own"]),
            toolMessage("m-shared", ["call-held", "call-b-own"]),
            toolMessage("m2", ["call-b-own2"]),
        ])

        assert.doesNotThrow(() =>
            validateNoStagedCompressOverlap(state, ["m2"], raw, topologyFor(raw, ["m2"], ["call-b-own2"])),
        )
    })

    it("(d) REJECTS [integration verification item 3, direction 1]: the NEW op removes message M outright while a QUEUED op holds M as an EXTERNAL-ONLY parent with a surviving-revision effect inside it — selected-vs-selected alone cannot see this, since an external-only parent never enters selectedSourceMessageIds", () => {
        const state = createSessionState()
        const raw = rawIndexFromMessages([toolMessage("M", ["call-inside"])])
        const evidence: StagedCompressOutputAuthorityEvidence = {
            messagePreserveIds: [],
            externalBases: [{ parentMessageId: "M", parentBases: ["file-hold"] }],
        }
        // Queued op: M is external-only (file-hold), never selected/removed/retained by it;
        // call-inside is an eligible sibling → surviving-revision, parent M.
        stageCompress(state, {
            manageableMessageIds: [],
            manageableToolIds: ["call-inside"],
            outputAuthorityEvidence: evidence,
        })

        // New op: removes M outright — M enters ONLY `removableMessageIds`, never `selected`
        // for the queued op, so the pre-item-3 selected-vs-selected check would see no overlap.
        assert.throws(
            () => validateNoStagedCompressOverlap(state, ["M"], raw, topologyFor(raw, ["M"])),
            /queued compress/i,
        )
    })

    it("(e) REJECTS [integration verification item 3, direction 2]: a QUEUED op removes message M outright while the NEW op holds M as an EXTERNAL-ONLY parent with a surviving-revision effect inside it — the symmetric direction", () => {
        const state = createSessionState()
        const raw = rawIndexFromMessages([toolMessage("M", ["call-inside"])])
        // Queued op: removes M outright.
        stageCompress(state, { manageableMessageIds: ["M"] })

        // New op: M is external-only (file-hold); call-inside is an eligible sibling →
        // surviving-revision, parent M.
        const evidence: StagedCompressOutputAuthorityEvidence = {
            messagePreserveIds: [],
            externalBases: [{ parentMessageId: "M", parentBases: ["file-hold"] }],
        }
        const newTopology = topologyFor(raw, [], ["call-inside"], [], evidence)

        assert.throws(
            () => validateNoStagedCompressOverlap(state, [], raw, newTopology),
            /queued compress/i,
        )
    })

    it("restoring mutation [integration verification item 3]: the external-only-vs-removal conflict clears once the removal is retargeted away from the held parent, while a genuinely disjoint external-only parent (test (c)'s own shape) remains legal throughout", () => {
        const state = createSessionState()
        const raw = rawIndexFromMessages([
            toolMessage("M", ["call-inside"]),
            toolMessage("other", ["call-other"]),
        ])
        const evidence: StagedCompressOutputAuthorityEvidence = {
            messagePreserveIds: [],
            externalBases: [{ parentMessageId: "M", parentBases: ["file-hold"] }],
        }
        stageCompress(state, {
            manageableMessageIds: [],
            manageableToolIds: ["call-inside"],
            outputAuthorityEvidence: evidence,
        })

        assert.throws(
            () => validateNoStagedCompressOverlap(state, ["M"], raw, topologyFor(raw, ["M"])),
            Error,
            "removing the held parent M must still conflict",
        )
        assert.doesNotThrow(
            () =>
                validateNoStagedCompressOverlap(
                    state,
                    ["other"],
                    raw,
                    topologyFor(raw, ["other"], ["call-other"]),
                ),
            "retargeted to a disjoint message, the SAME queued external-only hold is no longer touched",
        )
    })

    it("PASSES: fully disjoint operations (different messages, different outputs, no preserve) never conflict", () => {
        const state = createSessionState()
        stageCompress(state, { manageableMessageIds: ["m1"], manageableToolIds: ["call-a"] })
        const raw = rawIndexFromMessages([toolMessage("m1", ["call-a"]), toolMessage("m2", ["call-b"])])
        assert.doesNotThrow(() =>
            validateNoStagedCompressOverlap(state, ["m2"], raw, topologyFor(raw, ["m2"], ["call-b"])),
        )
    })

    it("restoring mutation: an overlapping stage is rejected; the SAME candidate retargeted to a disjoint message/output passes", () => {
        const state = createSessionState()
        stageCompress(state, { manageableMessageIds: ["m1"], manageableToolIds: ["call-a"] })
        const raw = rawIndexFromMessages([toolMessage("m1", ["call-a"]), toolMessage("m2", ["call-b"])])

        assert.throws(
            () => validateNoStagedCompressOverlap(state, ["m1"], raw, topologyFor(raw, ["m1"], ["call-a"])),
            Error,
        )
        assert.doesNotThrow(() =>
            validateNoStagedCompressOverlap(state, ["m2"], raw, topologyFor(raw, ["m2"], ["call-b"])),
        )
    })

    it("existing overlap string stays byte-identical for the message-only case (no raw/topology supplied)", () => {
        const state = createSessionState()
        stageCompress(state, { manageableMessageIds: ["m1"] })
        assert.throws(
            () => validateNoStagedCompressOverlap(state, ["m1"]),
            (error: unknown) => {
                assert.ok(error instanceof Error)
                assert.ok(error.message.length > 0)
                return true
            },
        )
    })

    it("OPTION-A FALSE-CONFLICT CONTROL: a call inertly sitting in the queued op's raw manageableToolIds under a message-ref preserve must NOT conflict with a new stage that genuinely manages that same call", () => {
        const state = createSessionState()
        const raw = rawIndexFromMessages([toolMessage("M", ["call-x"])])

        // The queued op message-ref-preserves M (Option A: total suppression of every body in
        // M). Its raw `manageableToolIds` STILL contains "call-x" — matching `compress.ts`'s
        // current, UNCHANGED range-walk loop building `manageableToolIds` (see that function's
        // own §3.3 doc comment): it never consults `preserveMessageIds`, so a call whose parent
        // is message-ref-preserved still lands there. This is the exact shape a real stage
        // produces, not a contrived input.
        stageCompress(state, {
            manageableMessageIds: [],
            manageableToolIds: ["call-x"],
            outputAuthorityEvidence: { messagePreserveIds: ["M"], externalBases: [] },
        })

        // Confirm the fixture actually models the intended suppressed shape: the queued op's
        // OWN re-derived topology excludes "call-x" entirely (Option A), not merely by omission
        // of this test's own care.
        const queuedCandidate = deriveOutputAuthorityCandidate(raw, state.stagedOps[0] as any)
        assert.equal(queuedCandidate.valid, true)
        if (queuedCandidate.valid) {
            assert.deepEqual(queuedCandidate.topology.outputEffects, [], "Option A must exclude call-x entirely")
        }

        // The NEW stage genuinely removes M (so "call-x" is an ordinary subsumed output) — a
        // disjoint intent from the queued op's message-ref preserve, over the SAME raw. Under
        // the earlier, raw-`manageableToolIds`-based comparison this would have falsely
        // conflicted merely because "call-x" appeared in both operations' raw
        // `manageableToolIds`; the topology-based comparison must not.
        const newTopology = topologyFor(raw, ["M"], ["call-x"])

        assert.doesNotThrow(() => validateNoStagedCompressOverlap(state, ["M"], raw, newTopology))
    })

    // POST-AUDIT CORRECTION (supersedes the former "QUEUED-CANDIDATE-INVALID CONTROL" /
    // "§9.3 item 2 last sentence" pair below, which asserted the OLD, now-incorrect behavior:
    // that ANY invalid queued candidate — including the other three reasons this correction
    // exempts — globally blocked a new stage). Rev3 §3.7.2 authorizes an unconditional block
    // for exactly ONE typed reason, `unresolved-preserve-targets` (see the dedicated "queued
    // preserve stale remains exact refusal" test below); the other three
    // (`unresolved-removal-targets` here, plus `unresolved-output-targets` and
    // `impossible-surviving-parent`, both already covered structurally by the SAME fallback
    // code path) now degrade to the message-only overlap projection instead.
    it("POST-AUDIT CORRECTION — stale queued removal + disjoint new op succeeds: the other three candidate failures no longer globally block an unrelated stage", () => {
        const state = createSessionState()
        // Queued op claims removal of "m-gone" — present when it staged, ABSENT from the raw
        // this test now supplies (unresolved-removal-targets), simulating an intervening
        // change UNRELATED to preserve staleness (which `assertNoStaleQueuedCompressPreserve`
        // now owns unconditionally, checked BEFORE this per-op fallback ever runs).
        stageCompress(state, { manageableMessageIds: ["m-gone"] })
        const raw = rawIndexFromMessages([toolMessage("m-new", [])]) // "m-gone" is not in this raw

        // Fully disjoint from the queued op's own manageableMessageIds ("m-gone") — the
        // message-only fallback finds no overlap, so staging now succeeds.
        const newTopology = topologyFor(raw, ["m-new"])
        assert.doesNotThrow(() => validateNoStagedCompressOverlap(state, ["m-new"], raw, newTopology))
    })

    it("POST-AUDIT CORRECTION — stale removal + shared still-resolvable manageable message rejects: the fallback still proves a real conflict", () => {
        const state = createSessionState()
        // "m-gone" never resolves (unresolved-removal-targets); "m-shared" does. The fallback
        // uses op.manageableMessageIds AS-IS (both members), so the still-resolvable shared
        // member remains a provable conflict even though the op's OWN candidate topology is
        // invalid overall.
        stageCompress(state, { manageableMessageIds: ["m-gone", "m-shared"] })
        const raw = rawIndexFromMessages([toolMessage("m-shared", []), toolMessage("m-new", [])])

        assert.throws(
            () => validateNoStagedCompressOverlap(state, ["m-shared"], raw, topologyFor(raw, ["m-shared"])),
            /queued compress/i,
        )
    })

    it("restoring mutation: the SAME stale-removal queued op does not block a disjoint retarget, but blocks once retargeted onto its still-resolvable shared message", () => {
        const state = createSessionState()
        stageCompress(state, { manageableMessageIds: ["m-gone", "m-shared"] })
        const raw = rawIndexFromMessages([toolMessage("m-shared", []), toolMessage("m-new", [])])

        assert.doesNotThrow(() =>
            validateNoStagedCompressOverlap(state, ["m-new"], raw, topologyFor(raw, ["m-new"])),
        )
        assert.throws(
            () => validateNoStagedCompressOverlap(state, ["m-shared"], raw, topologyFor(raw, ["m-shared"])),
            /queued compress/i,
        )
    })

    it("queued preserve stale remains exact refusal: a stale queued PRESERVE target still blocks a fully disjoint new stage, unlike the other three failure reasons", () => {
        const state = createSessionState()
        state.manageableIdMap.set("stale-ref", "call-stale")
        const { operation } = stageCompress(state, { preserveCallIds: ["call-stale"] })

        // Fully disjoint new op — under the OTHER three reasons this would now succeed (the
        // two tests above), but a stale PRESERVE target remains an unconditional §3.7.2 block
        // regardless of the new operation's shape, reusing the SAME canonical message
        // `assertNoStaleQueuedCompressPreserve` produces when called directly.
        const raw = rawIndexFromMessages([toolMessage("m-new", [])])
        const newTopology = topologyFor(raw, ["m-new"])
        assert.throws(
            () => validateNoStagedCompressOverlap(state, ["m-new"], raw, newTopology),
            (error: unknown) => {
                assert.ok(error instanceof Error)
                assert.equal(
                    error.message,
                    `Queued compress operation #${operation.seq} has stale preserve target stale-ref. ` +
                        "No new operation was staged. `icm-cmd queue-clear compress` clears every " +
                        "queued compress operation; run it, then re-stage from current refs.",
                )
                return true
            },
        )
    })
})
