import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    createTestSessionState as createSessionState,
    TEST_ORDINARY_EPOCH,
} from "./ordinary-epoch-fixture.js"
import { bindCommitCandidate } from "../lib/state/bind.js"
import { composeCompressionJournal } from "../lib/state/compress-journal.js"
import {
    compileQueue,
    installStagedQueue,
    prepareDegradedCommitCandidate,
    prepareStagedQueue,
    stageOperation,
} from "../lib/state/staged-queue.js"
import { seedCurrentLegacyBlocks } from "./output-authority-fixtures.js"
import { deriveCompressionView, replayCompressionJournal } from "../lib/state/compress-journal.js"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import type {
    AuthoredMutationKey,
    CommitBoundary,
    ExactCompressCommitRecordCandidate,
    ProviderReadingIdentity,
    SessionState,
    StagedOperationDraft,
    UnboundComposedQueuePlan,
    WithParts,
} from "../lib/state/types.js"

/**
 * Integration verification item 5 — static (compile-time) supplement to the runtime proof
 * below: "a static source assertion may supplement but not replace an exact runtime record."
 * Lane 6 retires the candidate-inert contract: complete effects are now REQUIRED on every
 * new exact record, while the transient compiler candidate must still never be persisted.
 * The runtime test below requires a real exact producer witness as well.
 */
type StaticOutputEffectsOnExactRecord =
    "outputEffects" extends keyof ExactCompressCommitRecordCandidate ? true : never
type StaticNoOutputAuthorityCandidateOnExactRecord =
    "outputAuthorityCandidate" extends keyof ExactCompressCommitRecordCandidate ? never : true
const staticOutputEffects: StaticOutputEffectsOnExactRecord = true
const staticNoOutputAuthorityCandidate: StaticNoOutputAuthorityCandidateOnExactRecord = true
void staticOutputEffects
void staticNoOutputAuthorityCandidate

/**
 * CP-038 §15 steps 5+6 — the journal writers, and the behaviour they exist to buy.
 *
 * The suite's centre of gravity is deliberately the UNDO cases. Appending records is easy
 * to assert and easy to get wrong in a way that still passes: what actually matters is that
 * a record whose commit stops surviving is skipped by replay and therefore restores what it
 * consumed, WITHOUT any inverse operation. If that does not hold, the journal is expensive
 * bookkeeping rather than an undo mechanism.
 */

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }
const COUNT = (bytes: string): number => Math.ceil(bytes.length / 4)
/**
 * CP-040 §3.5.1 — see the twin in bind-commit: unreachable in every case here, because
 * `bindCommitCandidate` calls it only while iterating region drafts and these cases stage none.
 * The required shape of an unexercised argument, not a gate that answers falsely.
 */
const NO_REGION_EVIDENCE = () => null

function key(partIndex: number, suffix: string): AuthoredMutationKey {
    return {
        messageOrdinal: 3,
        messageCreatedAt: 1_400,
        messageId: "m3",
        partIndex,
        partId: `prt_${suffix}`,
        callId: `call_${suffix}`,
    }
}

const toolPart = (callID: string) => ({
    type: "tool",
    id: `p_${callID}`,
    tool: "read",
    callID,
    state: { status: "completed", output: "OUTPUT" },
})

const message = (id: string, created: number, parts: any[]): WithParts =>
    ({ info: { id, role: "assistant", time: { created } }, parts }) as unknown as WithParts

const messages = (): WithParts[] => [
    message("m0", 100, [toolPart("c0")]),
    message("m1", 200, [toolPart("c1")]),
    message("m2", 300, [toolPart("c2")]),
    message("m3", 400, [toolPart("c3"), ...["s", "d", "p", "d1", "d2", "c1", "c2", "x", "mix"].map((suffix) => ({
        ...toolPart(`call_${suffix}`), id: `prt_${suffix}`, tool: "execute-management",
    }))]),
]

const currency = {
    ordinaryCounterId: "provider-usage",
    legacyCounterId: "legacy-test",
    ordinaryCounterEpoch: TEST_ORDINARY_EPOCH,
    reading: { messageId: "m1", stepFinishPartId: "sf1", timeCreated: 200 } as ProviderReadingIdentity,
    overflowCounterId: "overflow-o200k",
    provider: "openai",
    model: "gpt-5.5",
    tokenizer: "o200k",
}

const commitFor = (suffix: string): CommitBoundary => ({
    kind: "tool-call",
    messageId: "m3",
    partId: `prt_${suffix}`,
    callId: `call_${suffix}`,
})

/** Stage → prepare → compile → bind → install, i.e. the production commit path. */
function commit(
    state: SessionState,
    draft: StagedOperationDraft,
    commitBoundary: CommitBoundary,
    msgs = messages(),
): void {
    stageOperation(state, draft)
    const prepared = prepareStagedQueue(state, msgs, noopLogger)
    const compiled = compileQueue(msgs, new Map(), prepared.ops, currency)
    assert.equal(compiled.valid, true, "fixture must compile")
    const bound = bindCommitCandidate({
        state,
        raw: buildRawMessageIndex(msgs),
        prepared,
        plan: (compiled as { plan: UnboundComposedQueuePlan }).plan,
        commitBoundary,
        reading: currency.reading,
        countSummaryTokens: COUNT,
        resolveRegionEvidence: NO_REGION_EVIDENCE,
    })
    installStagedQueue(state, prepared, bound)
}

function compressDraft(
    suffix: string,
    over: Record<string, unknown> = {},
): StagedOperationDraft {
    return {
        tool: "compress",
        plannedDelta: 900,
        origins: new Map(),
        authoredKey: key(0, suffix),
        anchorMessageId: "m2",
        expandedSummary: "SUMMARY",
        consumedBlockIds: [],
        manageableToolIds: [],
        manageableMessageIds: ["m0", "m1"],
        preserveCallIds: [],
        outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] },
        newSummaryTokens: 50,
        liveRemoved: 950,
        ...over,
    } as unknown as StagedOperationDraft
}

/**
 * The CB-3 degrade path: a commit applied with NO bound candidate, because no unique
 * `execute-management` part could be resolved. Exact journal writers are skipped; the
 * post-bind candidate prepares the durable legacy floor and degraded records before install.
 */
function degradedCommit(state: SessionState, draft: StagedOperationDraft): void {
    stageOperation(state, draft)
    const msgs = messages()
    const prepared = prepareStagedQueue(state, msgs, noopLogger)
    installStagedQueue(state, prepareDegradedCommitCandidate(state, prepared, null), null)
}

/** Replay through the renderer's own path, so CJ-7 renderability is enforced as it is live. */
function renderView(state: SessionState) {
    return deriveCompressionView({
        journal: composeCompressionJournal(state),
        legacyCompressedMessageIds: state.outputAuthority.legacyCompressedMessageIds,
        raw: buildRawMessageIndex(messages()),
        commitSurvives: () => true,
    })
}

/** Replay the session's composed journal, choosing which commits survive by part id. */
function replay(state: SessionState, survives: (partId: string) => boolean) {
    return replayCompressionJournal({
        journal: composeCompressionJournal(state),
        legacyCompressedMessageIds: state.outputAuthority.legacyCompressedMessageIds,
        raw: buildRawMessageIndex(messages()),
        commitSurvives: (c) => (c.kind === "tool-call" ? survives(c.partId) : true),
    })
}

// ---------------------------------------------------------------------------

/**
 * F-22 — no empty-fingerprint record may enter `state.compressJournal`.
 *
 * `legacyRecordsFromV3` and `degradedCompressRecords` both emit `""` for
 * `originMigrationFingerprint` and `recordIntegrityFingerprint`, justified in place while the
 * bridge was purely in-memory and "never persists". Two paths broke that premise: bind
 * installs materialized legacy records for pre-journal blocks a commit consumes, and F-1 made
 * the CB-3 degrade path write legacy records of its own. Both land in `state.compressJournal`,
 * so at v4 they persist — and §2.15 requires deterministic values while §4.12 has load
 * validate origin and current integrity before rebuilding caches.
 *
 * The invariant is asserted over the WHOLE journal rather than over the record each test
 * happens to create, so a future third writer is covered without anyone remembering to extend
 * this.
 */
describe("F-22 — every record entering the journal carries real fingerprints", () => {
    const assertSealed = (state: SessionState): void => {
        assert.ok(state.outputAuthority.records.length > 0, "precondition: something was journaled")
        for (const record of composeCompressionJournal(state)) {
            assert.match(
                record.recordIntegrityFingerprint,
                /^[0-9a-f]{64}$/,
                `record b${record.createdBlockId} (${record.kind}) has no integrity fingerprint`,
            )
            if (record.originProof.kind === "legacy-migration") {
                assert.match(
                    record.originProof.originMigrationFingerprint,
                    /^[0-9a-f]{64}$/,
                    `record b${record.createdBlockId} has no origin fingerprint`,
                )
            }
        }
    }

    it("preserves a sealed migrated predecessor when a new commit consumes it", () => {
        const state = createSessionState()
        // A legacy block: live in the summary cache, absent from the journal. Consuming it forces
        // bind to materialize a legacy record so the graph closes.
        seedCurrentLegacyBlocks(state, [{ blockId: 1, anchorMessageId: "m1", summary: "LEGACY" }], ["m0"])

        commit(state, compressDraft("s", { consumedBlockIds: [1] }), commitFor("s"))

        assert.equal(
            state.outputAuthority.records.filter((r) => r.kind === "legacy-compress").length,
            1,
            "precondition: a legacy record was materialized",
        )
        assertSealed(state)
    })

    it("seals the legacy records the CB-3 degrade path writes", () => {
        const state = createSessionState()
        state.outputAuthority.legacyCompressedMessageIds = ["m0"]

        degradedCommit(state, compressDraft("d"))

        assert.equal(
            state.outputAuthority.records.filter((r) => r.kind === "legacy-compress").length,
            1,
            "precondition: the degrade wrote a record",
        )
        assertSealed(state)
    })

    it("the seal is deterministic, and binds the floor it was sealed against", () => {
        // Determinism is what §2.15 requires; floor-sensitivity is what makes the value mean
        // something rather than being a constant dressed as a proof.
        const seal = (floor: string[]): string => {
            const state = createSessionState()
            state.outputAuthority.legacyCompressedMessageIds = [...floor]
            degradedCommit(state, compressDraft("d"))
            const record = composeCompressionJournal(state).find((r) => r.kind === "legacy-compress")!
            return record.recordIntegrityFingerprint
        }
        assert.equal(seal(["m0"]), seal(["m0"]), "same inputs, same value")
        // Order must NOT matter: the floor stands for a set even though its durable array retains
        // an insertion order.
        assert.equal(seal(["m0", "m9"]), seal(["m9", "m0"]), "sorted, so insertion order is inert")
    })
})

describe("§15 steps 5+6 — the writers append", () => {
    it("commits output revisions to the per-call journal, keyed by target", () => {
        const state = createSessionState()
        commit(
            state,
            {
                tool: "prune",
                plannedDelta: 10,
                origins: new Map(),
                callIDs: ["c0", "c1"],
                authoredKey: key(0, "p"),
            } as unknown as StagedOperationDraft,
            commitFor("p"),
        )
        assert.deepEqual(Object.keys(state.outputAuthority.outputs.revisions).sort(), ["c0", "c1"])
        assert.equal(state.outputAuthority.outputs.revisions["c0"].renderFrom, 0)
        assert.equal(state.outputAuthority.outputs.revisions["c0"].revisions.length, 1)
        assert.equal(state.outputAuthority.outputs.revisions["c0"].revisions[0].representation.kind, "prune")
        assert.deepEqual(state.outputAuthority.outputs.revisions["c0"].revisions[0].commit, commitFor("p"))
    })

    it("appends successive revisions for one target rather than replacing", () => {
        const state = createSessionState()
        commit(
            state,
            {
                tool: "extract-distill",
                plannedDelta: 10,
                origins: new Map(),
                callID: "c0",
                replacementText: "first",
                originalTokens: 100,
                replacementTokens: 40,
                authoredKey: key(0, "d1"),
            } as unknown as StagedOperationDraft,
            commitFor("d1"),
        )
        commit(
            state,
            {
                tool: "prune",
                plannedDelta: 10,
                origins: new Map(),
                callIDs: ["c0"],
                authoredKey: key(1, "d2"),
            } as unknown as StagedOperationDraft,
            commitFor("d2"),
        )
        const revisions = state.outputAuthority.outputs.revisions["c0"].revisions
        assert.equal(revisions.length, 2, "append-only: raw is the implicit base (§2.3)")
        assert.equal(revisions[0].representation.kind, "extract-distill")
        assert.equal(revisions[1].representation.kind, "prune")
    })

    it("commits an exact compression record with the real block ID", () => {
        const state = createSessionState()
        commit(state, compressDraft("c1"), commitFor("c1"))
        assert.equal(state.outputAuthority.records.length, 1)
        const record = composeCompressionJournal(state)[0]
        assert.equal(record.kind, "exact-compress")
        assert.equal(record.createdBlockId, 1)
        assert.match(record.storedSummary, /b1/)
    })

    it("appends immutably, so a throwaway projection cannot corrupt live state", () => {
        // `projectPostInstallState` shallow-clones `manage.revisions` and `compressJournal`.
        // That is only sufficient because the writers ASSIGN fresh arrays; a `push` would
        // reach through the clone into the live arrays. The positive control is the second
        // half: the projection genuinely received the records, so the first half is not
        // passing because nothing happened.
        const state = createSessionState()
        stageOperation(state, compressDraft("x"))
        const msgs = messages()
        const prepared = prepareStagedQueue(state, msgs, noopLogger)
        const compiled = compileQueue(msgs, new Map(), prepared.ops, currency)
        const bound = bindCommitCandidate({
            state,
            raw: buildRawMessageIndex(msgs),
            prepared,
            plan: (compiled as { plan: UnboundComposedQueuePlan }).plan,
            commitBoundary: commitFor("x"),
            reading: currency.reading,
            countSummaryTokens: COUNT,
        resolveRegionEvidence: NO_REGION_EVIDENCE,
        })

        const projected: SessionState = {
            ...state,
            manage: { ...state.manage },
            compressSummaries: [...state.compressSummaries],
            outputAuthority: structuredClone(state.outputAuthority),
            stats: { ...state.stats },
        }
        installStagedQueue(projected, prepared, bound)

        assert.equal(state.outputAuthority.records.length, 0, "live journal untouched by the projection")
        assert.deepEqual(state.outputAuthority.outputs.revisions, {}, "live revisions untouched")
        assert.equal(projected.outputAuthority.records.length, 1, "…but the projection did receive it")
    })
})

describe("CJ-1/CJ-8 — composition and the bridge", () => {
    it("stops bridging a block once a real record covers it", () => {
        const state = createSessionState()
        commit(state, compressDraft("c1"), commitFor("c1"))
        const composed = composeCompressionJournal(state)
        assert.equal(composed.length, 1, "b1 appears once — from the record, not also bridged")
        assert.equal(composed[0].kind, "exact-compress")
    })

    it("retains the migrated producer of a consumed block independently of the derived cache", () => {
        // The failure this prevents: `upsertCompressedSummary` drops a consumed predecessor
        // from `compressSummaries`, so a v3 block folded into an exact record would vanish
        // from BOTH the cache and the bridge, and the next replay would fail CJ-4.4.
        const state = createSessionState()
        seedCurrentLegacyBlocks(state, [{ blockId: 1, anchorMessageId: "m0", summary: "[b1] legacy" }])

        commit(state, compressDraft("c2", { consumedBlockIds: [1] }), commitFor("c2"))

        const ids = composeCompressionJournal(state).map((r) => `${r.kind}:${r.createdBlockId}`).sort()
        assert.deepEqual(ids, ["exact-compress:2", "legacy-compress:1"])
        assert.equal(
            state.compressSummaries.some((s) => s.blockId === 1),
            false,
            "the cache did drop it — which is exactly why the record had to be materialized",
        )
    })
})

describe("§2.15 compression undo — the behaviour the journal exists for", () => {
    it("first-level undo stops omitting the record's messages", () => {
        const state = createSessionState()
        commit(state, compressDraft("c1"), commitFor("c1"))

        const live = replay(state, () => true)
        assert.deepEqual([...live.activeBlocks.keys()], [1])
        assert.deepEqual([...live.omittedMessageIds].sort(), ["m0", "m1"])

        // Cleanup removed the authoring part, so the commit no longer survives.
        const undone = replay(state, () => false)
        assert.deepEqual([...undone.activeBlocks.keys()], [], "the block is gone")
        assert.deepEqual([...undone.omittedMessageIds], [], "and its source re-appears")
        assert.deepEqual(undone.skippedBlockIds, [1])
    })

    it("deep stack: undoing only b2 leaves {b1}, not {b1,b2} and not {}", () => {
        // CJ-1's stated case, and the one that looks like it needs special handling and does
        // not: b2 is skipped so b1 is never removed from the active set.
        const state = createSessionState()
        commit(state, compressDraft("c1", { manageableMessageIds: ["m0"] }), commitFor("c1"))
        commit(
            state,
            compressDraft("c2", { manageableMessageIds: ["m1"], consumedBlockIds: [1] }),
            commitFor("c2"),
        )

        const both = replay(state, () => true)
        assert.deepEqual([...both.activeBlocks.keys()], [2], "b2 consumed b1")

        const undoB2 = replay(state, (partId) => partId !== "prt_c2")
        assert.deepEqual([...undoB2.activeBlocks.keys()], [1])
        assert.deepEqual([...undoB2.omittedMessageIds].sort(), ["m0"], "b2's m1 is restored")

        const undoBoth = replay(state, () => false)
        assert.deepEqual([...undoBoth.activeBlocks.keys()], [])
    })

    it("a mixed output+compression batch reverts atomically (CJ-3)", () => {
        // One queue application, one shared commit boundary: the output revision and the
        // compression record must become inactive together.
        const state = createSessionState()
        stageOperation(state, {
            tool: "prune",
            plannedDelta: 10,
            origins: new Map(),
            callIDs: ["c3"],
            authoredKey: key(0, "mix"),
        } as unknown as StagedOperationDraft)
        stageOperation(state, compressDraft("mix", { authoredKey: key(1, "mix") }))

        const msgs = messages()
        const prepared = prepareStagedQueue(state, msgs, noopLogger)
        const compiled = compileQueue(msgs, new Map(), prepared.ops, currency)
        const bound = bindCommitCandidate({
            state,
            raw: buildRawMessageIndex(msgs),
            prepared,
            plan: (compiled as { plan: UnboundComposedQueuePlan }).plan,
            commitBoundary: commitFor("mix"),
            reading: currency.reading,
            countSummaryTokens: COUNT,
        resolveRegionEvidence: NO_REGION_EVIDENCE,
        })
        installStagedQueue(state, prepared, bound)

        assert.deepEqual(
            state.outputAuthority.outputs.revisions["c3"].revisions[0].commit,
            composeCompressionJournal(state)[0].commit,
            "one commit boundary shared by both halves of the batch",
        )
        assert.deepEqual([...replay(state, () => false).activeBlocks.keys()], [])
    })

    it("C1 → undo C1 → C2 allocates b2 and never reuses b1 (CJ-2)", () => {
        const state = createSessionState()
        commit(state, compressDraft("c1"), commitFor("c1"))
        // The undo is observational — the record stays, replay simply skips it — so the
        // high-water must not hand b1 back.
        const afterUndo = messages()
        afterUndo[3].parts = afterUndo[3].parts.filter((part) => part.id !== "prt_c1")
        commit(state, compressDraft("c2", { manageableMessageIds: ["m2"] }), commitFor("c2"), afterUndo)
        assert.deepEqual(
            composeCompressionJournal(state).map((r) => r.createdBlockId),
            [1, 2],
            "the counter only ever moves forward",
        )
    })
})

describe("F-1 — a degraded commit must not resurrect a consumed exact-journaled predecessor", () => {
    // The blocker: a degraded commit writes the flat stores — where `upsertCompressedSummary`
    // DROPS the consumed predecessor — while skipping the journal writers entirely. The
    // predecessor's exact record therefore stays in `compressJournal` with nothing recording
    // its consumption, and the next replay re-adds it.
    //
    // The recorded CB-3 asymmetry reasons about the batch it declines to journal; the failure
    // is in the batch it ALREADY journaled. CJ-8's legacy bridge represents a world where NO
    // record has a commit proof; a degraded post-v4 commit creates one where some do and the
    // consumption between them is unrecorded. Those are not the same grade.
    //
    // Two shapes, and the successor's anchor decides which failure surfaces.

    it("successor anchored ELSEWHERE: the predecessor must not survive its own consumption", () => {
        const state = createSessionState()
        commit(
            state,
            compressDraft("c1", { manageableMessageIds: ["m0"], anchorMessageId: "m0" }),
            commitFor("c1"),
        )
        assert.deepEqual(
            [...replay(state, () => true).activeBlocks.keys()],
            [1],
            "precondition: b1 is active and exact-journaled",
        )

        degradedCommit(
            state,
            compressDraft("c2", {
                manageableMessageIds: ["m1"],
                anchorMessageId: "m1",
                consumedBlockIds: [1],
            }),
        )

        assert.deepEqual(
            [...replay(state, () => true).activeBlocks.keys()],
            [2],
            "b1 was consumed by b2 — it must not render alongside its own transclusion",
        )
    })

    it("successor REUSING the predecessor's anchor: the view must still render", () => {
        // The ordinary shape when a compress range begins at the block it folds in. If b1
        // resurrects, two active blocks share anchor m0 and `assertRenderable` fails closed —
        // which on the live path is a provider request that fails and keeps failing, since
        // the transform handler has no try/catch.
        const state = createSessionState()
        commit(
            state,
            compressDraft("c1", { manageableMessageIds: ["m0"], anchorMessageId: "m0" }),
            commitFor("c1"),
        )
        degradedCommit(
            state,
            compressDraft("c2", {
                manageableMessageIds: ["m1"],
                anchorMessageId: "m0",
                consumedBlockIds: [1],
            }),
        )

        assert.deepEqual([...renderView(state).activeBlocks.keys()], [2])
    })
})

/**
 * CP-ctx-054 Addendum 1 Rev3, Lane 3 item 3(d), STRENGTHENED (integration verification item 5)
 * — "use an existing exact-bind/execute fixture ... to prove a real exact
 * ExactCompressCommitRecord still carries inducedOutputIds and never outputEffects/
 * outputAuthorityCandidate. Do not leave this assertion conditional on whether an exact record
 * happens to exist."
 *
 * This file's own `commit()` helper is exactly that fixture: it drives stage -> prepare ->
 * compile -> bind -> install with an EXPLICIT, known `CommitBoundary` (`commitFor`), so it does
 * not depend on toolCtx-driven authored-key resolution the way `tests/tool-staging.test.ts`'s
 * `runCompress` harness does (that harness's toolCtx omits `messageID` entirely, which is why
 * item 3(d)'s ORIGINAL test there could only assert "no leakage across EITHER record kind" —
 * useful, real coverage of that specific fixture's own CB-3 degrade, but not an unconditional
 * exact-record proof). A fresh state with no legacy floor and a plain two-message
 * `manageableMessageIds` compress reliably produces a genuine `exact-compress` record here,
 * which is why the assertion below is a precondition (`assert.equal(..., 1, ...)`), not a
 * conditional `if`.
 */
describe("CP-ctx-054 Lane 6 — new exact records use complete output authority", () => {
    it("stage→prepare→compile→bind→install writes complete effects, never the retired flat or transient candidate shape", () => {
        const state = createSessionState()
        commit(
            state,
            compressDraft("x", { outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] } }),
            commitFor("x"),
        )

        const exactRecords = state.outputAuthority.records.filter((r) => r.kind === "exact-compress")
        assert.equal(
            exactRecords.length,
            1,
            "precondition: the commit must produce exactly one exact-compress record — not conditional",
        )
        const record = exactRecords[0] as unknown as Record<string, unknown>

        assert.ok(Array.isArray(record.outputEffects), "the live v7 record requires complete effects")
        assert.ok(
            !("inducedOutputIds" in record),
            "new records never write the frozen v6 effect schema",
        )
        assert.ok(
            !("outputAuthorityCandidate" in record),
            "the inert compile-time candidate field must never reach the installed record",
        )
    })
})
