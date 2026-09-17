import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    createTestSessionState as createSessionState,
    TEST_ORDINARY_EPOCH,
} from "./ordinary-epoch-fixture.js"
import {
    bindCommitCandidate,
    resolveRequestTailBoundary,
    UnboundDraftError,
} from "../lib/state/bind.js"
import { composeCompressionJournal } from "../lib/state/compress-journal.js"
import {
    authoredKeyId,
    compareAuthoredKeys,
    compileQueue,
    prepareStagedQueue,
    stageOperation,
    installStagedQueue,
} from "../lib/state/staged-queue.js"
import { seedCurrentLegacyBlocks } from "./output-authority-fixtures.js"
import { CompressionGraphError } from "../lib/state/compress-journal.js"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import { createCertifiedSiblingValuer } from "../lib/messages/certified-closure-valuation.js"
import { computeOrderedPartIdsFingerprint } from "../lib/state/fingerprints.js"
import type {
    ActiveOutput,
    ActiveRepresentationTable,
    AuthoredMutationKey,
    CommitBoundary,
    ExactCompressCommitRecord,
    ProviderReadingIdentity,
    SessionState,
    StagedOperationDraft,
    UnboundComposedQueuePlan,
    WithParts,
} from "../lib/state/types.js"

/**
 * CP-038 §6.1 steps (4)-(11) — bind.
 *
 * These drive the REAL producers (`stageOperation` → `prepareStagedQueue` → `compileQueue`)
 * rather than hand-built fixtures, because the seam bind actually has to get right is the
 * one BETWEEN them: the compiler emits boundary/ID-free drafts keyed by authored key, the
 * preparer allocates real block IDs keyed by `seq`, and bind must rejoin them. A fixture
 * that hand-fed both halves would assert bind against my own idea of that seam instead of
 * against the producers'.
 */

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }

const COUNT = (bytes: string): number => Math.ceil(bytes.length / 4)
/**
 * CP-040 §3.5.1 — bind's region-evidence resolver, for cases that stage no region drafts.
 *
 * UNREACHABLE in every case in this file: `bindCommitCandidate` calls it only while iterating
 * `plan.commitDraft.regionRevisionDrafts`, which is empty here. So this is not a vacuous GATE —
 * it never adjudicates anything — it is the required shape of an argument no case exercises.
 * That region evidence actually resolves, and that bind fails closed when it does not, is proven
 * in async-region-bind with a real classified callback.
 */
const NO_REGION_EVIDENCE = () => null

function key(messageOrdinal: number, partIndex: number, suffix: string): AuthoredMutationKey {
    return {
        messageOrdinal,
        messageCreatedAt: 1_000 + messageOrdinal,
        messageId: `m${messageOrdinal}`,
        partIndex,
        partId: `prt_${suffix}`,
        callId: `call_${suffix}`,
    }
}

function toolPart(callID: string, id = `p_${callID}`) {
    return { type: "tool", id, tool: "read", callID, state: { status: "completed", output: "x" } }
}

function message(id: string, created: number, parts: any[], role = "assistant"): WithParts {
    return { info: { id, role, time: { created } }, parts } as unknown as WithParts
}

/** Four messages: m0 … m3, each carrying one tool call, in chronological order. */
function baseMessages(): WithParts[] {
    return [
        message("m0", 100, [toolPart("c0")]),
        message("m1", 200, [toolPart("c1")]),
        message("m2", 300, [toolPart("c2")]),
        message("m3", 400, [toolPart("c3"), toolPart("call_exec", "prt_exec")]),
    ]
}

function activeOutput(callID: string, parentMessageId: string): ActiveOutput {
    return {
        kind: "raw-terminal",
        source: "raw",
        form: "ordinary-completed",
        address: { callID, parentMessageId, partId: `p_${callID}` },
        canonicalPart: {} as any,
    } as ActiveOutput
}

function activeView(entries: Array<[string, string]>): ActiveRepresentationTable {
    return new Map(entries.map(([callID, parent]) => [callID, activeOutput(callID, parent)]))
}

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

const READING: ProviderReadingIdentity = {
    messageId: "m1",
    stepFinishPartId: "sf1",
    timeCreated: 200,
}

const COMMIT: CommitBoundary = {
    kind: "tool-call",
    messageId: "m3",
    partId: "prt_exec",
    callId: "call_exec",
}

function compressDraft(over: Partial<Record<string, unknown>> = {}): StagedOperationDraft {
    return {
        tool: "compress",
        plannedDelta: 900,
        origins: new Map(),
        // Required: `compileQueue` fails a draft closed without one (§2.14 Strain-1), so a
        // fixture omitting it exercises the compiler's guard rather than bind.
        authoredKey: key(3, 0, "cmp"),
        anchorMessageId: "m2",
        expandedSummary: "SUMMARY BODY",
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

/** Stage → prepare → compile → bind, using the production path throughout. */
function bindFrom(
    state: SessionState,
    drafts: StagedOperationDraft[],
    opts: {
        messages?: WithParts[]
        view?: ActiveRepresentationTable
        reading?: ProviderReadingIdentity | null
        commit?: CommitBoundary
    } = {},
) {
    const messages = opts.messages ?? baseMessages()
    for (const draft of drafts) stageOperation(state, draft)
    const prepared = prepareStagedQueue(state, messages, noopLogger)
    const compiled = compileQueue(messages, opts.view ?? activeView([]), prepared.ops, currency)
    assert.equal(compiled.valid, true)
    assert.equal((compiled as { empty: boolean }).empty, false)
    const plan = (compiled as { plan: UnboundComposedQueuePlan }).plan
    const raw = buildRawMessageIndex(messages)
    return {
        prepared,
        plan,
        raw,
        bound: bindCommitCandidate({
            state,
            raw,
            prepared,
            plan,
            commitBoundary: opts.commit ?? COMMIT,
            reading: opts.reading === undefined ? READING : opts.reading,
            countSummaryTokens: COUNT,
            // CP-ctx-058 §5.3 step 4 — the REAL valuer over this fixture's own state and
            // messages, not a synthetic re-implementation of the arithmetic under test. Bind
            // fails closed without one whenever the certifier produced a surviving sibling, so
            // supplying it here is what lets the CI-1 case reach its assertions at all.
            valueCertifiedSiblings: createCertifiedSiblingValuer(state, messages),
            resolveRegionEvidence: NO_REGION_EVIDENCE,
        }),
    }
}

// ---------------------------------------------------------------------------

describe("§2.14 authored order", () => {
    it("orders by (messageOrdinal, partIndex, partId, callId), in that precedence", () => {
        assert.ok(compareAuthoredKeys(key(1, 9, "a"), key(2, 0, "b")) < 0, "ordinal dominates partIndex")
        assert.ok(compareAuthoredKeys(key(2, 0, "a"), key(2, 1, "b")) < 0, "partIndex before ids")
        const samePosition = (partId: string, callId: string): AuthoredMutationKey => ({
            messageOrdinal: 2,
            messageCreatedAt: 1,
            messageId: "m2",
            partIndex: 0,
            partId,
            callId,
        })
        assert.ok(compareAuthoredKeys(samePosition("a", "z"), samePosition("b", "a")) < 0)
        assert.ok(compareAuthoredKeys(samePosition("a", "a"), samePosition("a", "b")) < 0)
        assert.equal(compareAuthoredKeys(key(1, 1, "x"), key(1, 1, "x")), 0)
    })

    it("authoredKeyId separates fields so no two distinct keys collide by concatenation", () => {
        // The positive control: without a separator, (ordinal 1, partIndex 12) and
        // (ordinal 11, partIndex 2) would both render "112".
        assert.notEqual(authoredKeyId(key(1, 12, "a")), authoredKeyId(key(11, 2, "a")))
        assert.equal(authoredKeyId(key(1, 12, "a")), authoredKeyId(key(1, 12, "a")))
    })
})

describe("CB-4 request-tail boundary", () => {
    it("selects the newest message by (time.created, id) and fingerprints its ordered part ids", () => {
        const msgs = [
            message("m9", 100, [toolPart("cA", "pA")]),
            message("m1", 400, [toolPart("cB", "pB"), toolPart("cC", "pC")]),
        ]
        const boundary = resolveRequestTailBoundary(msgs)!
        assert.equal(boundary.messageId, "m1", "newest by created, not by id order or array position")
        assert.equal(boundary.tailPartId, "pC")
        assert.equal(boundary.tailPartIndex, 1)
        assert.equal(
            boundary.orderedPartIdsFingerprint,
            computeOrderedPartIdsFingerprint(["pB", "pC"]),
        )
    })

    it("breaks a created-time tie by id", () => {
        const boundary = resolveRequestTailBoundary([
            message("mA", 400, [toolPart("c1", "p1")]),
            message("mB", 400, [toolPart("c2", "p2")]),
        ])!
        assert.equal(boundary.messageId, "mB")
    })

    it("fails closed (null) when the tail sequence cannot be proven", () => {
        assert.equal(resolveRequestTailBoundary([]), null, "no messages")
        assert.equal(resolveRequestTailBoundary([message("m1", 1, [])]), null, "no parts")
        assert.equal(
            resolveRequestTailBoundary([message("m1", 1, [{ type: "text", text: "hi" }])]),
            null,
            "an unidentifiable part makes the sequence unprovable",
        )
        // Positive control: the same shape WITH an id resolves, so the nulls above are the
        // guard firing rather than the helper being inert.
        assert.notEqual(
            resolveRequestTailBoundary([message("m1", 1, [{ type: "text", id: "t1", text: "hi" }])]),
            null,
        )
    })
})

describe("journal composition after the Lane-6 authority cutover", () => {
    it("composes only journal records, not extra derived summary cache entries", () => {
        const state = createSessionState()
        seedCurrentLegacyBlocks(state, [{ blockId: 2, anchorMessageId: "m1", summary: "S2" }])
        state.compressSummaries = [
            { blockId: 1, anchorMessageId: "m0", summary: "S1" },
            { blockId: 2, anchorMessageId: "m1", summary: "S2" },
        ]
        const composed = composeCompressionJournal(state)
        assert.deepEqual(
            composed.map((r) => r.createdBlockId).sort(),
            [2],
            "b2 appears once; stale cache-only b1 creates no authority",
        )
        assert.equal(composed.filter((r) => r.createdBlockId === 2).length, 1)
    })

    it("negative control: a cache-only summary creates no block", () => {
        const state = createSessionState()
        state.compressSummaries = [{ blockId: 1, anchorMessageId: "m0", summary: "S1" }]
        assert.equal(composeCompressionJournal(state).length, 0)
    })
})

describe("§6.1 bind — allocation, bytes, and order", () => {
    it("attaches the allocated real ID and the exact real-ID summary bytes", () => {
        const state = createSessionState()
        const { bound } = bindFrom(state, [compressDraft()])
        assert.equal(bound.compressRecords.length, 1)
        const record = bound.compressRecords[0]
        assert.equal(record.createdBlockId, 1)
        assert.match(record.storedSummary, /b1/, "header carries the REAL id")
        assert.doesNotMatch(
            record.storedSummary,
            /999999/,
            "never the staged 999999 placeholder estimate (§6.1 real-ID effects)",
        )
        assert.equal(record.commit, bound.commitBoundary, "CJ-3: the shared commit boundary")
    })

    it("orders intent keys by authored position even when staging (seq) order differs", () => {
        const state = createSessionState()
        // Staged LATER but authored EARLIER: seq order and authored order disagree, which is
        // the only condition under which step (6) is observable at all.
        stageOperation(state, {
            tool: "prune",
            plannedDelta: 10,
            origins: new Map(),
            callIDs: ["c3"],
            authoredKey: key(3, 0, "late"),
        } as unknown as StagedOperationDraft)
        stageOperation(state, {
            tool: "prune",
            plannedDelta: 10,
            origins: new Map(),
            callIDs: ["c0"],
            authoredKey: key(0, 0, "early"),
        } as unknown as StagedOperationDraft)

        const messages = baseMessages()
        const prepared = prepareStagedQueue(state, messages, noopLogger)
        const compiled = compileQueue(messages, activeView([]), prepared.ops, currency)
        const plan = (compiled as { plan: UnboundComposedQueuePlan }).plan
        const bound = bindCommitCandidate({
            state,
            raw: buildRawMessageIndex(messages),
            prepared,
            plan,
            commitBoundary: COMMIT,
            reading: READING,
            countSummaryTokens: COUNT,
            resolveRegionEvidence: NO_REGION_EVIDENCE,
        })

        assert.deepEqual(
            bound.orderedIntentKeys.map((k) => k.callId),
            ["call_early", "call_late"],
            "authored order, not arrival order",
        )
        assert.deepEqual(
            bound.outputRevisions.map((r) => r.callID),
            ["c0", "c3"],
            "revisions follow the same authored order",
        )
    })

    it("deduplicates one authored key that yields several target revisions", () => {
        const state = createSessionState()
        const { bound } = bindFrom(state, [
            {
                tool: "prune",
                plannedDelta: 10,
                origins: new Map(),
                callIDs: ["c0", "c1"],
                authoredKey: key(3, 0, "multi"),
            } as unknown as StagedOperationDraft,
        ])
        assert.equal(bound.outputRevisions.length, 2, "one key, two target-bearing revisions")
        assert.equal(bound.orderedIntentKeys.length, 1, "…but one intent key")
        assert.deepEqual(
            bound.outputRevisions.map((r) => r.callID),
            ["c0", "c1"],
        )
        for (const entry of bound.outputRevisions) {
            assert.equal(entry.revision.source, "prune")
            assert.deepEqual(entry.revision.authoredKey, key(3, 0, "multi"))
        }
    })
})

describe("§6.1 step 9 — recomputed sets", () => {
    it("CJ-4.2: inherits omissions from consumed blocks", () => {
        const state = createSessionState()
        // A pre-existing exact record that omitted m0, consumed by the new compress.
        const prior = bindFrom(state, [compressDraft({ authoredKey: key(0, 0, "prior"),
            manageableMessageIds: ["m0"], anchorMessageId: "m0" })], {
            commit: { kind: "tool-call", messageId: "m0", partId: "p_c0", callId: "c0" },
        })
        installStagedQueue(state, prior.prepared, prior.bound)

        const { bound } = bindFrom(state, [
            compressDraft({ consumedBlockIds: [1], manageableMessageIds: ["m1", "m2"] }),
        ])
        const record = bound.compressRecords[0]
        assert.deepEqual(
            [...record.omittedMessageIds].sort(),
            ["m0", "m1", "m2"],
            "direct removals ∪ inherited omissions",
        )
        assert.deepEqual(record.consumedBlocks.map((e) => e.blockId), [1])
        assert.equal(record.consumedBlocks[0].producerKind, "exact-compress")
        assert.deepEqual(
            record.marginallyNewlyOmittedMessageIds.sort(),
            ["m1", "m2"],
            "m0 was already omitted pre-commit, so it is not newly omitted",
        )
    })

    it("fails closed when a consumed block has no journal record (CJ-4.4)", () => {
        const state = createSessionState()
        state.outputAuthority.nextCompressBlockId = 9
        assert.throws(
            () => bindFrom(state, [compressDraft({ consumedBlockIds: [7] })]),
            UnboundDraftError,
        )
    })

    it("CI-1: induces revisions only for outputs whose parent is RETAINED", () => {
        const state = createSessionState()
        // c0 is preserved; its eligible sibling lives in retained m0. c1's parent is removed.
        const raw = baseMessages()
        raw[0].parts.push(toolPart("sibling") as unknown as WithParts["parts"][number])
        const { bound } = bindFrom(
            state,
            [
                compressDraft({
                    manageableToolIds: ["sibling", "c1"],
                    manageableMessageIds: ["m1"],
                    preserveCallIds: ["c0"],
                }),
            ],
            { messages: raw, view: activeView([["sibling", "m0"], ["c1", "m1"]]) },
        )
        // CP-ctx-058 §5.3 step 4 — PREMISE: the certified closure is genuinely VALUED here, and
        // its sign is the growth direction. The sibling's body is replaced by an induced prune
        // stub 8 tokens LARGER than it, so this batch costs 8 rather than saving. A zero would
        // mean the valuer silently declined the occurrence, and none of the dispositional
        // assertions below could tell that apart from a correct run.
        //
        // CP-ctx-058 L6b — this used to assert `{ordinary: -8, legacy: -8}` and carried a note
        // explaining that BOTH CURRENCIES COINCIDE here without that being a collapse:
        // `createTestSessionState` resolves an UNREGISTERED identity, so the ordinary counter WAS
        // the legacy counter and `pairedBodyCounter` returned one number for both by construction.
        // §5.5 row 3 retires the pair and `CertifiedSiblingDelta` is now a scalar, so the
        // coincidence has nothing left to explain.
        //
        // A SILENT SITE, and one neither instrument caught: `assert.deepEqual` accepts `unknown`
        // so tsc reported nothing, and the pair appeared as object-literal PROPERTY DEFINITIONS
        // rather than accesses, so a `\.ordinary\b|\.legacy\b` sweep missed it too.
        const measured = [...bound.siblingDeltasBySeq.values()][0]
        assert.equal(measured, -8, "the certified sibling is valued, and valued as GROWTH")
        const record = bound.compressRecords[0]
        assert.deepEqual(record.retainedMessageIds, ["m0"])
        assert.deepEqual(record.outputEffects.filter((effect) => effect.disposition === "surviving-revision").map((effect) => effect.callId), ["sibling"], "only the retained parent's eligible sibling")
        const induced = bound.outputRevisions.filter((r) => r.revision.source === "compress-induced")
        assert.deepEqual(induced.map((r) => r.callID), ["sibling"])
        assert.equal(induced[0].revision.representation.kind, "prune")
        // Negative control, same fixture minus the preserve: nothing is retained, so nothing
        // is induced — proving the assertion above tracks retention rather than membership.
        const bare = createSessionState()
        const { bound: b2 } = bindFrom(
            bare,
            [compressDraft({ manageableToolIds: ["c0", "c1"], manageableMessageIds: ["m0", "m1"] })],
            { view: activeView([["c0", "m0"], ["c1", "m1"]]) },
        )
        assert.deepEqual(b2.compressRecords[0].outputEffects.filter((effect) => effect.disposition === "surviving-revision"), [])
        assert.equal(
            b2.outputRevisions.filter((r) => r.revision.source === "compress-induced").length,
            0,
        )
    })
})

describe("§6.1 step 9 — both currencies", () => {
    it("corrects the ordinary currency off the exact bound bytes, not the 999999 estimate", () => {
        const state = createSessionState()
        const { plan, bound } = bindFrom(state, [compressDraft()])
        const boundSummaryTokens = COUNT(bound.compressRecords[0].storedSummary)
        assert.equal(
            bound.ordinaryEffects.finalSignedDelta,
            plan.ordinaryEffects.finalSignedDelta - (boundSummaryTokens - 50),
            "the correction is exactly (real-ID bytes − staged placeholder estimate)",
        )
        assert.equal(
            bound.ordinaryEffects.baselineDelta,
            bound.ordinaryEffects.finalSignedDelta,
            "baseline follows the corrected signed total",
        )
        assert.notEqual(
            bound.ordinaryEffects.finalSignedDelta,
            plan.ordinaryEffects.finalSignedDelta,
            "…and it genuinely differs, so the assertion above is not vacuous",
        )
    })

    it("splits overflow effects pre/post-reading against the BOUND reading", () => {
        const state = createSessionState()
        // Prune c0 (in m0, before the m1 reading) and c3 (in m3, after it).
        const { bound } = bindFrom(state, [
            {
                tool: "prune",
                plannedDelta: 40,
                origins: new Map(),
                callIDs: ["c0"],
                authoredKey: key(3, 0, "pre"),
            } as unknown as StagedOperationDraft,
            {
                tool: "prune",
                plannedDelta: 70,
                origins: new Map(),
                callIDs: ["c3"],
                authoredKey: key(3, 1, "post"),
            } as unknown as StagedOperationDraft,
        ])
        assert.equal(bound.overflowEffects.preReadingDelta, 40)
        assert.equal(bound.overflowEffects.postReadingDelta, 70)
        assert.deepEqual(bound.overflowEffects.projectionBase, {
            kind: "provider-reading",
            reading: READING,
        })
        assert.equal(
            bound.overflowEffects.conservativeGrowthCharge,
            0,
            // F-18 — zero because bind never SELECTS a larger predecessor, which is the only
            // thing §9.4's charge answers. NOT because forward operations cannot grow the
            // view: `plannedDelta` is signed and a distillation can exceed its original, so
            // the old wording here ("nothing it applies can grow the view") pinned a false
            // premise in the suite, where §15 step 7 would have inherited it as settled.
            // Forward growth is charged — signed, in `postReadingDelta`, asserted above.
            "bind performs no undo, so §9.4's larger-predecessor charge does not arise",
        )
    })

    it("with no usable reading, everything is post-reading over a non-commit base", () => {
        const state = createSessionState()
        const { bound } = bindFrom(
            state,
            [
                {
                    tool: "prune",
                    plannedDelta: 40,
                    origins: new Map(),
                    callIDs: ["c0"],
                    authoredKey: key(3, 0, "pre"),
                } as unknown as StagedOperationDraft,
            ],
            { reading: null },
        )
        assert.equal(bound.overflowEffects.preReadingDelta, 0)
        assert.equal(bound.overflowEffects.postReadingDelta, 40)
        assert.deepEqual(bound.overflowEffects.projectionBase, { kind: "current-active-view" })
    })
})

describe("§6.1 steps 10-11 — validation and fingerprints", () => {
    it("runs the loader's own graph validator on the binder side", () => {
        const state = createSessionState()
        // A record already holding b1 while the high-water still says the next id is 1 forces
        // the allocator to collide, which CJ-4 must reject rather than persist.
        seedCurrentLegacyBlocks(state, [{ blockId: 1, anchorMessageId: "m0", summary: "S" }])
        state.outputAuthority.nextCompressBlockId = 1
        const { bound } = bindFrom(state, [compressDraft()])
        // The anti-collision floor moved allocation past the live block instead of colliding.
        assert.equal(bound.compressRecords[0].createdBlockId, 2)
    })

    it("rejects a candidate whose graph is malformed", () => {
        const state = createSessionState()
        seedCurrentLegacyBlocks(state, [
            { blockId: 5, anchorMessageId: "m0", summary: "S5" },
            { blockId: 5, anchorMessageId: "m1", summary: "S5-dupe" },
        ])
        assert.throws(() => bindFrom(state, [compressDraft()]), CompressionGraphError)
    })

    it("binds a deterministic fingerprint and wires it into every record's origin proof", () => {
        const runOnce = () => bindFrom(createSessionState(), [compressDraft()]).bound
        const a = runOnce()
        const b = runOnce()
        assert.equal(a.boundFingerprint, b.boundFingerprint, "deterministic across runs")
        assert.match(a.boundFingerprint, /^[0-9a-f]{64}$/)
        for (const record of a.compressRecords) {
            assert.deepEqual(record.originProof, {
                kind: "bound-candidate",
                originBoundFingerprint: a.boundFingerprint,
            })
            assert.match(record.recordIntegrityFingerprint, /^[0-9a-f]{64}$/)
        }
    })

    it("the fingerprint tracks the commit boundary", () => {
        const a = bindFrom(createSessionState(), [compressDraft()]).bound
        const b = bindFrom(createSessionState(), [compressDraft()], {
            commit: { kind: "tool-call", messageId: "m3", partId: "prt_other", callId: "call_other" },
        }).bound
        assert.notEqual(a.boundFingerprint, b.boundFingerprint)
    })

    it("captures CP-042's phase-lifecycle generation, under its own name (G-03)", () => {
        // The field carries `managementActivityGeneration` and is now NAMED for it. While it
        // was called `sourceGeneration`, this same assertion read as though it proved plan
        // identity was captured; CP-038 §5.3 says the two "neither substitutes for the
        // other", so the old name made the assertion quietly claim the opposite of the truth.
        // True plan identity rides with `composedPlan`, which this sub-wave does not build.
        const state = createSessionState()
        const { bound } = bindFrom(state, [compressDraft()])
        assert.equal(bound.managementActivityGeneration, state.managementActivityGeneration)
    })
})

// ===========================================================================
// CP-033 §4.5 — bound removal records, and the anchor-driven placement splits
// ===========================================================================

/** A state whose blocks are journaled, so `recordByBlockId` can resolve each producer. */
function stateWithJournaledBlocks(ids: number[]): SessionState {
    const state = createSessionState()
    seedCurrentLegacyBlocks(state, ids.map((id) => ({
        blockId: id,
        anchorMessageId: `m${id - 1}`,
        summary: `S${id}`,
    })))
    return state
}

const blockPruneDraft = (
    blocks: Array<{ blockId: number; anchorMessageId: string }>,
    over: Record<string, unknown> = {},
): StagedOperationDraft =>
    ({
        tool: "prune",
        blocks,
        plannedDelta: 120,
        origins: new Map(),
        authoredKey: key(3, 0, "prn"),
        ...over,
    }) as unknown as StagedOperationDraft

describe("CP-033 §4.5 — bind constructs the removal record", () => {
    it("ONE record per authored call, with one edge per block removed", () => {
        // The multi-block topology `types.ts` documents: `prune b1 b2` is a single authored act,
        // so it yields ONE record with TWO edges — not two records. Undo is per record, so
        // splitting it would let a partial undo produce a state the agent never authored.
        const state = stateWithJournaledBlocks([1, 2])
        const { bound } = bindFrom(state, [
            blockPruneDraft([
                { blockId: 1, anchorMessageId: "m0" },
                { blockId: 2, anchorMessageId: "m1" },
            ]),
        ])

        assert.equal(bound.removalRecords.length, 1, "one record per authored call")
        const record = bound.removalRecords[0]
        assert.equal(record.kind, "block-removal")
        assert.deepEqual(
            record.consumedBlocks.map((edge) => edge.blockId).sort(),
            [1, 2],
            "one edge per block removed",
        )
        // Allocated from the monotonic high-water, above every edge it consumes so the
        // forward-edge rule holds.
        assert.ok(record.createdBlockId > 2, "allocated above its consumed edges")
        // Sealed: an unsealed record reaching the journal is the F-22 defect.
        assert.notEqual(record.recordIntegrityFingerprint, "")
        assert.equal(record.originProof.kind, "bound-candidate")
        assert.notEqual((record.originProof as any).originBoundFingerprint, "")
        // It creates no block, so it contributes nothing to the compress records.
        assert.equal(bound.compressRecords.length, 0)
    })

    it("POSITIVE CONTROL: a single-block call yields one record with one edge", () => {
        const state = stateWithJournaledBlocks([1])
        const { bound } = bindFrom(state, [blockPruneDraft([{ blockId: 1, anchorMessageId: "m0" }])])

        assert.equal(bound.removalRecords.length, 1)
        assert.deepEqual(bound.removalRecords[0].consumedBlocks.map((e) => e.blockId), [1])
    })

    it("refuses to bind a removal whose target has no journal record (CJ-4.4)", () => {
        // Fail-closed: the graph would be unclosable, so this must throw at bind rather than
        // produce a record naming a producer replay cannot find.
        const state = stateWithJournaledBlocks([1])
        assert.throws(
            () => bindFrom(state, [blockPruneDraft([{ blockId: 9, anchorMessageId: "m0" }])]),
            /has no .*journal record|CJ-4\.4/,
        )
    })
})

describe("CP-033 §4.5 (M-1) — a block prune is placed by its ANCHOR in both splits", () => {
    // Source-correct but previously unpinned. A regression deleting either branch would be
    // SILENT under a green suite, because the fallback is `false` — the conservative direction,
    // which breaks no assertion. Both splits must agree, or one batch would be charged
    // pre-reading in one currency and post-reading in the other.
    /**
     * `baseMessages()` carries NO token usage, so `findLastTokenizedAssistantIndex` returns -1
     * and `isPreAnchorOperation` short-circuits to `false` for every operation. A pair built on
     * it would have "passed" while discriminating nothing — the trap this program keeps paying
     * for. These messages give m2 real usage, so the anchor index is 2 and position decides.
     */
    function anchoredMessages(): WithParts[] {
        const messages = baseMessages()
        ;(messages[2].info as any).tokens = { input: 10, output: 5, reasoning: 0, cache: {} }
        return messages
    }

    it("ordinary split: an anchor at or before the tokenized anchor is charged pre-anchor", () => {
        const state = stateWithJournaledBlocks([1])
        stageOperation(state, blockPruneDraft([{ blockId: 1, anchorMessageId: "m0" }]))
        const prepared = prepareStagedQueue(state, anchoredMessages(), noopLogger)

        assert.equal(prepared.candidate.preAnchorDelta, 120, "placed by its anchor, m0")
        assert.equal(prepared.candidate.postAnchorDelta, 0)
    })

    it("POSITIVE CONTROL: an anchor after the tokenized anchor is charged post-anchor", () => {
        // Discriminates on POSITION, against the same fixture — so the pair cannot both pass
        // by the anchor being unresolvable.
        const state = stateWithJournaledBlocks([1])
        stageOperation(state, blockPruneDraft([{ blockId: 1, anchorMessageId: "m3" }]))
        const prepared = prepareStagedQueue(state, anchoredMessages(), noopLogger)

        assert.equal(prepared.candidate.preAnchorDelta, 0)
        assert.equal(prepared.candidate.postAnchorDelta, 120)
    })

    it("overflow split: the anchor decides pre/post-reading too", () => {
        const state = stateWithJournaledBlocks([1])
        const { bound } = bindFrom(state, [blockPruneDraft([{ blockId: 1, anchorMessageId: "m0" }])], {
            reading: READING,
        })
        const entry = Object.values(bound.overflowEffects.perIntent)[0]

        // m0 precedes the reading's message m1, so the removal reduces the ESTABLISHED base.
        assert.equal(entry.preReading, 120, "placed by its anchor in the overflow currency")
        assert.equal(entry.postReading, 0)
    })

    it("POSITIVE CONTROL: an anchor after the reading is charged post-reading", () => {
        const state = stateWithJournaledBlocks([1])
        const { bound } = bindFrom(state, [blockPruneDraft([{ blockId: 1, anchorMessageId: "m3" }])], {
            reading: READING,
        })
        const entry = Object.values(bound.overflowEffects.perIntent)[0]

        assert.equal(entry.preReading, 0)
        assert.equal(entry.postReading, 120)
    })
})
