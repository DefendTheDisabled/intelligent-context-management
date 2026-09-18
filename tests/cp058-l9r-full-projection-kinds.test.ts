/**
 * CP-ctx-058 L9-R / R2 - BLOCK PRUNE AND BOTH REGION KINDS UNDER FULL PROJECTION.
 *
 * WHY THESE CASES EXIST. Plan §7.51 item 6 classified every staged kind against the L5 blocker
 * (the base and the growth walk answering one anchor question with two functions). Sync prune,
 * sync extract-distill and compress were measured. Block prune and the two region kinds were left
 * as the AUDIT'S PREDICTION - "block immune, regions repaired" - and §7.51, §7.55, §7.56, §7.57
 * and §7.58 each carried them forward unmeasured. These are the measurements.
 *
 * THE PREDICTIONS, STATED BEFORE MEASURING, and all three hold:
 *   - block prune    : immune - the base is not adjusted, the saving is the growth term's
 *   - region prune   : exactly 1.000 since the one-anchor fix
 *   - region distill : exactly 1.000 since the one-anchor fix
 *
 * ⚠ WHAT MAKES THESE DISCRIMINATORS RATHER THAN THREE WAYS OF OBSERVING A ZERO. Every case
 * asserts `applied.preAnchorDelta > 0` as a PREMISE. The ordinary partition classifies all three
 * kinds pre-anchor - a block by its anchor message (`staged-queue.ts` `targetMessageIndexes`), a
 * region by its callback's parent - so each case genuinely hands the base adjustment a non-zero
 * figure to refuse. MEASURED: 25 (block), 9,992 (region prune), 9,985 (region distill). Without
 * that premise "the base did not move" would be satisfied just as well by there being nothing to
 * subtract, and the case would pass with the repair reverted. The `growthAnchorIndex < 0` gate is
 * therefore load-bearing for all three kinds, which is the result these cases establish.
 *
 * ⚠ THE BLOCK'S E-vs-VIEW GAP IS STRUCTURAL, NOT A CURRENCY ARTIFACT, and the route to that
 * conclusion is recorded because the first "confirmation" was non-discriminating. Under a
 * MISMATCHED identity the block reports E 25 against a view difference of 29, and forcing the P
 * valuation reports P = 29 - which looks like confirmation but establishes nothing, because P and
 * the growth walk are BOTH view-difference measurements and share whatever the gap is. The MATCHED
 * arm is what separates the two explanations: with the counters agreeing, the two region kinds read
 * their E figure EXACTLY (9,992 and 9,985) while the block still reads 29 against 25. So the gap is
 * `PER_MESSAGE_OVERHEAD` (4) for the carrier message leaving the view - the same "membership moves,
 * so the per-message terms do not cancel" scope note `cp058-l5b-ii-b-1c-projection-anchor-partition`
 * records for compress, now measured for block prune. It never reaches the base: under full
 * projection nothing is subtracted from the base at all.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { applyQueueOnOverflowPreflight, updateContextUsage } from "../lib/hooks.js"
import {
    findLastTokenizedAssistantIndex,
    projectOverflow,
    resolveOverflowAnchorIndex,
} from "../lib/messages/overflow-protection.js"
import { inheritedReadingCutoffFor } from "../lib/token-utils.js"
import { productionFixture, observe, message, toolPart } from "./cp054-production-fixture.js"
import { handlePromote } from "../lib/commands/promote.js"
import { createPruneTool } from "../lib/tools/prune.js"
import { createDistillTool } from "../lib/tools/distill.js"
import {
    callbackEnvelopePrefix,
    callbackEnvelopeSuffix,
    classifyAsyncCallbacks,
} from "../lib/messages/async-task-return.js"
import { deriveCurrentCompressionSnapshot } from "../lib/state/current-compression.js"

const CHILD = "ses_child00000000000000000000000000"
const VALUED = "Overflow queue valued in projection currency"

/** P (bytes) != E (unscaled legacy) - the population activation exists to serve. */
const MISMATCHED = { providerId: "test", modelId: "test", apiModelId: "test-api" }
/** P == E: no valuation runs, and the walk prices in E's own currency. */
const MATCHED = {
    providerId: "anthropic",
    modelId: "claude-legacy-unqualified",
    apiModelId: "claude-legacy-unqualified",
}

/** The projection as production reads it: over the RENDERED view, never over raw (§7.51 item 2). */
function projectRendered(f: any) {
    const p = projectOverflow(f.state, f.config, observe(f, f.raw).model, new Set())
    assert.ok(p, "the projection resolves over the rendered view")
    return p
}

function pFigure(f: any) {
    const logged = f.events.filter(
        (e: any) => e.level === "info" && String(e.message).startsWith(VALUED),
    )
    if (logged.length === 0) return null
    const fields = logged.at(-1).fields
    return {
        pre: fields.projectionPreAnchorDelta as number,
        post: fields.projectionPostAnchorDelta as number,
        total: fields.projectionTotalDelta as number,
    }
}

/** A classified async callback, built through the real producer shape and asserted to classify. */
function addRegion(f: any, identity: any): string {
    const start: any = {
        id: "p-startCC",
        type: "tool",
        callID: "startCC",
        tool: "task",
        state: {
            status: "completed",
            input: {},
            output:
                `<task id="${CHILD}" state="running">\n<summary>Async task started</summary>\n` +
                `<task_status>\nThe task is running asynchronously. Follow the Async Task Protocol.\n</task_status>\n</task>`,
            title: "task",
            metadata: {
                background: true,
                sessionId: CHILD,
                jobId: CHILD,
                parentSessionId: f.state.sessionId,
            },
            time: { start: 1, end: 2 },
        },
    }
    f.raw.find((m: any) => m.info.id === "R1").parts.push(start)
    const cb: any = message(
        "callback",
        3,
        [
            {
                id: "prt_callback",
                type: "text",
                synthetic: true,
                text:
                    callbackEnvelopePrefix(CHILD, "completed") +
                    "RAW REGION BODY ".repeat(2000) +
                    callbackEnvelopeSuffix("completed"),
            },
        ],
        "user",
    )
    Object.assign(cb.info, {
        sessionID: f.state.sessionId,
        providerID: identity.providerId,
        modelID: identity.modelId,
        model: { providerID: identity.providerId, modelID: identity.modelId },
    })
    f.raw.splice(3, 0, cb)
    f.ready()
    f.state.messageRefs.byRef.set("msg9000", "callback")
    f.state.messageRefs.byRawId.set("callback", "msg9000")
    assert.equal(
        classifyAsyncCallbacks(f.raw).get("callback")?.kind,
        "classified",
        "fixture premise: the producer shape really classifies as an async callback",
    )
    return "msg9000-task_result"
}

const buildBlockPrune = async (f: any) => {
    await f.compress()
    await f.execute()
    assert.equal(
        deriveCurrentCompressionSnapshot(f.state, f.raw).view.activeBlocks.has(1),
        true,
        "fixture premise: block 1 is live before the prune",
    )
    // The block-prune author and its executor, as `cp054-block-address.test.ts` does: the staged op
    // needs a real authoring tool call in the transcript to resolve an `authoredKey`.
    f.raw.push(
        message("block-author", 20, [
            toolPart("block-prune", "prune", ""),
            toolPart("block-compress", "compress", ""),
        ]),
        message("block-executor", 21, [toolPart("block-execute", "execute-management", "")]),
    )
    f.state.contextAwareness.managementPhaseActive = true
    f.ready()
    // A block is compress-protected by default; promotion is the documented public path.
    await handlePromote({
        client: f.context.client,
        state: f.state,
        config: f.config,
        logger: f.logger,
        sessionId: f.state.sessionId!,
        messages: f.raw,
        args: ["b1"],
    })
    await f.own("block-author")
    const r: any = await createPruneTool(f.context).execute(
        { ids: ["b1"] },
        f.callContext("block-author", "block-prune"),
    )
    assert.ok(!r?.isError, "fixture: block prune staged")
    assert.equal(f.state.stagedOps.length, 1, "fixture: exactly one queued operation")
}

const buildRegionPrune = (identity: any) => async (f: any) => {
    const ref = addRegion(f, identity)
    f.ready()
    await f.own("body-author")
    const r: any = await createPruneTool(f.context).execute(
        { ids: [ref] },
        f.callContext("body-author", "prune-call"),
    )
    assert.ok(!r?.isError, "fixture: region prune staged")
    assert.equal(f.state.stagedOps.length, 1, "fixture: exactly one queued operation")
}

const buildRegionDistill = (identity: any) => async (f: any) => {
    const ref = addRegion(f, identity)
    f.ready()
    await f.own("body-author")
    const r: any = await createDistillTool(f.context).execute(
        { targets: [{ id: ref, distillation: "SMALL REGION" }] },
        f.callContext("body-author", "distill-call"),
    )
    assert.ok(!r?.isError, "fixture: region distill staged")
    assert.equal(f.state.stagedOps.length, 1, "fixture: exactly one queued operation")
}

async function run(identity: any, build: (f: any) => Promise<void>, forceP = false) {
    const f = productionFixture({ identity })
    // Pin the factor: left at the config default of 1.35 an Anthropic route's declared incumbent is
    // `claude2x1.35`, so a fixture meant to be MATCHED is silently a mismatch.
    ;(f.config as any).contextAwareness.overflowProtection.anthropicTokenFactor = 1
    await build(f)

    updateContextUsage(f.state, f.config, f.logger, f.raw, new Set(), false)
    const bound = f.state.overflowBoundEffects?.transaction
    assert.ok(bound, "fixture: the enrolled binder bound a transaction to seed")
    // DECLARED FORCING, used by one leaf only: production arms this through
    // `applyRetainedOverflowContinuation`; the block build does not reach that state (see the
    // P != E case above), so the P arithmetic for a block is otherwise unreachable from here.
    if (forceP) (bound as any).requiresPValuation = true
    f.state.contextAwareness.lastTokenCount = 19_999
    bound.base = 19_999

    // FULL PROJECTION, driven by the real producer rather than hand-set: `inheritedReadingCutoffFor`
    // is what `fork.ts` arms a child with, so this is a reachability argument, not a forced state.
    const cutoff = inheritedReadingCutoffFor(f.raw)
    assert.ok(cutoff !== undefined, "fixture premise: the real producer armed a cutoff")
    ;(f.state.contextAwareness as any).inheritedReadingCutoff = cutoff

    // THE DISAGREEMENT PREMISE. Without a tokenized assistant BOTH resolvers answer -1, both
    // partitions are empty, and the case would be satisfied by the defect as comfortably as by
    // the repair.
    assert.ok(
        findLastTokenizedAssistantIndex(f.raw) >= 0,
        "fixture premise: a tokenized assistant exists to disagree about",
    )
    assert.equal(
        resolveOverflowAnchorIndex(f.state, f.raw),
        -1,
        "fixture premise: the projection FULL-PROJECTS",
    )

    const before = projectRendered(f)
    assert.ok(
        Number.isFinite(before.triggerThreshold) && before.projected > before.triggerThreshold,
        "fixture premise: overflow genuinely triggers, so a null return can only be a gate's decision",
    )
    const baseBefore = bound.base as number
    const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
    assert.ok(applied && applied.opCount > 0, "premise: the queue actually installed")
    const after = projectRendered(f)
    return {
        f,
        applied,
        p: pFigure(f),
        baseBefore,
        baseAfter: bound.base as number,
        growthDrop:
            (before.components.postReadingGrowth as number) -
            (after.components.postReadingGrowth as number),
        drop: before.projected - after.projected,
    }
}

describe("CP-ctx-058 L9-R - block prune and both region kinds under FULL PROJECTION", () => {
    for (const [kind, build] of [
        ["block prune", () => buildBlockPrune],
        ["region prune", buildRegionPrune],
        ["region extract-distill", buildRegionDistill],
    ] as const) {
        it(`${kind}, P != E: the base is refused and the saving is carried by growth`, async () => {
            const r = await run(MISMATCHED, await build(MISMATCHED))
            assert.ok(
                r.applied!.preAnchorDelta > 0,
                "PREMISE: the ordinary partition hands the base a NON-ZERO figure to refuse",
            )
            assert.ok(r.growthDrop > 0, "premise: a non-zero saving, so two agreeing zeros cannot pass")
            assert.equal(r.baseAfter, r.baseBefore, "the base is NOT adjusted on a full-projecting step")
            assert.equal(
                r.drop,
                r.growthDrop,
                "THE INVARIANT: the whole movement is the growth term's, never base AND growth",
            )
            // ⚠ WHETHER A P FIGURE EXISTS IS A PROPERTY OF THE FIXTURE, NOT OF THE KIND, and the
            // difference is stated rather than asserted away. `requiresPValuation` is armed by
            // `applyRetainedOverflowContinuation`, which runs only when `readingUsable === false`.
            // The region builds reach that state; the block build does not, because `f.execute()`
            // applies a real management queue before the bind and leaves the reading usable. So the
            // block's P != E arm legitimately carries only an E figure. Asserting a P figure here
            // was a defect in an earlier draft of this case - it asserted a premise the fixture
            // never establishes, and the leaf failed for that reason rather than for a product one.
            if (r.p) {
                assert.equal(r.p.pre, 0, "the walk covers the whole view, so NOTHING is the base's business")
                assert.equal(r.p.post, r.p.total, "the whole saving is carried post-anchor")
                assert.equal(r.drop, r.p.total, "and the projection moves by exactly that S")
            }
        })

        it(`${kind}, P = E: the E figure is refused too - the gate is about the anchor, not the currency`, async () => {
            const r = await run(MATCHED, await build(MATCHED))
            assert.equal(r.p, null, "premise: P = E, so no valuation runs and only the E figure exists")
            assert.ok(
                r.applied!.preAnchorDelta > 0,
                "PREMISE: E's own pre-anchor half is non-zero, so the gate has something to refuse",
            )
            assert.equal(r.baseAfter, r.baseBefore, "the base is NOT adjusted on a full-projecting step")
            assert.equal(r.drop, r.growthDrop, "the whole movement is the growth term's")
            // Membership: a block's carrier message LEAVES the view, so the projection's per-message
            // term does not cancel and the view difference exceeds E by `PER_MESSAGE_OVERHEAD`. The
            // region kinds rewrite a text part in place, so membership holds and E is exact.
            if (kind === "block prune") {
                assert.ok(
                    r.drop > r.applied!.totalDelta,
                    "a membership-changing kind also drops the carrier's per-message overhead",
                )
            } else {
                assert.equal(
                    r.drop,
                    r.applied!.totalDelta,
                    "with the counters agreed and membership held, the walk reads E exactly",
                )
            }
        })
    }

    /**
     * The block's P arithmetic, reached by DECLARED forcing because this fixture cannot arm the
     * continuation that production arms. It is the only leaf here that forces a flag, and it is
     * separated from the six above so nothing else rests on a forced state.
     *
     * ⚠ THIS LEAF ALONE DOES NOT ESTABLISH THAT THE E/VIEW GAP IS STRUCTURAL. P and the growth
     * walk are both view-difference measurements, so they share whatever the gap is and agreeing
     * with each other discriminates nothing. The MATCHED leaf above is what separates currency
     * from structure: with the counters agreed, the region kinds read E exactly while the block
     * still exceeds it by the carrier's `PER_MESSAGE_OVERHEAD`.
     */
    it("block prune, P forced: P partitions the whole saving post-anchor, exactly as the regions do", async () => {
        const r = await run(MISMATCHED, buildBlockPrune, true)
        assert.ok(r.p, "premise: the declared forcing actually produced a P figure")
        assert.ok(r.applied!.preAnchorDelta > 0, "PREMISE: a non-zero E figure for the gate to refuse")
        assert.ok(r.p!.total > 0, "premise: a non-zero saving")
        assert.equal(r.p!.pre, 0, "the walk covers the whole view, so NOTHING is the base's business")
        assert.equal(r.p!.post, r.p!.total, "the whole saving is carried post-anchor")
        assert.equal(r.baseAfter, r.baseBefore, "the base is NOT adjusted on a full-projecting step")
        assert.equal(r.drop, r.p!.total, "the projection moves by exactly S, never 2S")
    })
})
