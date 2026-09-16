/**
 * CP-ctx-058 L5b-ii-b-1c — §5.3 step 4 ACTIVATED: the whole staged queue valued in P (design C),
 * and the calibration that pins what that figure is and is not.
 *
 * ⚠ WHAT THESE CASES ARE FOR, because the obvious reading is the wrong one. They are NOT arithmetic
 * conformance tests — the tokenizer is pinned elsewhere. They isolate METHOD from ARITHMETIC, and
 * they measure the divergence that remains once method is held fixed.
 *
 * Design C renders the request as it stands and as it would stand with the queue installed, then
 * prices the difference in the transaction's own currency. Installation is what turns six intent
 * kinds into ONE observable: five of the six carry a STORED staging-time scalar that cannot be
 * re-denominated, so "re-run each intent's own method in P" was never available for them.
 *
 * TWO CALIBRATIONS, and the difference between them is the whole point (§7.41 FINDING 3):
 *
 *  (i)  SAME-METHOD IDENTITY — both views counted with the E counter reproduce design C's own figure
 *       exactly when P = E, because the only variable between them is the counter. A physically
 *       distinct counter must move the figure, or the counter is not being consulted.
 *  (ii) STAGING-vs-APPLY DIVERGENCE — β(E) minus the E record's own total on the same unchanged
 *       queue. This is a MEASUREMENT REPORTED BY NAME, not a pass/fail gate: E's figure is a
 *       staging-time speculative render and design C's is an apply-time view difference, so the two
 *       are expected to differ legitimately. A gate here could not distinguish "design C is wrong"
 *       from "the two methods differ, exactly as predicted", and that distinction is the point.
 *
 * Every case asserts its own non-zero premise first. Two degraded zeros agreeing is the degeneracy
 * this CP's own record names four separate times.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    ProjectionValuationError,
    priceViewInProjectionCurrency,
    renderProjectionValuationViews,
    requiresProjectionValuation,
    valueStagedQueueInProjectionCurrency,
} from "../lib/tools/projection-queue-valuation.js"
import { pairedBodyCounter } from "../lib/state/ordinary-accounting.js"
import { executePruneOperation } from "../lib/tools/prune-shared.js"
import { blockGrantKey } from "../lib/messages/utils.js"
import { updateContextUsage, applyQueueOnOverflowPreflight } from "../lib/hooks.js"
import { projectOverflow, PER_MESSAGE_OVERHEAD } from "../lib/messages/overflow-protection.js"
import { productionFixture } from "./cp054-production-fixture.js"
import type { OverflowTokenCounter } from "../lib/token-utils.js"

/** P (bytes) != E (unscaled legacy) — the population activation exists to serve. */
const MISMATCHED = { providerId: "test", modelId: "test", apiModelId: "test-api" }
/**
 * P == E. `claude2x1` normalizes to unscaled legacy, and the default registry qualifies no modern
 * profile, so E stays unscaled legacy and ONLY the outgoing route differs from `MISMATCHED`.
 */
const MATCHED = {
    providerId: "anthropic",
    modelId: "claude-legacy-unqualified",
    apiModelId: "claude-legacy-unqualified",
}

/**
 * THE CONTROL: an `OverflowTokenCounter` whose arithmetic is the ordinary counter's, exactly.
 *
 * This is the one legitimate way to hold arithmetic constant while varying method. In production the
 * counter's provenance is `resolveTransactionCounter` over the bound `ProjectionCurrency` and
 * nothing else — that provenance rule answers b2-ii's two-counters-that-happen-to-agree hazard, and
 * it is enforced at the seam rather than here.
 */
function counterEqualToOrdinary(state: any): OverflowTokenCounter {
    const counters = pairedBodyCounter(state)
    return {
        count: (t: string) => counters.ordinary.count(t),
        countBatch: (ts: readonly string[]) => counters.ordinary.countBatch([...ts]),
        kind: "calibration-equal-to-ordinary",
    }
}

/** A PHYSICALLY DISTINCT counter — same shape, deliberately different arithmetic. */
function doublingCounter(state: any): OverflowTokenCounter {
    const base = counterEqualToOrdinary(state)
    return {
        // `[...ts]` because `OverflowTokenCounter.countBatch` takes a MUTABLE `string[]`, so a
        // `readonly string[]` cannot be forwarded directly. The gate is `npm run typecheck`, which
        // includes `tests/`; `npx tsc` uses the build config, which does not.
        count: (t: string) => base.count(t) * 2,
        countBatch: (ts: readonly string[]) => base.countBatch([...ts]) * 2,
        kind: "calibration-double-ordinary",
    }
}

/**
 * A fixture that BINDS a transaction and genuinely triggers overflow, with a queue staged.
 *
 * ORDER MATTERS AND GETTING IT WRONG IS SILENT: `updateContextUsage` recomputes `lastTokenCount`
 * from the actual messages, so seeding a near-limit count before this call has it overwritten by the
 * fixture's real (small) count and overflow never triggers. Bind first, then seed — and seed BOTH
 * the shared scalar and the transaction's own base, because `getProjectionBase` reads the
 * transaction's base and a fixture that moved one and not the other would assert against a state
 * production cannot produce.
 */
async function stagedOverflowFixture(
    identity: any,
    stage: "compress" | "prune" | "distill" = "compress",
    factor = 1,
) {
    const f = productionFixture({ identity })
    // The factor lives on the overflow sub-config, not the root. Pinned to 1 by default so it can
    // never be the thing that differs between the matched and mismatched arms; the B8 outcome matrix
    // raises it deliberately for the `claude2x1.35` cell, where the factor IS the variable.
    ;(f.config as any).contextAwareness.overflowProtection.anthropicTokenFactor = factor
    const staged: any =
        stage === "compress"
            ? await f.compress([f.outputRef("keepAA")])
            : await f.body(stage === "prune" ? "prune" : "extract-distill", "bodyBB")
    assert.ok(!staged?.isError, `fixture: ${stage} staged (${JSON.stringify(staged)?.slice(0, 160)})`)
    assert.equal(f.state.stagedOps.length, 1, "fixture: exactly one queued operation")
    updateContextUsage(f.state, f.config, f.logger, f.raw, new Set(), false)
    const bound = f.state.overflowBoundEffects?.transaction
    assert.ok(bound, "fixture: updateContextUsage bound a transaction to seed")
    f.state.contextAwareness.lastTokenCount = 19_999
    bound.base = 19_999
    const projection = projectOverflow(f.state, f.config, f.raw, new Set())
    assert.ok(
        projection &&
            Number.isFinite(projection.triggerThreshold) &&
            projection.projected > projection.triggerThreshold,
        "fixture: overflow genuinely triggers, so a null return can only be the gate's decision",
    )
    return f
}

/** Design C's figure, computed from the views PRODUCTION rendered, priced with `counter`. */
function figureFromViews(views: any, counter: OverflowTokenCounter): number {
    const before = priceViewInProjectionCurrency(
        views.beforeState,
        views.beforeMessages,
        counter,
        views.preAnchorMessageIds,
        "before",
    )
    const after = priceViewInProjectionCurrency(
        views.afterState,
        views.afterMessages,
        counter,
        views.preAnchorMessageIds,
        "after",
    )
    return before.pre + before.post - (after.pre + after.post)
}

function viewsOf(f: any) {
    return renderProjectionValuationViews({
        state: f.state,
        config: f.config,
        logger: f.logger,
        messages: f.raw,
        compressionOmittedMessageIds: new Set<string>(),
    })
}

describe("CP-ctx-058 ii-b-1c R-C3 (i) — SAME-METHOD IDENTITY", () => {
    it("with P = E, design C's own figure equals both views priced with the E counter", async () => {
        const f = await stagedOverflowFixture(MATCHED)
        const tx = f.state.overflowBoundEffects?.transaction
        assert.equal(tx?.requiresPValuation, false, "PREMISE: this arm is P == E")

        const views = viewsOf(f)
        const inE = figureFromViews(views, counterEqualToOrdinary(f.state))
        const produced = valueStagedQueueInProjectionCurrency({
            state: f.state,
            config: f.config,
            logger: f.logger,
            messages: f.raw,
            compressionOmittedMessageIds: new Set<string>(),
        })

        // PREMISE: the queue genuinely moves the view. A zero figure would make every comparison
        // below true for the wrong reason, which is the degeneracy this suite refuses to inherit.
        assert.ok(inE !== 0, `PREMISE: the E-priced figure is non-zero (was ${inE})`)
        assert.ok(produced.beforeTokens > 0 && produced.afterTokens > 0, "PREMISE: both views priced")

        // (i) — BY CONSTRUCTION, because the only variable between the two computations is the
        // counter, and here the two counters are the same arithmetic.
        assert.equal(
            produced.totalDelta,
            inE,
            "P = E: the production figure must equal the same views priced in E",
        )
    })

    it("a PHYSICALLY DISTINCT counter moves the figure — the counter is genuinely consulted", async () => {
        const f = await stagedOverflowFixture(MATCHED)
        const views = viewsOf(f)
        const inE = figureFromViews(views, counterEqualToOrdinary(f.state))
        const doubled = figureFromViews(views, doublingCounter(f.state))

        assert.ok(inE !== 0, `PREMISE: the E-priced figure is non-zero (was ${inE})`)
        assert.notEqual(doubled, inE, "a distinct counter must move the figure")

        // ⚠ CORRECTED CLAIM — "2x ON THE TEXT TERM", not 2x on the figure.
        //
        // An earlier revision of this case asserted `doubled === inE * 2`, reasoning that design C
        // "prices presented text + media only" and so must scale linearly. That reasoning was TRUE
        // of the code as it then stood and is FALSE now, and the correction is the point rather than
        // an embarrassment: design C now carries the per-message FRAMING term
        // (`PER_MESSAGE_OVERHEAD`), which is currency-free — no counter prices it — so doubling the
        // counter doubles the text term and leaves framing untouched.
        //
        //     figure   = (beforeText - afterText) + (beforeFraming - afterFraming)
        //     doubled  = 2*(beforeText - afterText) + (beforeFraming - afterFraming)
        //     => text  = doubled - figure,  framing = figure - text
        //
        // Design C now behaves the way E always did: E's `removedMassOverhead` is the same kind of
        // allowance, which is exactly why omitting it produced the -29 divergence (ii) measured.
        const textTerm = doubled - inE
        const framingTerm = inE - textTerm
        assert.ok(textTerm > 0, `PREMISE: a real text term (${textTerm})`)
        assert.ok(doubled < inE * 2, "framing is currency-free, so the figure cannot double")
        assert.equal(doubled, 2 * textTerm + framingTerm, "the decomposition is exact")

        // THE STRONGEST FORM, and the one that pins the ruling rather than restating it: the framing
        // term must equal the constant times the number of messages the queue removed from the view.
        // A stray constant on either side, or a framing term charged per-part instead of per-message,
        // breaks this. Mutation `cr` removes the term and this is what catches it.
        const inScope = (msgs: any[]) => msgs.length
        const removedMessages = inScope(views.beforeMessages) - inScope(views.afterMessages)
        assert.ok(removedMessages > 0, `PREMISE: the compress removed messages (${removedMessages})`)
        assert.equal(
            framingTerm,
            PER_MESSAGE_OVERHEAD * removedMessages,
            "the framing term is exactly the per-message allowance for the messages removed whole",
        )
        console.log(
            `[R-C3 (i)] E=${inE} doubled=${doubled} text=${textTerm} framing=${framingTerm} ` +
                `removedMessages=${removedMessages}`,
        )
    })
})

describe("CP-ctx-058 ii-b-1c R-C3 (ii) — STAGING-vs-APPLY DIVERGENCE, measured and named", () => {
    it("reports β(E) − the E record's own total on the same unchanged queue", async () => {
        const f = await stagedOverflowFixture(MATCHED)

        // β(E): design C's whole-queue figure, priced in E so METHOD is the only variable.
        const beta = figureFromViews(viewsOf(f), counterEqualToOrdinary(f.state))

        // ⚠ THE NON-RECURRENCE DEMONSTRATION FOR `71a086f`'s DEFECT, and it must be asserted while
        // `state.stagedOps` is POPULATED. That entry zeroed removed mass and consumed summaries by
        // running with the current operation already applied; design C's before-view is rendered
        // from a projection-free clone, so the mass it is about is still present.
        assert.ok(f.state.stagedOps.length > 0, "PREMISE: the queue is staged, not yet applied")
        const stillPresent = viewsOf(f)
        const beforeMass = priceViewInProjectionCurrency(
            stillPresent.beforeState,
            stillPresent.beforeMessages,
            counterEqualToOrdinary(f.state),
            stillPresent.preAnchorMessageIds,
            "before",
        )
        assert.ok(
            beforeMass.pre + beforeMass.post > 0,
            "the before-view carries the removed mass WITH the queue staged — `71a086f`'s defect cannot recur",
        )

        const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
        assert.ok(applied, "PREMISE: the queue installed, so an E record exists to compare against")
        const divergence = beta - applied.totalDelta
        assert.ok(Number.isFinite(divergence), "the divergence is a measured number")
        console.log(
            `[R-C3 (ii)] staging-vs-apply divergence: β(E)=${beta} E-record total=${applied.totalDelta} ` +
                `divergence=${divergence}`,
        )
    })
})

describe("CP-ctx-058 ii-b-1c — the failure disposition is RETAIN, never an approximation", () => {
    it("an unresolvable projection profile throws ProjectionValuationError rather than a number", async () => {
        const f = await stagedOverflowFixture(MISMATCHED)
        const tx = f.state.overflowBoundEffects!.transaction!
        // EP-E: metadata validity is not executable availability. A registered-looking profile the
        // registry cannot resolve yields `unavailableCounter`, whose every count throws.
        ;(tx.currency as any).profile = { profileId: "profile-that-cannot-resolve" }

        assert.throws(
            () =>
                valueStagedQueueInProjectionCurrency({
                    state: f.state,
                    config: f.config,
                    logger: f.logger,
                    messages: f.raw,
                    compressionOmittedMessageIds: new Set<string>(),
                }),
            ProjectionValuationError,
            "a counting failure must throw, never degrade to an approximation",
        )
    })

    it("and the preflight turns that throw into retain-and-withhold, disclosed", async () => {
        const f = await stagedOverflowFixture(MISMATCHED)
        const tx = f.state.overflowBoundEffects!.transaction!
        assert.equal(tx.requiresPValuation, true, "PREMISE: P != E, so the valuation runs")
        ;(tx.currency as any).profile = { profileId: "profile-that-cannot-resolve" }

        const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
        assert.equal(applied, null, "an unvalued queue must NOT install")
        assert.equal(f.state.stagedOps.length, 1, "and the queue is RETAINED, not consumed")
        assert.equal(f.state.outputAuthority.records.length, 0, "nothing was committed")
        assert.ok(
            f.events.some(
                (e: any) =>
                    typeof e.message === "string" &&
                    e.message.includes("unvalued in this step's projection currency"),
            ),
            "the decision is disclosed, so withholding recovery is the recorded disposition",
        )
    })

    it("a state with no bound transaction cannot be valued", async () => {
        const f = await stagedOverflowFixture(MATCHED)
        f.state.overflowBoundEffects.transaction = undefined
        assert.throws(
            () => viewsOf(f),
            ProjectionValuationError,
            "no transaction is a retain, not a zero",
        )
    })
})

/**
 * GATE (b) — COMPRESS, through the REAL tool.
 *
 * §7.43 covered sync prune and sync extract-distill on a hand-staged queue. Compress is covered here
 * instead of there because this file already drives it through `createCompressTool` on the
 * production fixture, and a producer-driven case is better evidence than a hand-staged one: a
 * fixture literal for a field another module computes is exactly the premise mismatch that hid a
 * total compound-ref-preserve failure for nine days.
 *
 * ⚠ COMPRESS IS THE ONE KIND WHERE MEMBERSHIP CHANGES, so the claim is not the sync kinds' "same
 * addresses, different forms". `filterCompressedRanges` rebuilds the message array IN PLACE
 * (`apply-management.ts:683`), so the removed range is genuinely ABSENT from the after-view and its
 * mass leaves through membership rather than through a form rewrite. That is precisely why design C
 * can price six intent kinds with one subtraction.
 */
describe("CP-ctx-058 ii-b-1c gate (b) — COMPRESS yields post-install forms", () => {
    it("the after-view drops the removed range and the before-view still carries it", async () => {
        const f = await stagedOverflowFixture(MATCHED)
        const views = viewsOf(f)

        const idsOf = (msgs: any[]) => new Set(msgs.map((m: any) => m.info.id))
        const before = idsOf(views.beforeMessages)
        const after = idsOf(views.afterMessages)

        // PREMISE: both views are non-degenerate. Two empty views would satisfy every set claim
        // below for the wrong reason.
        assert.ok(before.size > 0 && after.size > 0, "PREMISE: both views rendered messages")

        // The fixture compresses the R1..R2 range. Membership, not form, is what moves.
        const dropped = [...before].filter((id) => !after.has(id)).sort()
        assert.ok(
            dropped.length > 0,
            `the after-view must drop the compressed range (dropped: ${JSON.stringify(dropped)})`,
        )
        assert.ok(before.has("R1") && before.has("R2"), "PREMISE: the before-view carries the range")
        assert.ok(!after.has("R1") && !after.has("R2"), "the after-view must not carry the range")

        // DIRECTION: the mass genuinely leaves. Priced in a fixed arithmetic so this is a statement
        // about the views rather than about a counter.
        const counter = counterEqualToOrdinary(f.state)
        const beforeMass = priceViewInProjectionCurrency(
            views.beforeState,
            views.beforeMessages,
            counter,
            views.preAnchorMessageIds,
            "before",
        )
        const afterMass = priceViewInProjectionCurrency(
            views.afterState,
            views.afterMessages,
            counter,
            views.preAnchorMessageIds,
            "after",
        )
        assert.ok(
            beforeMass.pre + beforeMass.post > afterMass.pre + afterMass.post,
            "the compressed view must price below the uncompressed one",
        )
    })
})

/**
 * GATE (b) — BLOCK PRUNE, through a REAL block.
 *
 * §7.44 recorded this kind as fixture-blocked: a block hand-seeded with `seedCurrentLegacyBlocks`
 * and an empty compression floor stands in for nothing and never renders, so the case failed its own
 * premise. The repair is to stop seeding state and let a REAL compress mint the block — staging then
 * the real apply — which is the producer-driven route.
 */
describe("CP-ctx-058 ii-b-1c gate (b) — BLOCK prune is NOT expressed by design C (measured)", () => {
    it("a real block prune leaves the summary standing and credits zero", async () => {
        const f = await stagedOverflowFixture(MATCHED)
        // THE REAL APPLY — this is what mints the block, and it is why the block renders at all.
        const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
        assert.ok(applied, "fixture: the compress installed")
        const blockIds = f.state.outputAuthority.records
            .map((r: any) => r.createdBlockId)
            .filter((id: any) => typeof id === "number")
        assert.ok(blockIds.length > 0, "fixture: the apply minted a block")
        const blockId = blockIds[0]

        // Re-bind so the valuation has a transaction, and re-seed the trigger.
        updateContextUsage(f.state, f.config, f.logger, f.raw, new Set(), false)
        const tx = f.state.overflowBoundEffects?.transaction
        assert.ok(tx, "fixture: a transaction is bound for the block-prune step")
        f.state.contextAwareness.lastTokenCount = 19_999
        tx.base = 19_999

        // THE REAL PRODUCER, not a hand-built draft. `executePruneOperation` routes a `bN` ref to
        // `stageBlockPrune`, which resolves the block against the certifying `activeBlocks` snapshot
        // and enforces the CP-038 RA-1 GRANT. A hand-staged `blocks: [...]` draft bypasses both —
        // measured: it staged an operation the projected install then declined to express, which
        // reads as a design-C failure and is actually a skipped guard.
        f.state.promotedCallIds.add(blockGrantKey(blockId))
        f.ready()
        const staged = await executePruneOperation(
            f.context,
            { sessionID: f.state.sessionId!, messageID: "body-author" },
            [`b${blockId}`],
            "noise",
            "Prune",
        )
        assert.equal(
            f.state.stagedOps.length,
            1,
            `fixture: the real tool staged a block prune (${JSON.stringify(staged)?.slice(0, 220)})`,
        )
        assert.ok((f.state.stagedOps[0] as any).blocks, "fixture: the staged op carries `blocks`")

        const views = viewsOf(f)
        const rawText = (view: any[]) =>
            view
                .flatMap((m: any) => m.parts ?? [])
                .map((p: any) => (typeof p?.text === "string" ? p.text : String(p?.state?.output ?? "")))
                .join("\n")
        const beforeText = rawText(views.beforeMessages)
        const afterText = rawText(views.afterMessages)

        // PREMISE: the block's summary is genuinely rendered before the prune. Without this the
        // absence below is satisfied by a block that never appeared — the exact degeneracy that
        // defeated the hand-seeded attempt.
        assert.ok(
            beforeText.includes("SUMMARY PROOF"),
            "premise: the before-view renders the real block's summary",
        )
        // ⚠ MEASURED, AND RECORDED AS A FINDING RATHER THAN ASSERTED AS A SUCCESS.
        //
        // The block prune here is REAL: `executePruneOperation` routed `b<N>` to `stageBlockPrune`,
        // which resolved it against the certifying `activeBlocks` snapshot and enforced the CP-038
        // RA-1 grant. Yet the after-view still renders the block's summary, and the P effect is
        // exactly 0.
        //
        // The summary occurs in EXACTLY ONE place in both views — a synthesized `msg_icm_summary_*`
        // message — so this is not a stray match against the compress tool's own output, which was
        // the obvious instrument explanation and is ruled out by the location census below.
        //
        // WHAT THIS ESTABLISHES: design C's after-view does not express a BLOCK-domain removal.
        // `applyManagement` synthesizes the summary message from the compression view's active
        // blocks, and the projected install does not remove the block from whatever that replay
        // reads. WHAT IT DOES NOT ESTABLISH: which store that is. Naming a resolver here would be a
        // guess, and the audit is better served by the precise observation than by a plausible one.
        //
        // The safety consequence is the conservative one and it is observed rather than argued: an
        // unexpressed kind credits ZERO, so the base is under-adjusted, the projection stays HIGHER
        // than reality, and overflow withholds more than strictly necessary.
        const occurrences = (view: any[]) => {
            const where: string[] = []
            for (const m of view) {
                for (const p of (m.parts ?? []) as any[]) {
                    const t = typeof p?.text === "string" ? p.text : String(p?.state?.output ?? "")
                    if (t.includes("SUMMARY PROOF")) where.push(`${m.info.id}/${p.type}`)
                }
            }
            return where
        }
        const beforeAt = occurrences(views.beforeMessages)
        const afterAt = occurrences(views.afterMessages)
        assert.equal(beforeAt.length, 1, `premise: exactly one rendered summary before (${JSON.stringify(beforeAt)})`)
        assert.deepEqual(
            afterAt,
            beforeAt,
            "RECORDED: the block's summary survives the projected install unchanged",
        )
        void afterText

        const valued = valueStagedQueueInProjectionCurrency({
            state: f.state,
            config: f.config,
            logger: f.logger,
            messages: f.raw,
            compressionOmittedMessageIds: new Set<string>(),
        })
        assert.equal(
            valued.totalDelta,
            0,
            "RECORDED: an unexpressed kind credits ZERO — never a fabricated saving",
        )
        console.log(
            `[gate b block] staged through the REAL producer; summary at ${JSON.stringify(beforeAt)} ` +
                `survives; P effect = ${valued.totalDelta} (zero-credit bound observed)`,
        )
    })
})

/**
 * B8 RE-DERIVED — the OUTCOME half. `cp058-l5a-fixes.test.ts` pins how `requiresPValuation` is
 * constructed; these rows pin what each construction now EARNS, driven end to end through the real
 * preflight rather than inferred from the flag.
 *
 * ⚠ EACH ROW ASSERTS ITS OWN PREMISE — that P and E are numerically different — because a row whose
 * two figures coincide cannot tell which one the base consumed, and would pass under mutation `ci`.
 */
describe("CP-ctx-058 ii-b-1c B8 OUTCOME — a P != E queue is valued in P, then installed", () => {
    async function installsByPFigure(name: string, identity: any, factor: number) {
        const f = await stagedOverflowFixture(identity, "compress", factor)
        const tx = f.state.overflowBoundEffects!.transaction!
        assert.equal(tx.requiresPValuation, true, `${name}: PREMISE — P != E`)
        const baseBefore = tx.base
        assert.ok(baseBefore !== null, `${name}: fixture carries a base`)

        const valued = valueStagedQueueInProjectionCurrency({
            state: f.state,
            config: f.config,
            logger: f.logger,
            messages: f.raw,
            compressionOmittedMessageIds: new Set<string>(),
        })
        const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
        assert.ok(applied, `${name}: the queue installs`)
        assert.equal(f.state.stagedOps.length, 0, `${name}: the queue was consumed`)
        assert.ok(valued.preAnchorDelta !== 0, `${name}: PREMISE — the P figure is non-zero`)
        assert.notEqual(
            valued.preAnchorDelta,
            applied.preAnchorDelta,
            `${name}: PREMISE — P and E differ, so the base can match only one`,
        )
        assert.equal(
            tx.base,
            Math.max(0, baseBefore - valued.preAnchorDelta),
            `${name}: the base moved by the P figure`,
        )
        console.log(
            `[B8 outcome] ${name}: counter=${valued.counterKind} P=${valued.preAnchorDelta} E=${applied.preAnchorDelta}`,
        )
    }

    it("legacy-E x BYTELEN P installs, base adjusted in P", async () => {
        await installsByPFigure("bytelen", MISMATCHED, 1)
    })

    it("legacy-E x CLAUDE2x1.35 P installs, base adjusted in P", async () => {
        // The factor is the single variable: an unregistered Anthropic route's declared incumbent is
        // `claude2x<factor>`, and at 1.35 it is NOT unscaled legacy, so E and P genuinely differ.
        await installsByPFigure("claude2x1.35", MATCHED, 1.35)
    })

    it("CONTROL: P == E installs UNCHANGED — no P valuation runs, the E figure adjusts the base", async () => {
        const f = await stagedOverflowFixture(MATCHED)
        const tx = f.state.overflowBoundEffects!.transaction!
        assert.equal(tx.requiresPValuation, false, "PREMISE: the currencies agree")
        const baseBefore = tx.base!
        const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
        assert.ok(applied, "the agreeing case must keep working — this is most sessions")
        assert.ok(applied.preAnchorDelta !== 0, "PREMISE: the E figure is non-zero")
        assert.equal(
            tx.base,
            Math.max(0, baseBefore - applied.preAnchorDelta),
            "unchanged: with no P valuation the E-denominated figure is the base's own currency",
        )
    })
})

describe("CP-ctx-058 ii-b-1c — the gate the valuation belongs to", () => {
    it("reads the transaction's own request for a P valuation", () => {
        assert.equal(
            requiresProjectionValuation({ requiresPValuation: false } as any),
            false,
            "P == E needs no P valuation",
        )
        assert.equal(
            requiresProjectionValuation({ requiresPValuation: true } as any),
            true,
            "P != E does",
        )
        assert.equal(
            requiresProjectionValuation({ requiresPValuation: true, stale: true } as any),
            false,
            "a STALE record is refused — the consumer would decline to spend the figure",
        )
        assert.equal(requiresProjectionValuation(null), false, "and an absent one is not a request")
    })
})
