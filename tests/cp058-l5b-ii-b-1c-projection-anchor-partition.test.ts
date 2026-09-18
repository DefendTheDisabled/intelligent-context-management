/**
 * CP-ctx-058 L5b-ii - THE PARTITION'S SOURCE IS THE PROJECTION'S OWN ANCHOR.
 *
 * WHAT THESE CASES ARE FOR. `hooks.ts` adjusts the projection transaction's base by the PRE-ANCHOR
 * half of an applied queue only, and its stated warrant is that "the growth walk re-measures
 * everything after the anchor from the post-apply view", so the post-anchor half is already the
 * growth term's business. That warrant is a claim about ONE anchor. Two functions were answering
 * it:
 *
 *   - `estimatePostReadingGrowthForOverflow` bounds its walk with `resolveOverflowAnchorIndex`,
 *     which returns -1 on three branches (`requiresFullCurrentViewProjection`, a bound record's
 *     `fullProjectionRequired`, and a bound reading whose message has left the array). At -1 the
 *     walk starts at index 0 and `includeAllParts` is true for EVERY message, so it re-measures
 *     the whole view.
 *   - `preAnchorMessageIdsOf` partitioned on `findLastTokenizedAssistantIndex` UNCONDITIONALLY,
 *     which only answers "is there a tokenized assistant".
 *
 * They agree only when a bound reading exists AND sits at the last tokenized assistant. When they
 * disagree the same saving is removed from the base AND observed again by the growth term: the
 * projection falls by 2S for a queue that removed S, which UNDER-projects - the one error
 * direction the transport floor cannot absorb.
 *
 * THE INVARIANT EVERY CASE ASSERTS, and it is deliberately the SAME sentence on both arms: a queue
 * that removes S must move the projection by exactly S. The arms differ only in WHERE that S is
 * carried - base (anchored) or growth (full projection) - which is what makes the anchored arm a
 * confusable control rather than a different experiment. The defect makes the full-projection arm
 * read 2S while leaving the anchored arm at S.
 *
 * KIND SCOPE, stated rather than assumed. The projection carries per-message id-tag and per-tool
 * envelope terms the valuation does not price. A sync prune leaves message membership and tool
 * count unchanged, so those terms cancel and the "moves by exactly S" equality is exact. A compress
 * removes messages, so they do not cancel; the compress case therefore asserts the partition and
 * the base, and deliberately not the equality.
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
import { observe, productionFixture } from "./cp054-production-fixture.js"

/**
 * The projection as production reads it: over the RENDERED view, not over raw.
 *
 * Measured while building these cases. Projecting over `f.raw` after an install reports NO
 * movement at all, because an applied operation lives in `state.outputAuthority` and only the
 * render expresses it in the message array. A case that projected raw would have compared two
 * identical views and read 0 both before and after the repair - a perfectly green measurement of
 * nothing. Production's own order is install -> `applyManagement` -> project, which is what
 * `observe` reproduces; both sides of every comparison below are rendered the same way, so the
 * render itself cannot be the difference.
 */
function projectRendered(f: any) {
    const projection = projectOverflow(f.state, f.config, observe(f, f.raw).model, new Set())
    assert.ok(projection, "premise: the projection resolves over the rendered view")
    return projection
}

/** P (bytes) != E (unscaled legacy) - the population activation exists to serve. */
const MISMATCHED = { providerId: "test", modelId: "test", apiModelId: "test-api" }
/** P == E: no valuation runs and the E-denominated `applied.preAnchorDelta` reaches the base. */
const MATCHED = {
    providerId: "anthropic",
    modelId: "claude-legacy-unqualified",
    apiModelId: "claude-legacy-unqualified",
}

/**
 * Which way this fixture makes the projection full-project.
 *
 * Both -1 branches are driven, because they are reached by different producers and a repair that
 * covered one would look identical here to a repair that covered both.
 */
type Arm = "anchored" | "bound-flag" | "inherited-cutoff"

const VALUED = "Overflow queue valued in projection currency"
/**
 * ASCII PREFIX ONLY, and that is not fussiness. The production strings carry an em-dash; this
 * project has now been bitten four times by a non-UTF-8 read turning one into mojibake and a
 * `String.includes` then matching nothing while reporting a clean negative. A prefix that stops
 * before the first non-ASCII byte cannot be a void matcher.
 */
const SKIPPED = "Overflow queue auto-apply skipped"

function events(f: any, level: string, prefix: string) {
    return f.events.filter((e: any) => e.level === level && String(e.message).startsWith(prefix))
}

/**
 * A fixture that binds a transaction, triggers overflow and holds exactly one staged operation.
 *
 * Bind first, then seed: `updateContextUsage` recomputes `lastTokenCount` from the real messages,
 * so a count seeded before it is overwritten and overflow never triggers. Seed BOTH the shared
 * scalar and the transaction's own base, because `getProjectionBase` reads the transaction's.
 */
async function anchorFixture(
    arm: Arm,
    identity: any,
    stage: "prune" | "compress" = "prune",
    earlierTokenizedAssistantId: string | null = null,
) {
    const f = productionFixture({ identity })
    // Pin the factor. Left at the config default of 1.35 an Anthropic route's declared incumbent is
    // `claude2x1.35`, so a fixture meant to be MATCHED is silently a mismatch.
    ;(f.config as any).contextAwareness.overflowProtection.anthropicTokenFactor = 1
    if (earlierTokenizedAssistantId) {
        // A SECOND tokenized assistant, EARLIER than the reading's. The stock fixture stamps usage
        // on the final message alone, so "the last tokenized assistant" and "the only tokenized
        // assistant" are the same message and an equality between them cannot fail.
        const earlier = f.raw.find((m: any) => m.info.id === earlierTokenizedAssistantId)
        assert.ok(earlier, `fixture: ${earlierTokenizedAssistantId} exists to tokenize`)
        assert.equal(earlier!.info.role, "assistant", "fixture: only an assistant carries usage")
        ;(earlier!.info as any).tokens = {
            input: 500,
            output: 1,
            reasoning: 0,
            cache: { read: 0, write: 0 },
        }
    }
    const staged: any =
        stage === "prune"
            ? await f.body("prune", "bodyBB")
            : await f.compress([f.outputRef("keepAA")])
    assert.ok(!staged?.isError, `fixture: ${stage} staged`)
    assert.equal(f.state.stagedOps.length, 1, "fixture: exactly one queued operation")
    updateContextUsage(f.state, f.config, f.logger, f.raw, new Set(), false)
    const bound = f.state.overflowBoundEffects?.transaction
    assert.ok(bound, "fixture: the enrolled binder bound a transaction to seed")
    f.state.contextAwareness.lastTokenCount = 19_999
    bound.base = 19_999

    // THE ARM. `bound-flag` is the branch a conservative binding sets; `inherited-cutoff` is the
    // config-blind predicate `requiresFullCurrentViewProjection` evaluates at the projection seam.
    // The fixture's only tokenized assistant is created at 9, so a cutoff of 10 leaves no earned
    // reading after it.
    if (arm === "bound-flag") (f.state.overflowBoundEffects as any).fullProjectionRequired = true
    if (arm === "inherited-cutoff") {
        // DRIVEN BY THE PRODUCER, not hand-set, and that is what makes this arm a REACHABILITY
        // argument rather than a forced state. `inheritedReadingCutoffFor` is the function
        // `fork.ts:844` arms a child session with, and `token-utils.ts` DEFINES its value as "the
        // creation time of the newest tokenized assistant in that prefix". So a session carrying a
        // cutoff necessarily also carries a tokenized assistant: the pre-anchor set the superseded
        // rule built was non-empty EXACTLY when the projection was full-projecting. Every forked
        // session was in this state until it earned its own reading.
        const cutoff = inheritedReadingCutoffFor(f.raw)
        assert.ok(
            cutoff !== undefined,
            "fixture premise: the production producer found an inherited reading to arm the cutoff from",
        )
        ;(f.state.contextAwareness as any).inheritedReadingCutoff = cutoff
    }

    // THE DISAGREEMENT PREMISE, asserted rather than assumed. Without a tokenized assistant BOTH
    // resolvers answer -1, both partitions are empty, and the case would be satisfied by the
    // defect as comfortably as by the repair.
    const lastTokenized = findLastTokenizedAssistantIndex(f.raw)
    assert.ok(lastTokenized >= 0, "fixture premise: a tokenized assistant exists to disagree about")
    const anchorIdx = resolveOverflowAnchorIndex(f.state, f.raw)
    if (arm === "anchored") {
        assert.equal(
            anchorIdx,
            lastTokenized,
            "fixture premise: the anchored arm is the case where the two resolvers AGREE",
        )
    } else {
        assert.equal(anchorIdx, -1, `fixture premise: the ${arm} arm full-projects`)
    }

    const projection = projectOverflow(f.state, f.config, f.raw, new Set())
    assert.ok(
        projection &&
            Number.isFinite(projection.triggerThreshold) &&
            projection.projected > projection.triggerThreshold,
        "fixture premise: overflow genuinely triggers, so a null return can only be a gate's decision",
    )
    return { f, lastTokenized, anchorIdx, before: projection }
}

/** The P figure as production reports it - the valuation's own success log, not a re-derivation. */
function pFigure(f: any) {
    const logged = events(f, "info", VALUED)
    assert.equal(logged.length, 1, "premise: the valuation ran exactly once")
    const fields = logged[0].fields
    return {
        pre: fields.projectionPreAnchorDelta as number,
        post: fields.projectionPostAnchorDelta as number,
        total: fields.projectionTotalDelta as number,
    }
}

describe("CP-ctx-058 L5b-ii - the base adjustment and the growth walk share ONE anchor", () => {
    async function run(arm: Arm, identity: any, stage: "prune" | "compress" = "prune") {
        const { f, anchorIdx } = await anchorFixture(arm, identity, stage)
        const baseBefore = (f.state.overflowBoundEffects as any).transaction.base as number
        const before = projectRendered(f)
        const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
        assert.ok(applied && applied.opCount > 0, "premise: the queue actually installed")
        const after = projectRendered(f)
        const baseAfter = (f.state.overflowBoundEffects as any).transaction.base as number
        return { f, anchorIdx, applied, baseBefore, baseAfter, before, after }
    }

    it("P != E, FULL PROJECTION via the bound record: the saving is the growth term's, not the base's", async () => {
        const r = await run("bound-flag", MISMATCHED)
        const p = pFigure(r.f)
        assert.ok(p.total > 0, "premise: a non-zero saving, so two agreeing zeros cannot pass")
        assert.equal(p.pre, 0, "the walk covers the whole view, so NOTHING is the base's business")
        assert.equal(p.post, p.total, "the whole saving is carried post-anchor")
        assert.equal(r.baseAfter, r.baseBefore, "the base is not adjusted on a full-projecting step")
        assert.equal(
            r.before.projected - r.after.projected,
            p.total,
            "THE INVARIANT: a queue that removed S moves the projection by exactly S, never 2S",
        )
    })

    it("P != E, FULL PROJECTION via the inherited-reading cutoff: the same answer, the other branch", async () => {
        const r = await run("inherited-cutoff", MISMATCHED)
        const p = pFigure(r.f)
        assert.ok(p.total > 0, "premise: a non-zero saving")
        assert.equal(p.pre, 0, "the config-blind predicate reaches the same partition")
        assert.equal(p.post, p.total, "the whole saving is carried post-anchor")
        assert.equal(r.baseAfter, r.baseBefore, "the base is not adjusted on a full-projecting step")
        assert.equal(
            r.before.projected - r.after.projected,
            p.total,
            "THE INVARIANT: the projection moves by exactly S",
        )
    })

    it("CONTROL: P != E, ANCHORED - the base carries the saving and the invariant is unchanged", async () => {
        const r = await run("anchored", MISMATCHED)
        const p = pFigure(r.f)
        assert.ok(p.total > 0, "premise: a non-zero saving")
        assert.equal(p.pre, p.total, "with a real anchor the saving IS the base's business")
        assert.equal(p.post, 0, "nothing is left to the growth term")
        assert.equal(
            r.baseAfter,
            r.baseBefore - p.pre,
            "the base moves by the pre-anchor half, exactly as before this repair",
        )
        assert.equal(
            r.before.projected - r.after.projected,
            p.total,
            "THE INVARIANT: the same sentence as the full-projection arms",
        )
    })

    it("P = E, FULL PROJECTION: the E figure is refused too - the gate is about the anchor, not the currency", async () => {
        const r = await run("bound-flag", MATCHED)
        assert.equal(
            events(r.f, "info", VALUED).length,
            0,
            "premise: P = E, so no valuation runs and only the E figure exists",
        )
        assert.ok(r.applied!.preAnchorDelta > 0, "premise: E's own pre-anchor half is non-zero")
        assert.equal(r.baseAfter, r.baseBefore, "the base is not adjusted on a full-projecting step")
    })

    it("CONTROL: P = E, ANCHORED - the E figure still adjusts the base", async () => {
        const r = await run("anchored", MATCHED)
        assert.equal(events(r.f, "info", VALUED).length, 0, "premise: no valuation runs when P = E")
        assert.ok(r.applied!.preAnchorDelta > 0, "premise: E's own pre-anchor half is non-zero")
        assert.equal(
            r.baseAfter,
            r.baseBefore - r.applied!.preAnchorDelta,
            "the base moves by E's pre-anchor half, exactly as before this repair",
        )
    })

    it("COMPRESS under full projection: the partition follows the same rule for a kind that removes messages", async () => {
        const r = await run("bound-flag", MISMATCHED, "compress")
        const p = pFigure(r.f)
        assert.ok(p.total > 0, "premise: a non-zero saving")
        assert.equal(p.pre, 0, "a removed range's mass is the growth term's business too")
        assert.equal(p.post, p.total, "the whole saving is carried post-anchor")
        assert.equal(r.baseAfter, r.baseBefore, "the base is not adjusted on a full-projecting step")
        // NO equality assertion here, and the omission is deliberate: a compress changes message
        // membership, so the projection's per-message id-tag budget and per-tool envelope move with
        // it. Those terms cancel for a prune and do not cancel here, so an equality would be
        // asserting the fixture's arithmetic rather than the rule.
    })
})

describe("CP-ctx-058 L5b-ii - a bound reading IS the last tokenized assistant", () => {
    /**
     * THE COMPLETENESS QUESTION THIS SETTLES, and why it is a test rather than a source claim.
     *
     * The repair covers the resolver's three -1 branches on both currencies. Its remaining arm is
     * the READING branch: `resolveOverflowAnchorIndex` returns the bound reading's own index, while
     * E's partition (`computeQueueApplication`, which takes no state) resolves
     * `findLastTokenizedAssistantIndex`. If a reading could ever bind at an EARLIER assistant while
     * a later tokenized one was rejected by a mismatch fence, ops on the slice between them would
     * be called pre-anchor by E, subtracted from the base, AND re-measured by the walk from the
     * reading's index - the same double count on a narrower slice, P = E only.
     *
     * It cannot, and the chain is short: `observeOrdinaryCurrency` sets
     * `selected = selectProviderReading(messages)` and nothing else (`hooks.ts:2517`); that same
     * selection is what `computeReconciliation` receives (`hooks.ts:1667`) and its `??` fallback is
     * the same function (`sync.ts:218`); `bound.reading` is the transition's identity on the
     * usable branch and explicitly `null` on the other (`hooks.ts:1694-1706`), where
     * `fullProjectionRequired` is set (`sync.ts:222`) and the -1 gate already covers it. And
     * `selectProviderReading` (`sync.ts:171-179`) is a backward scan on `hasTokenizedAssistantUsage`
     * - the SAME predicate and direction as `findLastTokenizedAssistantIndex`
     * (`overflow-protection.ts:1834-1846`). The mismatch machinery decides the currency RELATION
     * for that selection; it never selects a different message.
     *
     * A source-read conclusion would have been blind here once before in this CP (section 7.47), so
     * it is pinned at the executing sites instead - with a second, EARLIER tokenized assistant
     * present, because an equality between a message and itself cannot discriminate anything.
     */
    it("with an earlier tokenized assistant present to disagree about, the two anchors still agree", async () => {
        const { f, anchorIdx, lastTokenized } = await anchorFixture(
            "anchored",
            MISMATCHED,
            "prune",
            "R1",
        )
        const tokenized = f.raw.filter(
            (m: any) =>
                m.info.role === "assistant" &&
                (((m.info as any).tokens?.output ?? 0) > 0 ||
                    ((m.info as any).tokens?.reasoning ?? 0) > 0),
        )
        assert.equal(
            tokenized.length,
            2,
            "premise: TWO tokenized assistants, so 'the last one' is a real choice and the equality below can fail",
        )
        const boundReading = (f.state.overflowBoundEffects as any).reading
        assert.ok(
            boundReading,
            "premise: a reading is genuinely BOUND, so the resolver takes its reading branch rather than the trailing scan",
        )
        assert.equal(
            anchorIdx,
            lastTokenized,
            "the reading branch resolves to the same index the narrower scan does",
        )
        assert.equal(
            f.raw[lastTokenized].info.id,
            boundReading.messageId,
            "and it is the LAST tokenized assistant that was bound, not the earlier one",
        )
    })
})

describe("CP-ctx-058 L5b-ii - the stale-epoch gate sits ABOVE the valuation", () => {
    it("a stale ordinary epoch declines before any valuation work is done", async () => {
        const { f } = await anchorFixture("anchored", MISMATCHED)
        // Staleness AFTER the bind, which is the production shape: `requiresPValuation` was decided
        // when the transaction was bound, so the gate order is the only thing that decides whether
        // the valuation runs.
        ;(f.state as any).ordinaryCounterEpoch = "an-epoch-no-staged-operation-carries"
        const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
        assert.equal(applied, null, "premise: the stale epoch still declines and withholds")
        const skipped = events(f, "warn", SKIPPED)
        assert.equal(skipped.length, 1, "exactly one decline is disclosed")
        assert.ok(
            String(skipped[0].message).includes("stale ordinary counter epoch"),
            "and it is the stale-epoch decline, not the valuation-failure one",
        )
        // THE POINT OF THE MOVE: neither valuation outcome exists. A clone, a clone-prepare, a
        // clone-bind and two full-view renders + tokenizations are not spent on a figure nothing
        // can consume. Asserting BOTH outcomes are absent is what makes this discriminate: with the
        // gate below the valuation exactly one of them is always present.
        assert.equal(events(f, "info", VALUED).length, 0, "no valuation succeeded")
        assert.equal(f.state.stagedOps.length, 1, "the queue is retained whole")
    })
})
