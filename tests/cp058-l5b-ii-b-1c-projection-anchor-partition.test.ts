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
import { updateContextUsage } from "../lib/hooks.js"
import {
    findLastTokenizedAssistantIndex,
    projectOverflow,
    resolveOverflowAnchorIndex,
} from "../lib/messages/overflow-protection.js"
import { productionFixture } from "./cp054-production-fixture.js"

/** P (bytes) != E (unscaled legacy) - the population activation exists to serve. */
const MISMATCHED = { providerId: "test", modelId: "test", apiModelId: "test-api" }
/**
 * Which way this fixture makes the projection full-project.
 *
 * Both -1 branches are driven, because they are reached by different producers and a repair that
 * covered one would look identical here to a repair that covered both.
 */
type Arm = "anchored" | "bound-flag" | "inherited-cutoff"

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
        //
        // 3.x: that producer left with v1's fork custody island (CP-ctx-074 2.13; its last
        // definition, `inheritedReadingCutoffFor`, went in necessity recheck N4), and a cutoff now
        // reaches state only through the kept v1 restore (M3 converter input). Its DEFINED value is
        // derived here through the live anchor scan, which selects with the identical predicate
        // (`hasTokenizedAssistantUsage`, newest first), so the reachability argument is unchanged.
        const cutoffReading = f.raw[findLastTokenizedAssistantIndex(f.raw)]
        const cutoff: number | undefined = (cutoffReading?.info as any)?.time?.created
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

/*
 * ICM 3.x: the two describes that drove v1's overflow tier zero (`applyQueueOnOverflowPreflight`)
 * - "the base adjustment and the growth walk share ONE anchor" and "the stale-epoch gate sits
 * ABOVE the valuation" - were retired with it. They pinned that orchestrator's own transaction
 * base write-back and gate order, which no 3.x path performs. The v2 floor composes its after-
 * figure from accepted Core records instead; the never-2S / growth guards there are
 * `host-v2-floor.test.ts` "A2 growth-heavy actual tier zero increases residual withholding need
 * ...", "F3 composed after-figure ..." and "floor stale-member valuation retains the WHOLE queue
 * ...". The anchor-agreement describe below needs no orchestrator and stays.
 */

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
