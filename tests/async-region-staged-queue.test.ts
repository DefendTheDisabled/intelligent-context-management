import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { TEST_ORDINARY_EPOCH } from "./ordinary-epoch-fixture.js"
import {
    compileQueue,
    isBlockPrune,
    isRegionExtractDistill,
    isRegionPrune,
    regionTargetsOf,
    stageOperation,
    stagedRegionToolFor,
} from "../lib/state/staged-queue.js"
import { asyncRegionKey } from "../lib/messages/async-task-return.js"
import type {
    ActiveOutput,
    ActiveRepresentationTable,
    AuthoredMutationKey,
    SessionState,
    StagedOperation,
    StagedOperationDraft,
    StagedRegionTarget,
} from "../lib/state/types.js"

/**
 * CP-040 lane B2a — the presence-discriminated async-region staged shape.
 *
 * WHAT THIS FILE CAN AND CANNOT REACH, stated up front because the gap is a lane boundary
 * rather than an oversight.
 *
 * REACHABLE at B2a: the discriminators, `normalizeDraft`'s key-vs-label dedup, last-write-wins
 * over the sibling key domain (including its delta recomputation), domain separation from the
 * call-ID `stagedPrimaryTargets`, and `compileQueue`'s fail-closed refusal.
 *
 * NOT REACHABLE at B2a, and deliberately not faked: `beforeTokensOf`/`afterTokensOf`'s
 * complete-part valuation and `targetMessageIndexes`'s callback-message positioning. Both are
 * private and both surface only through paths the fail-closed arm blocks — compile's
 * `ordinaryPerIntent`, and apply's `perOpSummaries`. A test that constructed the operation and
 * then asserted the pair it had just written would assert its own fixture, so those claims are
 * deferred. Saying so is the honest report; writing the vacuous version would not be.
 *
 * ⚠ RE-ASSIGNED AT B3. This paragraph originally said the claims were "left to lane B3, which
 * unblocks the paths that observe them". B3 does NOT unblock them. It landed the whole commit
 * path — draft, bind, fingerprint, install — but deliberately LEFT the fail-closed arm standing,
 * because `applyManagement` mutates only `part.type === "tool"` parts and so cannot render a
 * region revision until lane B5's canonical writer exists. AT B3, `compileQueue` therefore
 * returned `{valid:false}` for a region intent and discarded the plan that computed the
 * valuation. THAT IS HISTORY: B5c opened the arm, the compiler now drafts through
 * `regionRevisionDraftsFor`, and this file's own tests below assert valid region drafts. B4's
 * durable graph landed beside it, so the two claims are no longer owed to a future lane at all.
 * The history is kept rather than deleted, and marked as history: a docblock naming a lane that
 * cannot deliver is the same defect class this wave's audit already repaired twice, and the
 * correction reads better beside the claim than in a changelog.
 */

/* ------------------------------------------------------------------------------------------ *
 * Fixtures
 * ------------------------------------------------------------------------------------------ */

function key(seq: number): AuthoredMutationKey {
    return {
        messageOrdinal: 1,
        messageCreatedAt: 200,
        messageId: "a1",
        partIndex: seq,
        partId: `prt_${seq}`,
        callId: `call_${seq}`,
    }
}

/**
 * Built through the REAL `asyncRegionKey`, never a hand-written string. A fixture key invented
 * here would drift from the production encoding silently, and the dedup tests below would then
 * be asserting agreement between two hand-written strings rather than between two real keys.
 */
function regionTarget(
    parentMessageId: string,
    partId: string,
    region: "task_result" | "task_error",
    tokens: { before: number; after: number },
    ref = `msg0042-${region}`,
): StagedRegionTarget {
    return {
        regionKey: asyncRegionKey({
            kind: "async-task-return-region",
            parentMessageId,
            partId,
            region,
        }),
        parentMessageId,
        partId,
        region,
        ref,
        beforeTokens: tokens.before,
        afterTokens: tokens.after,
    }
}

function regionPruneDraft(
    seq: number,
    regions: StagedRegionTarget[],
): Omit<StagedOperation, "seq"> {
    return {
        counterEpoch: TEST_ORDINARY_EPOCH,
        tool: "prune",
        plannedDelta: regions.reduce((sum, t) => sum + (t.beforeTokens - t.afterTokens), 0),
        origins: new Map(),
        authoredKey: key(seq),
        regions,
    } as unknown as Omit<StagedOperation, "seq">
}

function regionDistillDraft(
    seq: number,
    region: StagedRegionTarget,
    replacementText = "distilled",
): Omit<StagedOperation, "seq"> {
    return {
        counterEpoch: TEST_ORDINARY_EPOCH,
        tool: "extract-distill",
        plannedDelta: region.beforeTokens - region.afterTokens,
        origins: new Map(),
        authoredKey: key(seq),
        region,
        replacementText,
    } as unknown as Omit<StagedOperation, "seq">
}

function callIdPrune(seq: number, callIDs: string[], plannedDelta = 100): StagedOperation {
    return {
        seq,
        counterEpoch: TEST_ORDINARY_EPOCH,
        tool: "prune",
        plannedDelta,
        origins: new Map(),
        authoredKey: key(seq),
        callIDs,
    } as StagedOperation
}

function blockPrune(seq: number, blockIds: number[]): StagedOperation {
    return {
        seq,
        counterEpoch: TEST_ORDINARY_EPOCH,
        tool: "prune",
        plannedDelta: 50,
        origins: new Map(),
        authoredKey: key(seq),
        blocks: blockIds.map((blockId) => ({ blockId, anchorMessageId: `msg_anchor_${blockId}` })),
    } as StagedOperation
}

function callIdDistill(seq: number, callID: string): StagedOperation {
    return {
        seq,
        counterEpoch: TEST_ORDINARY_EPOCH,
        tool: "extract-distill",
        plannedDelta: 40,
        origins: new Map(),
        authoredKey: key(seq),
        callID,
        replacementText: "x",
        originalTokens: 60,
        replacementTokens: 20,
    } as StagedOperation
}

function freshState(): SessionState {
    return {
        stagedOps: [] as StagedOperation[],
        stagedPrimaryTargets: new Set<string>(),
        ordinaryCounterEpoch: TEST_ORDINARY_EPOCH,
        executeCompletedPendingExit: false,
        managementActivityGeneration: 0,
    } as unknown as SessionState
}

const currency = {
    ordinaryCounterId: "provider-usage",
    legacyCounterId: "legacy-test",
    ordinaryCounterEpoch: TEST_ORDINARY_EPOCH,
    reading: { kind: "provider-reading" } as any,
    overflowCounterId: "overflow-o200k",
    provider: "openai",
    model: "gpt-5.5",
    tokenizer: "o200k",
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

function view(entries: Array<[string, string]>): ActiveRepresentationTable {
    return new Map(entries.map(([callID, parent]) => [callID, activeOutput(callID, parent)]))
}

/* ------------------------------------------------------------------------------------------ *
 * 1. The discriminators
 * ------------------------------------------------------------------------------------------ */

describe("CP-040 B2a — presence discrimination is total across three prune variants", () => {
    it("each guard selects exactly one variant, and none selects another's", () => {
        const callId = callIdPrune(1, ["c1"])
        const block = blockPrune(2, [7])
        const region = { ...regionPruneDraft(3, [regionTarget("msg_a", "prt_a", "task_result", { before: 900, after: 120 })]), seq: 3 } as StagedOperation

        // All three share `tool: "prune"` — that is the design (CP-033's agent-facing-noun
        // ruling), and it is exactly why the payload discriminators must be total.
        assert.equal(callId.tool, "prune")
        assert.equal(block.tool, "prune")
        assert.equal(region.tool, "prune")

        assert.equal(isBlockPrune(callId), false)
        assert.equal(isRegionPrune(callId), false)

        assert.equal(isBlockPrune(block), true)
        assert.equal(isRegionPrune(block), false)

        assert.equal(isBlockPrune(region), false)
        assert.equal(isRegionPrune(region), true)
    })

    it("the extract-distill pair discriminates the same way", () => {
        const callId = callIdDistill(1, "c1")
        const region = { ...regionDistillDraft(2, regionTarget("msg_b", "prt_b", "task_error", { before: 400, after: 90 })), seq: 2 } as StagedOperation

        assert.equal(isRegionExtractDistill(callId), false)
        assert.equal(isRegionExtractDistill(region), true)
    })

    it("regionTargetsOf reports every region target, and none for the other variants", () => {
        const two = { ...regionPruneDraft(1, [
            regionTarget("msg_a", "prt_a", "task_result", { before: 900, after: 120 }),
            regionTarget("msg_b", "prt_b", "task_error", { before: 400, after: 90 }, "msg0043-task_error"),
        ]), seq: 1 } as StagedOperation

        assert.equal(regionTargetsOf(two).length, 2)
        assert.equal(regionTargetsOf(callIdPrune(2, ["c1", "c2"])).length, 0)
        assert.equal(regionTargetsOf(blockPrune(3, [1, 2])).length, 0)
        assert.equal(regionTargetsOf(callIdDistill(4, "c1")).length, 0)
    })
})

/* ------------------------------------------------------------------------------------------ *
 * 2. normalizeDraft — keyed on the DURABLE key, never the rendered label
 * ------------------------------------------------------------------------------------------ */

describe("CP-040 B2a — region dedup keys on regionKey, not on the rendered ref", () => {
    it("two targets sharing a regionKey collapse to one, even with different refs", () => {
        const state = freshState()
        const a = regionTarget("msg_a", "prt_a", "task_result", { before: 900, after: 120 }, "msg0042-task_result")
        const b = { ...a, ref: "msg0099-task_result" }

        const { operation } = stageOperation(state, regionPruneDraft(1, [a, b]) as StagedOperationDraft)

        assert.equal(regionTargetsOf(operation).length, 1)
    })

    it("DISCRIMINATING CONTROL: two targets sharing a ref but NOT a regionKey both survive", () => {
        // This is the half that proves the dedup is key-keyed rather than label-keyed. Were it
        // keyed on `ref`, this case would collapse to one and silently drop a real mutation on a
        // different callback. Two refs CAN coincide across a resume or fork, which is precisely
        // why `StagedRegionTarget` forbids identity from riding on the label.
        const state = freshState()
        const a = regionTarget("msg_a", "prt_a", "task_result", { before: 900, after: 120 }, "msg0042-task_result")
        const b = regionTarget("msg_b", "prt_b", "task_result", { before: 500, after: 80 }, "msg0042-task_result")

        assert.notEqual(a.regionKey, b.regionKey)
        assert.equal(a.ref, b.ref)

        const { operation } = stageOperation(state, regionPruneDraft(1, [a, b]) as StagedOperationDraft)

        assert.equal(regionTargetsOf(operation).length, 2)
    })

    it("an empty region prune is refused rather than staged", () => {
        const state = freshState()
        assert.throws(
            () => stageOperation(state, regionPruneDraft(1, []) as StagedOperationDraft),
            /no regions/,
        )
    })
})

/* ------------------------------------------------------------------------------------------ *
 * 3. Last-write-wins over the sibling key domain
 * ------------------------------------------------------------------------------------------ */

describe("CP-040 B2a — supersession runs on the region's own key domain", () => {
    it("re-staging the same region supersedes the prior operation", () => {
        const state = freshState()
        const target = regionTarget("msg_a", "prt_a", "task_result", { before: 900, after: 120 })

        stageOperation(state, regionPruneDraft(1, [target]) as StagedOperationDraft)
        const second = stageOperation(state, regionPruneDraft(2, [target]) as StagedOperationDraft)

        assert.equal(second.superseded.length, 1)
        assert.equal(second.superseded[0].removedOperation, true)
        assert.equal(state.stagedOps.length, 1)
    })

    it("extract-distill on a region supersedes a queued prune of the SAME region", () => {
        const state = freshState()
        const target = regionTarget("msg_a", "prt_a", "task_result", { before: 900, after: 120 })

        stageOperation(state, regionPruneDraft(1, [target]) as StagedOperationDraft)
        stageOperation(state, regionDistillDraft(2, target) as StagedOperationDraft)

        assert.equal(state.stagedOps.length, 1)
        assert.equal(stagedRegionToolFor(state, target.regionKey), "extract-distill")
    })

    it("PARTIAL supersession recomputes plannedDelta from the survivors", () => {
        const state = freshState()
        const a = regionTarget("msg_a", "prt_a", "task_result", { before: 900, after: 120 })
        const b = regionTarget("msg_b", "prt_b", "task_error", { before: 400, after: 90 }, "msg0043-task_error")

        // (900-120) + (400-90) = 780 + 310 = 1090
        const first = stageOperation(state, regionPruneDraft(1, [a, b]) as StagedOperationDraft)
        assert.equal(first.operation.plannedDelta, 1090)

        // Re-target only `a`. The surviving first operation must now plan `b` alone — 310.
        stageOperation(state, regionPruneDraft(2, [a]) as StagedOperationDraft)

        const survivor = state.stagedOps.find((op) => op.seq === 1)
        assert.ok(survivor, "the partially-superseded operation should survive")
        assert.equal(regionTargetsOf(survivor!).length, 1)
        assert.equal(regionTargetsOf(survivor!)[0].regionKey, b.regionKey)
        assert.equal(survivor!.plannedDelta, 310)
    })

    it("TWO-SIDED CONTROL: the call-ID path copies its stale aggregate, so 310 is a real difference", () => {
        // The incumbent defect, asserted rather than described: `removeSupersededTarget` reduces
        // `callIDs` and copies `plannedDelta` unchanged (grounding 3.2). Pinning it here proves
        // the region path's recomputation above is a genuine behavioural departure and not a
        // no-op that would pass whatever the code did. If this ever starts recomputing too, this
        // assertion fails and BOTH paths should be reconciled deliberately.
        const state = freshState()
        state.stagedOps.push(callIdPrune(1, ["c1", "c2"], 1090))
        state.stagedPrimaryTargets.add("c1")
        state.stagedPrimaryTargets.add("c2")

        stageOperation(state, {
            tool: "prune",
            plannedDelta: 780,
            origins: new Map(),
            authoredKey: key(2),
            callIDs: ["c1"],
        } as unknown as StagedOperationDraft)

        const survivor = state.stagedOps.find((op) => op.seq === 1)
        assert.ok(survivor)
        assert.equal(survivor!.plannedDelta, 1090)
    })
})

/* ------------------------------------------------------------------------------------------ *
 * 4. Domain separation
 * ------------------------------------------------------------------------------------------ */

describe("CP-040 B2a — the region key never enters the call-ID datum", () => {
    it("a staged region contributes nothing to stagedPrimaryTargets", () => {
        const state = freshState()
        const target = regionTarget("msg_a", "prt_a", "task_result", { before: 900, after: 120 })

        stageOperation(state, regionPruneDraft(1, [target]) as StagedOperationDraft)

        assert.equal(state.stagedPrimaryTargets.size, 0)
    })

    it("POSITIVE CONTROL: a staged call-ID prune DOES populate it", () => {
        // Without this the assertion above would also pass if `stagedPrimaryTargets` were simply
        // never populated by anything — an empty set proves nothing on its own.
        const state = freshState()
        stageOperation(state, {
            tool: "prune",
            plannedDelta: 100,
            origins: new Map(),
            authoredKey: key(1),
            callIDs: ["c1"],
        } as unknown as StagedOperationDraft)

        assert.deepEqual([...state.stagedPrimaryTargets], ["c1"])
    })

    it("call-ID supersession leaves a queued region operation untouched", () => {
        const state = freshState()
        const target = regionTarget("msg_a", "prt_a", "task_result", { before: 900, after: 120 })

        stageOperation(state, regionPruneDraft(1, [target]) as StagedOperationDraft)
        stageOperation(state, {
            tool: "prune",
            plannedDelta: 100,
            origins: new Map(),
            authoredKey: key(2),
            callIDs: ["c1"],
        } as unknown as StagedOperationDraft)
        stageOperation(state, {
            tool: "prune",
            plannedDelta: 100,
            origins: new Map(),
            authoredKey: key(3),
            callIDs: ["c1"],
        } as unknown as StagedOperationDraft)

        assert.equal(stagedRegionToolFor(state, target.regionKey), "prune")
        assert.ok(state.stagedOps.some((op) => isRegionPrune(op)))
    })

    it("region supersession leaves a queued call-ID operation untouched", () => {
        const state = freshState()
        const target = regionTarget("msg_a", "prt_a", "task_result", { before: 900, after: 120 })

        stageOperation(state, {
            tool: "prune",
            plannedDelta: 100,
            origins: new Map(),
            authoredKey: key(1),
            callIDs: ["c1"],
        } as unknown as StagedOperationDraft)
        stageOperation(state, regionPruneDraft(2, [target]) as StagedOperationDraft)
        stageOperation(state, regionPruneDraft(3, [target]) as StagedOperationDraft)

        assert.deepEqual([...state.stagedPrimaryTargets], ["c1"])
        assert.equal(state.stagedOps.filter((op) => isRegionPrune(op)).length, 1)
    })
})

/* ------------------------------------------------------------------------------------------ *
 * 5. compileQueue DRAFTS a region revision — the lane boundary, opened
 *
 * These five replace the four that pinned the lane boundary's refusal. The refusal was never the
 * property worth keeping; the property was "a region operation never reaches commit without a
 * draft behind it", and B2a enforced it by refusing everything because no draft could yet be
 * honoured. Lane B5 satisfies the same property the other way round — every region operation now
 * produces a real revision draft that bind, the fingerprint and install carry, and that
 * `apply-management.ts#writeCanonicalAsyncRegions` renders into the request.
 *
 * The one that did NOT change is the positive control, and it is still load-bearing for the same
 * reason: it proves the compiler reaches a valid plan through this exact fixture, so a verdict
 * about the region half is about the region and not about a broken currency or empty view.
 *
 * The fail-closed guarantee survives too, at its proper scope — the last test below. An
 * UNMINTABLE region target still disables the whole plan, because `regionRevisionDraftsFor`
 * throws rather than skipping and `compileQueue` is a total compiler.
 * ------------------------------------------------------------------------------------------ */

describe("CP-040 B5 — a region intent drafts a revision the commit can carry", () => {
    const regionOp = (seq: number) =>
        ({
            ...regionPruneDraft(seq, [
                regionTarget("msg_a", "prt_a", "task_result", { before: 900, after: 120 }),
            ]),
            seq,
        }) as StagedOperation

    it("a region prune compiles to a valid plan carrying a prune revision draft", () => {
        const result = compileQueue([], view([]), [regionOp(1)], currency as any)

        assert.equal(result.valid, true, "the lane boundary is open — a region op now compiles")
        if (!result.valid || result.empty) assert.fail("a region-only queue must produce a plan")

        const drafts = result.plan.commitDraft.regionRevisionDrafts
        assert.equal(drafts.length, 1, "exactly one draft per region target")
        assert.equal(drafts[0].target.parentMessageId, "msg_a")
        assert.equal(drafts[0].target.partId, "prt_a")
        assert.equal(drafts[0].target.region, "task_result")
        assert.equal(drafts[0].representation.kind, "prune")
        assert.equal(drafts[0].source, "prune")
        // This region intent is counted/record-producing. Its authored key is what bind sorts
        // by and CJ-1 replays from, so compileQueue gates it before constructing this draft.
        assert.ok(drafts[0].authoredKey, "the draft carries its §2.14 authored key")
    })

    it("a region extract-distill drafts its replacement text", () => {
        const op = {
            ...regionDistillDraft(1, regionTarget("msg_a", "prt_a", "task_result", { before: 900, after: 120 })),
            seq: 1,
        } as StagedOperation
        const result = compileQueue([], view([]), [op], currency as any)

        assert.equal(result.valid, true)
        if (!result.valid || result.empty) assert.fail("a region-only queue must produce a plan")

        const drafts = result.plan.commitDraft.regionRevisionDrafts
        assert.equal(drafts.length, 1)
        assert.equal(drafts[0].representation.kind, "extract-distill")
        assert.equal(drafts[0].source, "extract-distill")
        assert.ok(
            typeof (drafts[0].representation as { text?: string }).text === "string",
            "an extract-distill revision carries the authored body, not a stub",
        )
    })

    it("POSITIVE CONTROL: the same fixture with a call-ID prune compiles and drafts a revision", () => {
        // THE LOAD-BEARING CONTROL. Without it, `valid: false` above is equally consistent with a
        // broken fixture — an unusable currency, an empty active view, a missing authored key.
        // This proves the compiler reaches a valid plan through this exact fixture, so the
        // refusal is about the REGION and nothing else.
        const result = compileQueue([], view([["c1", "msg_a"]]), [callIdPrune(1, ["c1"])], currency as any)

        assert.equal(result.valid, true)
        if (!result.valid || result.empty) {
            assert.fail("the control must produce a non-empty valid plan")
        }
        assert.equal(result.plan.commitDraft.outputRevisionDrafts.length, 1)
        assert.equal(result.plan.commitDraft.outputRevisionDrafts[0].callID, "c1")
    })

    it("a MIXED queue commits BOTH halves in one plan, under one boundary", () => {
        // The inverse of what this fixture used to assert, and the more valuable property now:
        // 10.5 requires a mixed tool-output + async-body execution to share ONE apply boundary
        // and replay whole. Both drafts land in the SAME `commitDraft`, so bind gives them the
        // same batch boundary and install applies them as one transformation.
        const result = compileQueue(
            [],
            view([["c1", "msg_a"]]),
            [callIdPrune(1, ["c1"]), regionOp(2)],
            currency as any,
        )

        assert.equal(result.valid, true)
        if (!result.valid || result.empty) assert.fail("a mixed queue must produce a plan")

        assert.equal(
            result.plan.commitDraft.outputRevisionDrafts.length,
            1,
            "the call-ID half drafts an output revision",
        )
        assert.equal(
            result.plan.commitDraft.regionRevisionDrafts.length,
            1,
            "the region half drafts a region revision - in the SAME commit draft",
        )
    })

    it("FAIL-CLOSED SURVIVES: an unmintable region target still disables the whole plan", () => {
        // The lane boundary's actual guarantee, at its proper scope. The boundary was never worth
        // keeping for its own sake - the property was "a region operation never reaches commit
        // without a draft behind it", and this is where that property still bites.
        //
        // `regionRevisionDraftsFor` THROWS on a target naming a tag outside the exposed set rather
        // than skipping it, and compileQueue is a total compiler that converts the throw into
        // `{valid:false}`. Skipping would be the phantom-saving defect by a quieter route:
        // `finalSignedDelta` still counts the operation's `plannedDelta`, so the agent would be
        // credited a saving no record can deliver - which is exactly what B3 measured when the arm
        // was removed prematurely.
        const unmintable = {
            ...regionPruneDraft(1, [
                regionTarget("msg_a", "prt_a", "not_a_real_tag" as any, { before: 900, after: 120 }),
            ]),
            seq: 1,
        } as StagedOperation

        const result = compileQueue([], view([]), [unmintable], currency as any)

        assert.equal(result.valid, false, "an unmintable target cannot reach commit")
        if (result.valid) return
        assert.ok(!("plan" in result), "an invalid result carries no plan to partially apply")
    })
})
