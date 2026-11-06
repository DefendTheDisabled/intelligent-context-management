/**
 * CP-ctx-058 L5b-ii-b-1c - what survives of the design-C projection-valuation suite in ICM 3.x.
 *
 * This file pinned v1's P valuation: v1's overflow tier zero (`applyQueueOnOverflowPreflight`)
 * valued a P != E queue by rendering before/after views (`renderProjectionValuationViews`,
 * `valueStagedQueueInProjectionCurrency`) and adjusted its transaction base by the result. That
 * orchestrator was removed from the 3.x line with its tier zero, and its calibration, residual,
 * failure-disposition, gate-(b) after-view, clone-bind/live-bind, B8-outcome, discriminator-3 and
 * T7 install arms were retired with it: their subject no longer runs. The v2 floor values tier
 * zero in its own selection's counter through the live install chain (`host/v2/floor.ts`
 * `projectQueue`); its currency, whole-queue retention and composed after-figure guards are
 * `host-v2-floor.test.ts` ("floor omitted valuation currency ...", "floor stale-member valuation
 * retains the WHOLE queue ...", "F3 composed after-figure ...", "A2 growth-heavy ...").
 *
 * What stays is what still runs: the LIVE install's expression of a block prune (step 0, now
 * driven through explicit `execute-management`), the install's own withheld-effects predicate
 * (`resolveAppliedCandidate`), and the standalone projection read.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { cloneStateForValuation } from "../lib/tools/projection-queue-valuation.js"
import {
    prepareDegradedCommitCandidate,
    prepareStagedQueue,
    resolveAppliedCandidate,
} from "../lib/state/staged-queue.js"
import { measureMessageTokensFor } from "../lib/tools/compress.js"
import { executePruneOperation } from "./kernel-tool-context.js"
import { blockGrantKey } from "../lib/messages/utils.js"
import { updateContextUsage } from "../lib/hooks.js"
import { projectOverflow } from "../lib/messages/overflow-protection.js"
import { cold, message, observe, productionFixture, text } from "./cp054-production-fixture.js"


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
    outgoing: { providerId: string; modelId: string } | null = null,
    // ⚠ SET BEFORE THE BIND, AND THAT ORDERING IS THE WHOLE POINT. `contextAwareness.enabled`
    // selects WHICH BINDER runs, so flipping it after `updateContextUsage` has already bound a
    // transaction does not produce the overflow-only path — it produces an enrolled binding that a
    // later flag change cannot retract. Measured: both discriminator-3 arms returned byte-identical
    // figures while the flag was flipped after the fixture, which is exactly what a mislabelled
    // second enrolled run looks like.
    enabled = true,
) {
    const f = productionFixture({ identity })
    ;(f.config as any).contextAwareness.enabled = enabled
    // ⚠ THE OUTGOING ROUTE IS CARRIED BY THE LAST USER MESSAGE, and it is the ONLY way to move P
    // without moving E. `productionFixture` stamps `identity` onto every raw message AND establishes
    // the ordinary epoch from it, so passing a GPT identity would qualify an o200k epoch and E would
    // follow P to the same arithmetic — `requiresPValuation:false`, and the row would silently test
    // the agreeing case. `resolveOverflowCounterIdentity` reads `getLastUserMessage(messages).info.model`
    // (`overflow-protection.ts:615`), so rewriting that one message moves the outgoing route alone.
    // This is the same separation `cp058-l5a-fixes.test.ts`'s `legacyEUnder` makes for the flag rows.
    if (outgoing) {
        const lastUser = [...f.raw].reverse().find((m: any) => m.info.role === "user")
        assert.ok(lastUser, "fixture: a user message carries the outgoing route")
        Object.assign(lastUser.info as any, {
            providerID: outgoing.providerId,
            modelID: outgoing.modelId,
            model: { providerID: outgoing.providerId, modelID: outgoing.modelId },
        })
    }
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
    // ⚠ TWO BINDERS, GATED FROM OPPOSITE SIDES OF THE SAME FLAG, AND EXACTLY ONE BINDS.
    // `updateContextUsage` is the ENROLLED binder and returns early when awareness is disabled
    // (`hooks.ts:1473`); `preflightOverflowAccounting` is the OVERFLOW-ONLY binder and returns
    // early when it is enabled (`hooks.ts:1998`). Production runs both per transform. Calling only
    // the first and flipping the flag afterwards does NOT produce the overflow-only path — it
    // produces an enrolled binding a later flag change cannot retract, which is what this fixture
    // did until measurement caught it.
    // 3.x has one binder (host/v2/accounting.ts forces awareness on), and no caller passes
    // enabled=false since v1's overflow-only arms retired (necessity recheck N2).
    const bound = f.state.overflowBoundEffects?.transaction
    assert.ok(
        bound,
        `fixture: the ${enabled ? "ENROLLED" : "OVERFLOW-ONLY"} binder bound a transaction to seed`,
    )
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

/**
 * Where "SUMMARY PROOF" is rendered, by message and part type. ONE definition, used by the step-0
 * live census and by the projection census below, so the two sides of the comparison cannot drift.
 */
function summaryOccurrences(view: any[]): string[] {
    const where: string[] = []
    for (const m of view) {
        for (const p of (m.parts ?? []) as any[]) {
            const t = typeof p?.text === "string" ? p.text : String(p?.state?.output ?? "")
            if (t.includes("SUMMARY PROOF")) where.push(`${m.info.id}/${p.type}`)
        }
    }
    return where
}

/**
 * Mint a REAL block: stage a compress, then let the REAL explicit execute install it (v1's overflow
 * preflight did so here until it was removed from the 3.x line).
 *
 * Returns the live census on BOTH sides of the mint, which is what calibrates the instrument in both
 * directions — see the step-0 case.
 */
async function mintedBlockFixture() {
    const f = await stagedOverflowFixture(MATCHED)
    const preMint = summaryOccurrences(observe(f, f.raw).model)
    // THE REAL APPLY — this is what mints the block, and it is why the block renders at all. It
    // runs as the fixture's PRIOR executor so the later block-prune execute binds its own commit
    // identity (an explicit commit is keyed on its executing call).
    const applied: any = await f.execute(true, true)
    assert.ok(!applied?.isError && f.state.stagedOps.length === 0, "fixture: the compress installed")
    const blockIds = f.state.outputAuthority.records
        .map((r: any) => r.createdBlockId)
        .filter((id: any) => typeof id === "number")
    assert.ok(blockIds.length > 0, "fixture: the apply minted a block")
    const postMint = summaryOccurrences(observe(f, f.raw).model)
    return { f, blockId: blockIds[0] as number, preMint, postMint }
}

/**
 * Grant and stage a block prune through the REAL PRODUCER, not a hand-built draft.
 *
 * `executePruneOperation` routes a `bN` ref to `stageBlockPrune`, which resolves the block against
 * the certifying `activeBlocks` snapshot and enforces the CP-038 RA-1 GRANT. A hand-staged
 * `blocks: [...]` draft bypasses both — measured: it staged an operation the projected install then
 * declined to express, which reads as a design-C failure and is actually a skipped guard.
 */
async function stageGrantedBlockPrune(f: any, blockId: number, advanceTail = false) {
    if (advanceTail) {
        // ⚠ A SECOND COMMIT NEEDS ITS OWN IDENTITY, and the fixture is what has to supply it.
        //
        // `commitIdentityKey` keys a `request-tail` commit on the RAW tail message, its tail part,
        // that part's index and the ordered-part fingerprint. An apply never mutates `raw`
        // (measured on v1's overflow preflight), so two applies over an unadvanced transcript can
        // bind the SAME identity — and
        // CJ-4.2 then re-validates the FIRST commit's exact record against the SECOND commit's
        // pre-commit omit set, which by then already contains what that record newly omitted.
        // Measured: `marginallyNewlyOmittedMessageIds is not omittedMessageIds minus the pre-commit
        // derived omit set (CJ-4.2) (block b1)` — the validator naming b1, a record this queue does
        // not touch. In production a second auto-apply cannot share a tail: the agent must author a
        // new tool call to stage anything, which appends to `raw`. So the transcript advances here.
        f.raw = [...f.raw, message("later-turn", 10, [text("later-text", "a subsequent turn")])]
    }
    // Re-bind so the valuation has a transaction, and re-seed the trigger.
    updateContextUsage(f.state, f.config, f.logger, f.raw, new Set(), false)
    const tx = f.state.overflowBoundEffects?.transaction
    assert.ok(tx, "fixture: a transaction is bound for the block-prune step")
    f.state.contextAwareness.lastTokenCount = 19_999
    tx.base = 19_999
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
}

/**
 * ⚠ STEP 0 — THE CONTROL THAT WAS NEVER RUN, AND IT DECIDES WHICH INVESTIGATION IS WORTH RUNNING.
 *
 * §7.45 measured that design C's PROJECTED after-view keeps the block's summary and attributed that
 * to the projection. The attribution was never tested: nobody established that the LIVE install
 * expresses the block prune either. If the live render also keeps the summary, this is not a
 * design-C gap at all, and every projection-side hypothesis about it is mis-framed.
 *
 * The instrument is `observe` — the production-shaped live render: it clones `raw`, runs the real
 * `applyManagement` over LIVE state, and asserts the raw evidence is unmutated. It is calibrated in
 * BOTH directions, because an instrument shown only to report ABSENCE has not been shown to report
 * PRESENCE (§7.45's rule, earned against a mojibake'd capture that read nine live names as missing).
 */
describe("CP-ctx-058 ii-b-1c STEP 0 — does the LIVE install express a block prune?", () => {
    it("the live render expresses a live install at all (sync prune, both directions)", async () => {
        const f = await stagedOverflowFixture(MATCHED, "prune")
        const before = observe(f, f.raw)
        assert.ok(
            String(before.output("bodyBB") ?? "").includes("RAW bodyBB"),
            "premise: the raw body renders live BEFORE the install",
        )
        const installed: any = await f.execute()
        assert.ok(!installed?.isError && f.state.stagedOps.length === 0,
            "premise: the sync prune installed live through the real explicit execute")
        const after = observe(f, f.raw)
        assert.ok(
            !String(after.output("bodyBB") ?? "").includes("RAW bodyBB"),
            "the live render EXPRESSES a live install — so a survival below is about the block domain, not this instrument",
        )
    })

    it("the EXPLICIT path expresses it too, and its PERSISTED projection agrees with live", async () => {
        // THE BRANCH OBLIGATION, discharged with the REAL WRITER rather than by reading the call
        // site. `projectPostInstallState` also builds explicit execute's persisted candidate, so if
        // it could not apply block deletions the sidecar would retain a block the live install
        // deleted — the persisted/live disagreement class measured at 19,485 vs 19,486. It does not
        // arise: `execute.ts:363` hands that projection the SAME `bound` it hands the live install
        // at `:371`, and a bound install installs the removal record (`staged-queue.ts:2656`).
        // Asserted here by restoring from the persisted sidecar and rendering THAT.
        // The live census is calibrated in both directions here (the former "MEASURED" case ran the
        // same census through v1's overflow preflight, removed from the 3.x line).
        const { f, blockId, preMint, postMint } = await mintedBlockFixture()
        assert.deepEqual(preMint, [], "NEGATIVE CONTROL: with no block minted the live render censuses ZERO summaries")
        assert.equal(postMint.length, 1, "POSITIVE CONTROL: the block's summary renders exactly once before the prune")
        await stageGrantedBlockPrune(f, blockId, true)
        const result: any = await f.execute()
        assert.ok(
            !result?.isError,
            `premise: execute-management applied the block prune (${JSON.stringify(result)?.slice(0, 240)})`,
        )
        const live = summaryOccurrences(observe(f, f.raw).model)
        assert.deepEqual(live, [], "the explicit live install expresses the block prune")
        const restored = await cold(f, f.raw)
        const persisted = summaryOccurrences(observe(restored, f.raw).model)
        assert.deepEqual(
            persisted,
            live,
            "the PERSISTED projection agrees with live — no persisted/live disagreement",
        )
    })
})

/**
 * ⚠ R-C7's TRIGGER, EVIDENCED DIRECTLY — because no mutation can reach it while R-C6 holds.
 *
 * R-C7 refuses to value a queue whose staged effects the projected install would withhold, and it
 * asks the install's OWN rule to decide: `resolveAppliedCandidate`, the same function
 * `installStagedQueue` consults at `staged-queue.ts:2643`, rather than a second predicate spelling
 * the rule again here.
 *
 * While R-C6's clone-bind succeeds there is nothing to withhold, so a mutation that removes the
 * refusal changes no observable — that is what defence in depth means, not dead code, and a
 * mutation which cannot fail is not coverage. So the trigger is driven directly instead, in BOTH
 * directions: live when unbound, silent when bound.
 */
describe("CP-ctx-058 R-C7 — the withheld-effects trigger is live and discriminating", () => {
    it("the production predicate reports withheld seqs unbound, and none bound", async () => {
        const { f, blockId } = await mintedBlockFixture()
        await stageGrantedBlockPrune(f, blockId, true)

        const clone = cloneStateForValuation(f.state)
        const preparedClone = prepareStagedQueue(
            clone,
            f.raw,
            f.logger,
            measureMessageTokensFor(clone, new Set<string>()),
        )
        const unbound = prepareDegradedCommitCandidate(clone, preparedClone, null)

        // POSITIVE — unbound, the block removal IS withheld, so R-C7 has something to refuse.
        const withheldUnbound = resolveAppliedCandidate(unbound, null).withheldSeqs
        assert.ok(
            withheldUnbound.length > 0,
            `R-C7's trigger is LIVE: an unbound install withholds this queue (${JSON.stringify(withheldUnbound)})`,
        )

        // ⚠ CONFUSABLE NEGATIVE — a predicate that ALWAYS reported withholding would satisfy the
        // assertion above vacuously. Given a bound commit it must report nothing withheld.
        assert.deepEqual(
            [...resolveAppliedCandidate(unbound, {} as any).withheldSeqs],
            [],
            "and it DISCRIMINATES: given a bound commit it withholds nothing",
        )
    })
})

describe("CP-ctx-058 T7 - the standalone projection is a read", () => {
    it("STANDALONE projection: consumes the bound transaction, installs nothing", async () => {
        const f = await stagedOverflowFixture(MISMATCHED)
        const tx = f.state.overflowBoundEffects!.transaction!
        assert.equal(tx.requiresPValuation, true, "PREMISE: the mismatch is admitted")
        const baseBefore = tx.base
        // The projection is a READ. It must not value, install, or consume the queue — the
        // distinction T7 asks to be tested separately from the binders.
        const projection = projectOverflow(f.state, f.config, f.raw, new Set())
        assert.ok(projection, "the standalone projection still runs")
        assert.equal(projection.components.baseTokens, baseBefore, "it reads the bound base")
        assert.equal(f.state.stagedOps.length, 1, "the queue is untouched by a projection")
        assert.equal(tx.base, baseBefore, "and so is the base")
    })
})
