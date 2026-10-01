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
    cloneStateForValuation,
    priceViewInProjectionCurrency,
    projectionBindInputsFor,
    renderProjectionValuationViews,
    requiresProjectionValuation,
    valueStagedQueueInProjectionCurrency,
    viewSideOf,
} from "../lib/tools/projection-queue-valuation.js"
import {
    prepareDegradedCommitCandidate,
    prepareStagedQueue,
    resolveAppliedCandidate,
} from "../lib/state/staged-queue.js"
import {
    collectRemovedMass,
    measureMessageTokensFor,
    removedMassOverhead,
    resolveRemovedMassRepresentation,
} from "../lib/tools/compress.js"
import { countBody, selectedBodyCounter } from "../lib/state/ordinary-accounting.js"
import { executePruneOperation } from "../lib/tools/prune-shared.js"
import { createPruneTool } from "../lib/tools/prune.js"
import { createDistillTool } from "../lib/tools/distill.js"
import { blockGrantKey, generateStableId, isIcmGeneratedMessage } from "../lib/messages/utils.js"
import { resolveRequestTailBoundary } from "../lib/state/bind.js"
import {
    updateContextUsage,
    applyQueueOnOverflowPreflight,
    preflightOverflowAccounting,
} from "../lib/hooks.js"
import {
    projectOverflow,
    resolveStepOverflowCounter,
    PER_MESSAGE_OVERHEAD,
} from "../lib/messages/overflow-protection.js"
import { setContextCount } from "../lib/state/context-count.js"
import {
    callbackEnvelopePrefix,
    callbackEnvelopeSuffix,
    classifyAsyncCallbacks,
} from "../lib/messages/async-task-return.js"
import { cold, message, observe, productionFixture, text } from "./cp054-production-fixture.js"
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
    const counter = selectedBodyCounter(state)
    return {
        count: (t: string) => counter.count(t),
        countBatch: (ts: readonly string[]) => counter.countBatch([...ts]),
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
    if (!enabled) preflightOverflowAccounting(f.state, f.config, f.logger, f.raw)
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
 * A staged REGION operation over a real async callback, on an overflow-triggering fixture.
 *
 * ⚠ THE CALLBACK IS BUILT BY THE PRODUCER SHAPE, NOT HAND-ASSEMBLED. §7.44 tried a hand-built
 * callback conversation and the region ref would not resolve (`no message with that ref`); the
 * repair is the construction `gatec2-r3-degraded-region-withholding.test.ts` already drives — a
 * Task-start stub in `R1` plus a synthetic callback message carrying the real envelope — with
 * `classifyAsyncCallbacks` asserted as the fixture's own premise so a mis-shaped callback fails
 * AS a fixture rather than as a design-C result.
 */
async function stagedRegionOverflowFixture(identity: any, kind: "prune" | "distill") {
    const f = productionFixture({ identity })
    // ⚠ PIN THE FACTOR, for the reason `stagedOverflowFixture` states: left at the config default
    // of 1.35 an Anthropic route's declared incumbent is `claude2x1.35`, which is NOT unscaled
    // legacy, so a fixture meant to be MATCHED silently becomes a mismatch. Measured exactly that
    // while building this — `requiresPValuation` came back true under `MATCHED`.
    ;(f.config as any).contextAwareness.overflowProtection.anthropicTokenFactor = 1
    const CHILD = "ses_child00000000000000000000000000"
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
            metadata: { background: true, sessionId: CHILD, jobId: CHILD, parentSessionId: f.state.sessionId },
            time: { start: 1, end: 2 },
        },
    }
    ;(f.raw.find((m: any) => m.info.id === "R1") as any).parts.push(start)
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
        "fixture: the producer shape really classifies as an async callback",
    )

    const ref = "msg9000-task_result"
    // ⚠ THE REAL TOOLS, NOT `f.body()`. That fixture helper resolves its target through
    // `outputRef`, which addresses raw tool CALL IDs — a region ref is not one, so it asserts
    // `raw call msg9000-task_result exists` and fails as a fixture. Calling the tool's own
    // `execute` IS the production staging path for a region, and it is what mints the authored key.
    f.ready()
    await f.own("body-author")
    const staged: any =
        kind === "prune"
            ? await createPruneTool(f.context).execute(
                  { ids: [ref] },
                  f.callContext("body-author", "prune-call"),
              )
            : await createDistillTool(f.context).execute(
                  { targets: [{ id: ref, distillation: "SMALL REGION" }] },
                  f.callContext("body-author", "distill-call"),
              )
    assert.ok(!staged?.isError, `fixture: region ${kind} staged (${JSON.stringify(staged)?.slice(0, 200)})`)
    assert.equal(f.state.stagedOps.length, 1, "fixture: exactly one queued region operation")

    updateContextUsage(f.state, f.config, f.logger, f.raw, new Set(), false)
    const tx = f.state.overflowBoundEffects?.transaction
    assert.ok(tx, "fixture: a transaction is bound")
    f.state.contextAwareness.lastTokenCount = 19_999
    tx.base = 19_999
    const projection = projectOverflow(f.state, f.config, f.raw, new Set())
    assert.ok(
        projection && projection.projected > projection.triggerThreshold,
        "fixture: overflow genuinely triggers",
    )
    return { f, ref }
}

/** The callback's rendered text in a view — where a REGION actually lives. */
const regionTextIn = (view: any[]): string =>
    ((view.find((m: any) => m.info.id === "callback")?.parts?.[0] as any)?.text ?? "") as string

/** Design C's figure, computed from the views PRODUCTION rendered, priced with `counter`. */
function figureFromViews(views: any, counter: OverflowTokenCounter): number {
    const before = priceViewInProjectionCurrency(
        views.beforeState,
        views.beforeMessages,
        counter,
        views.partition,
        "before",
    )
    const after = priceViewInProjectionCurrency(
        views.afterState,
        views.afterMessages,
        counter,
        views.partition,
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
        bind: projectionBindInputsFor(f.state, f.config, f.raw),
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
            bind: projectionBindInputsFor(f.state, f.config, f.raw),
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
            stillPresent.partition,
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

/**
 * ⚠ ITEM 3 — THE −25 RESIDUAL, ITEMISED TERM BY TERM RATHER THAN NAMED.
 *
 * §7.45 measured the divergence at −29, ruled that design C was missing per-message framing, added
 * the term, and measured −25 remaining. §7.45 and §7.48 both recorded "the staging-vs-apply method
 * difference" as its explanation — which is a HYPOTHESIS until the terms are shown, and it was
 * asked for twice. This shows them.
 *
 * E's arithmetic is `countBody(contents) + removedMassOverhead(collected)` over a membership walk
 * (`compress.ts:992-1089`), plus consumed summaries, less the summary it mints. Design C's is a
 * before/after view difference of `presentedPartContribution` texts plus a framing allowance per
 * in-scope message present in each view. EVERY E TERM BELOW IS DERIVED FROM THE PRODUCTION
 * FUNCTION, never from a re-typed constant: `MSG_OVERHEAD`/`TOOL_OVERHEAD`/`THINKING_OVERHEAD` are
 * module-private in `compress.ts`, and a second copy here would be the drift class this CP has
 * closed at four addresses. Each is extracted by asking `removedMassOverhead` for one count at a
 * time — the production function, one term per call.
 *
 * Design C's split uses calibration (i)'s established identity rather than a second scope
 * predicate: with a physically distinct doubling counter, `doubled = 2·text + framing` and
 * `figure = text + framing`, so `text = doubled − figure` and `framing = figure − text`.
 */
describe("CP-ctx-058 ii-b-1c — the −25 residual, ITEMISED", () => {
    it("reconstructs E from its own terms, then diffs each against design C's", async () => {
        const f = await stagedOverflowFixture(MATCHED)
        const op: any = f.state.stagedOps[0]
        assert.equal(op.tool, "compress", "premise: the fixture's queue is the compress this measures")

        // ---- E's SIDE, through E's own producers -------------------------------------------
        //
        // ⚠ THE OP MUST BE OUT OF `stagedOps` WHILE ITS OWN MASS IS RESOLVED, and discovering why
        // cost a void instrument — recorded because it is `71a086f`'s defect class, reproduced.
        // `resolveRemovedMassRepresentation` renders the removed subset through the real
        // `applyManagement` under a speculative omission overlay built from `state.stagedOps`. With
        // THIS compress staged, the overlay already omits R1/R2, so the subset renders EMPTY and
        // every term reads 0 — measured `copyIds=[] directFilter=2`, i.e. the same filter over the
        // same array finds both messages directly. E's own producer never meets this because it
        // runs at STAGING time, before the op joins the queue. Removing it for the call reproduces
        // that condition exactly; the premise below is what stops a silent empty from passing.
        const savedOps = f.state.stagedOps
        f.state.stagedOps = [] as any
        const rep = resolveRemovedMassRepresentation(
            f.state,
            f.config,
            f.raw,
            op.manageableMessageIds,
            op.consumedBlockIds,
        )
        f.state.stagedOps = savedOps
        assert.equal(f.state.stagedOps.length, 1, "premise: the queue is restored after the resolve")
        assert.ok(rep, "premise: E's removed-mass representation resolves")
        // ⚠ THE NON-DEGENERATE PREMISE, AND IT IS WHAT CAUGHT THE VOID INSTRUMENT. An empty subset
        // prices every term at 0, and a table of zeros reads exactly like "design C already carries
        // what E carries" — a false agreement, in the direction that looks like good news.
        assert.equal(
            rep.removedCopy.length,
            op.manageableMessageIds.length,
            `premise: the removed subset rendered non-empty (${JSON.stringify(rep.removedCopy.map((m: any) => m.info.id))})`,
        )
        const collected = collectRemovedMass(
            rep.estimateState,
            rep.removedIds,
            rep.removedCopy,
            rep.omittedMessageIds,
            rep.unwithheldActive,
        )
        const counter = selectedBodyCounter(f.state)
        const only = (k: "msgCount" | "toolCount" | "thinkingCount") =>
            removedMassOverhead({
                contents: [],
                replayedReasoning: [],
                msgCount: k === "msgCount" ? collected.msgCount : 0,
                toolCount: k === "toolCount" ? collected.toolCount : 0,
                thinkingCount: k === "thinkingCount" ? collected.thinkingCount : 0,
            })
        const eText = countBody(counter, collected.contents)
        const eMsgOverhead = only("msgCount")
        const eToolOverhead = only("toolCount")
        const eThinkOverhead = only("thinkingCount")
        const eConsumedSummaries = countBody(counter, rep.consumedSummaries)
        // THE PRODUCER'S OWN SCALAR, not a re-count. The op carries `expandedSummary` (the text)
        // and `newSummaryTokens` (its counted cost); there is no `op.summary`, and asking
        // `countBody` for one returned 0 — a term that silently vanished from the first draft of
        // this table and made the reconstruction miss by exactly the summary.
        const eSummaryCost = op.newSummaryTokens as number
        assert.ok(eSummaryCost > 0, "premise: the compress minted a summary with a counted cost")

        // ⚠ THE E SIDE MUST RECONSTRUCT E'S OWN FIGURE BEFORE ANY DIFF MEANS ANYTHING. An
        // itemisation that does not close is a list of plausible numbers, not an account.
        const eRebuilt =
            eText + eMsgOverhead + eToolOverhead + eThinkOverhead + eConsumedSummaries - eSummaryCost
        assert.equal(
            eRebuilt,
            op.plannedDelta,
            "CLOSES: E's staged figure is exactly the sum of the terms below",
        )

        // ---- DESIGN C's SIDE, split by calibration (i)'s identity ---------------------------
        const views = viewsOf(f)
        const inE = figureFromViews(views, counterEqualToOrdinary(f.state))
        const doubled = figureFromViews(views, doublingCounter(f.state))
        const cText = doubled - inE
        const cFraming = inE - cText
        assert.equal(cText + cFraming, inE, "premise: design C's split reconstructs its own figure")

        const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
        assert.ok(applied, "premise: the queue installed, so an E record exists to compare against")

        const rows = [
            ["E text (countBody over removed contents)", eText, cText, "design C's text term"],
            ["E per-message overhead", eMsgOverhead, cFraming, "design C's framing term"],
            ["E per-tool overhead", eToolOverhead, 0, "design C carries NO per-tool envelope"],
            ["E per-thinking overhead", eThinkOverhead, 0, "design C carries NO per-thinking envelope"],
            ["E consumed summaries", eConsumedSummaries, 0, "folded into design C's text difference"],
            ["E summary cost (subtracted)", -eSummaryCost, 0, "folded into design C's text difference"],
        ] as const
        console.log("[item 3] TERM-BY-TERM — E vs design C")
        for (const [name, e, c, note] of rows) {
            console.log(`[item 3]   ${name.padEnd(42)} E=${String(e).padStart(6)}  C=${String(c).padStart(6)}  Δ=${String(c - e).padStart(6)}  ${note}`)
        }
        console.log(
            `[item 3] counts: msgs=${collected.msgCount} tools=${collected.toolCount} ` +
                `thinking=${collected.thinkingCount}; consumedSummaries=${rep.consumedSummaries.length}`,
        )
        console.log(
            `[item 3] E STAGED rebuilt from its terms=${eRebuilt} === op.plannedDelta=${op.plannedDelta}; ` +
                `liveRemoved=${op.liveRemoved} newSummaryTokens=${eSummaryCost}`,
        )
        console.log(
            `[item 3] design C β(E)=${inE} (text=${cText} framing=${cFraming}); ` +
                `E APPLY-TIME record=${applied.totalDelta}; divergence β−E(apply)=${inE - applied.totalDelta}`,
        )

        // ⚠ FINDING A — §7.45's STANDING HYPOTHESIS IS FALSIFIED FOR THIS FIXTURE.
        //
        // §7.45 recorded: "The most likely residual is a per-TOOL envelope rather than a per-message
        // one: E's removed-mass arithmetic carries `TOOL_OVERHEAD = 65` alongside the per-message 4,
        // and the compressed range in this fixture carries tool parts. That is a hypothesis, not a
        // measurement; it is recorded so the next session tests it rather than re-derives it."
        //
        // TESTED. The compressed range carries NO tool parts at all — `toolCount` is 0 — so the
        // per-tool envelope contributes EXACTLY ZERO to this fixture's residual and cannot be any
        // part of it. Asserted rather than printed, so the falsification cannot quietly rot back
        // into a hypothesis: if a later fixture change introduces tool parts, this fails and the
        // question is reopened deliberately.
        assert.equal(collected.toolCount, 0, "FALSIFIED: the compressed range carries no tool parts, so TOOL_OVERHEAD cannot explain the residual")
        assert.equal(eToolOverhead, 0, "FALSIFIED: the per-tool envelope contributes zero here")

        // ⚠ FINDING B — "THE STAGING-vs-APPLY METHOD DIFFERENCE" DOES NOT NAME THE −25.
        //
        // §7.45 and §7.48 both explained the residual as design C's apply-time view difference
        // against E's staging-time speculative render. Measured, that account does not hold: E's
        // STAGING figure is `plannedDelta` (128 here), while the divergence is taken against E's
        // APPLY-TIME record (240). β(E)=215 sits BETWEEN them, and much nearer the apply-time
        // figure. So the −25 is a difference between two APPLY-TIME valuations, not between a
        // staged estimate and an applied one — and the staged/applied gap is itself far larger
        // (112 here) and a separate question.
        //
        // Pinned by ordering rather than by the exact figures, so the finding survives a fixture
        // whose masses differ while still failing if the three collapse together.
        assert.ok(
            op.plannedDelta < inE && inE < applied.totalDelta,
            `FINDING: staged E (${op.plannedDelta}) < design C β(E) (${inE}) < apply-time E (${applied.totalDelta}) — ` +
                `the residual is an apply-vs-apply difference, not staging-vs-apply`,
        )
        console.log(
            `[item 3] CLASSIFICATION — per-message envelope: E charges MSG_OVERHEAD per removed ` +
                `message (${eMsgOverhead} over ${collected.msgCount}), design C charges ` +
                `PER_MESSAGE_OVERHEAD per in-scope message present in each view (${cFraming} net). ` +
                `Per-tool and per-thinking envelopes: E carries them, design C does not — both are ` +
                `ZERO in this fixture, so neither is in the residual. Consumed summaries: none here. ` +
                `UNRESOLVED and named: E's APPLY-TIME total (${applied.totalDelta}) is produced by ` +
                `valueQueueApplication's compress arm over the BOUND commit, not by computeLiveRemoved, ` +
                `so its own terms are NOT itemised here; and op.manageableToolIds=` +
                `${JSON.stringify(op.manageableToolIds)} names body mass that design C's view ` +
                `difference captures and sumRemovedMessages does not.`,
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
                    bind: projectionBindInputsFor(f.state, f.config, f.raw),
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
            views.partition,
            "before",
        )
        const afterMass = priceViewInProjectionCurrency(
            views.afterState,
            views.afterMessages,
            counter,
            views.partition,
            "after",
        )
        assert.ok(
            beforeMass.pre + beforeMass.post > afterMass.pre + afterMass.post,
            "the compressed view must price below the uncompressed one",
        )

        // ⚠ THE PARTITION RULE'S OTHER DIRECTION — a carrier this queue MINTS, present in the
        // after-view only. The block case covers a carrier that LEAVES; this covers one that
        // ARRIVES, and both must take the side of the range they stand for. One rule, both views.
        //
        // The anchor is recovered by INVERTING THE MINT over raw — `generateStableId` is the single
        // definition both producers call (`apply-management.ts:637`, `context-observation.ts:647`),
        // so this asks the real identity rather than a lookalike derived here.
        const minted = [...after].filter((id: string) => !before.has(id))
        assert.equal(
            minted.length,
            1,
            `PREMISE: the compress minted exactly one carrier (${JSON.stringify(minted)})`,
        )
        const carrierId = minted[0]!
        const anchor = (f.raw as any[]).find(
            (m: any) => generateStableId("msg_icm_summary", m.info.id) === carrierId,
        )
        assert.ok(anchor, `PREMISE: the carrier's anchor is a raw message (${carrierId})`)
        // ⚠ THE PREMISE THAT MAKES THE EQUALITY DISCRIMINATE. If the anchor were itself post-anchor
        // both sides would read "post" under the mutation too, and `cx` would survive against a
        // green assertion — the "an assertion a mutation cannot break is not coverage" class.
        assert.equal(
            viewSideOf(anchor.info.id, views.partition),
            "pre",
            "PREMISE: the compressed range sits PRE-anchor, so the equality below can fail",
        )
        assert.equal(
            viewSideOf(carrierId, views.partition),
            viewSideOf(anchor.info.id, views.partition),
            "a minted carrier takes the anchor side of the range it replaces",
        )
        console.log(
            `[gate b compress] minted carrier ${carrierId} at anchor ${anchor.info.id}: side=` +
                `${viewSideOf(carrierId, views.partition)}; before(pre=${beforeMass.pre} ` +
                `post=${beforeMass.post}) after(pre=${afterMass.pre} post=${afterMass.post})`,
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
 * Mint a REAL block: stage a compress, then let the REAL overflow preflight install it.
 *
 * Returns the live census on BOTH sides of the mint, which is what calibrates the instrument in both
 * directions — see the step-0 case.
 */
async function mintedBlockFixture() {
    const f = await stagedOverflowFixture(MATCHED)
    const preMint = summaryOccurrences(observe(f, f.raw).model)
    // THE REAL APPLY — this is what mints the block, and it is why the block renders at all.
    const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
    assert.ok(applied, "fixture: the compress installed")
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
        // that part's index and the ordered-part fingerprint. `applyQueueOnOverflowPreflight` never
        // mutates `raw`, so two applies over an unadvanced transcript bind the SAME identity — and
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
        const installed = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
        assert.ok(installed, "premise: the sync prune installed live through the real preflight")
        const after = observe(f, f.raw)
        assert.ok(
            !String(after.output("bodyBB") ?? "").includes("RAW bodyBB"),
            "the live render EXPRESSES a live install — so a survival below is about the block domain, not this instrument",
        )
    })

    it("MEASURED: the live census across mint and block-prune install", async () => {
        const { f, blockId, preMint, postMint } = await mintedBlockFixture()
        assert.deepEqual(
            preMint,
            [],
            "NEGATIVE CONTROL: with no block minted the live render censuses ZERO summaries",
        )
        assert.equal(
            postMint.length,
            1,
            `POSITIVE CONTROL: a real minted block renders its summary exactly once live (${JSON.stringify(postMint)})`,
        )
        await stageGrantedBlockPrune(f, blockId, true)
        const installed = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
        assert.ok(
            installed,
            "premise: the granted block prune installed on LIVE state through the real preflight",
        )
        assert.ok(installed.opCount > 0, "premise: the install applied the operation rather than voiding it")
        const afterLive = summaryOccurrences(observe(f, f.raw).model)
        // ⚠ THE RESULT THAT REFRAMES §7.45. The LIVE install DOES express the block prune: the
        // summary is gone. So the projected after-view keeping it is a genuine projection/live
        // DIVERGENCE, not a block-prune rendering property — and §7.45's attribution, which was
        // never tested against this side, is confirmed in direction while its cause was not yet
        // known. The cause is `bound`; see the block case below.
        assert.deepEqual(
            afterLive,
            [],
            `the LIVE install removes the block's summary (${JSON.stringify(afterLive)})`,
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
        const { f, blockId, postMint } = await mintedBlockFixture()
        assert.equal(postMint.length, 1, "premise: the block's summary renders before the prune")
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

describe("CP-ctx-058 R-C6 gate (b) — BLOCK prune IS expressed, now that the projection binds", () => {
    it("the bound projection removes the summary and credits what the live install credits", async () => {
        const { f, blockId } = await mintedBlockFixture()
        await stageGrantedBlockPrune(f, blockId, true)

        // E'S OWN SIDE OF THE IDENTITY, READ FROM THE PRODUCER AND CAPTURED BEFORE THE INSTALL
        // CONSUMES THE QUEUE. `stageBlockPrune` stores the block's summary mass on the staged op
        // (`prune-shared.ts:749`), and that stored scalar IS E's block-prune delta (CP §6 row 5).
        // Without this the framing identity below would compare a measured P against an
        // unestablished E — an equality between two unestablished figures is satisfiable by
        // coincidence, which is the degeneracy this CP's record names repeatedly.
        // ⚠ CP-ctx-058 L6b — `tokens` IS THE SCALAR THE PRODUCER SPENDS. This read was
        // `b.tokens?.ordinary`, the ordinary half of the retired `BodyCountPair`; L6b collapsed
        // that pair to a number, so the half-selector now yields `undefined` and the premise
        // measures zero. `blocks` is `any` here, so the compiler saw nothing — the PREMISE
        // ASSERTION is what caught it, which is exactly why this file states its premises.
        const stagedSummaryMass = ((f.state.stagedOps[0] as any).blocks as any[]).reduce(
            (n: number, b: any) => n + (b.tokens ?? 0),
            0,
        )
        assert.ok(stagedSummaryMass > 0, "premise: the staged block carries a non-zero summary mass")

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
        // ⚠ R-C6 CLOSED THIS, SO THE CASE NOW ASSERTS THE INVERSE OF WHAT IT ONCE RECORDED.
        //
        // §7.45 measured the summary SURVIVING the projected install with a P effect of exactly 0;
        // §7.47 diagnosed the cause, which was an ARGUMENT rather than a store:
        // `renderProjectionValuationViews` passed `bound = null` to `projectPostInstallState`
        // (`execute.ts:740`), and an UNBOUND `installStagedQueue` withholds block-removal and
        // region operations WHOLE and by design — "with no bound commit there is no removal
        // record, so a block prune must be a TRUE NO-OP rather than a silent non-effect"
        // (CP-033 B-1, `staged-queue.ts:2617-2643`) — through the single call
        // `withheldStagedEffectsOf(blockRemovals, regionApplications)` at `:2466`.
        //
        // The valuation now BINDS on its clone with the caller's inputs, so the projected install
        // IS the install the live path performs. Hence the inversion: the summary is GONE from the
        // after-view, and under P = E the figure EQUALS what the live bound install credits rather
        // than the 0 it used to report.
        //
        // R-C7 stands behind that equality independently of R-C6: were anything the queue staged
        // still withheld from the projected install, the valuation would REFUSE rather than credit
        // it by absence. Mutation `cv` restores `bound = null`; `cw` removes the R-C7 check.
        const beforeAt = summaryOccurrences(views.beforeMessages)
        const afterAt = summaryOccurrences(views.afterMessages)
        assert.equal(beforeAt.length, 1, `premise: exactly one rendered summary before (${JSON.stringify(beforeAt)})`)
        assert.deepEqual(
            afterAt,
            [],
            `R-C6: the BOUND projection EXPRESSES the block prune — the summary is gone (${JSON.stringify(afterAt)})`,
        )
        void afterText

        const valued = valueStagedQueueInProjectionCurrency({
            state: f.state,
            config: f.config,
            logger: f.logger,
            messages: f.raw,
            compressionOmittedMessageIds: new Set<string>(),
            bind: projectionBindInputsFor(f.state, f.config, f.raw),
        })
        // ⚠ NON-ZERO FIRST. Two zeros agreeing would establish nothing — the degeneracy this CP's
        // record names four times — so the P figure must be real before any equality means
        // anything.
        // ⚠ NON-ZERO FIRST. Two zeros agreeing would establish nothing — the degeneracy this CP's
        // record names four times — so the P figure must be real before any comparison means
        // anything. It is the TOTAL that R-C6 restored: 0 before this landing, 29 now.
        assert.ok(
            valued.totalDelta > 0,
            `premise: the P figure is non-zero (${valued.totalDelta})`,
        )
        const installed = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
        assert.ok(installed, "premise: the same queue installs live")

        // How many summary CARRIERS the queue removes from the view, asked of the production
        // ownership predicate rather than of a text match: `isIcmGeneratedMessage` reads `info.id`,
        // which is what the renderer actually sets, and a content probe would conflate a carrier
        // with any message quoting the summary.
        const carriersIn = (view: any[]): Set<string> =>
            new Set(view.filter((m: any) => isIcmGeneratedMessage(m)).map((m: any) => m.info.id))
        const beforeCarriers = carriersIn(views.beforeMessages)
        const afterCarriers = carriersIn(views.afterMessages)
        const removedSummaryMessages = beforeCarriers.size - afterCarriers.size

        // ⚠ FINDING 1 (§7.48) — PINNED, NOT FIXED, AND NOW SETTLED AS A METHOD DIFFERENCE (§7.49).
        //
        // P totals 29 against E's 25, and the 4 is exactly `PER_MESSAGE_OVERHEAD × 1`. Design C
        // charges a framing allowance per in-scope message PRESENT in each view — its rule since
        // §7.45, and the growth walk's own rule (`messageCount * PER_MESSAGE_OVERHEAD`) — so a
        // message that leaves WHOLE credits its envelope on the before side and nothing on the
        // after side. E's block-prune delta is the stored summary MASS alone (CP §6 row 5).
        //
        // §7.45's framing finding MIRRORED: there design C was MISSING framing E carried (−29);
        // here it carries framing E omits (+4). Design C's is the transport-truthful figure for a
        // message that genuinely leaves the request; E's is the ordinary ledger's. Settled as a
        // method difference rather than a defect — L6 may revisit the E side, not this landing —
        // and pinned as an identity so the difference cannot drift silently. Mutation `cr` drops
        // the framing term and this identity collapses.
        //
        // BOTH SIDES' PREMISES FIRST. An identity between two unestablished figures is satisfiable
        // by coincidence.
        assert.equal(
            installed.preAnchorDelta,
            stagedSummaryMass,
            "premise (E side): E credits the stored summary mass alone",
        )
        assert.equal(
            beforeCarriers.size,
            1,
            `premise (P side): exactly one summary carrier stands in the before-view (${JSON.stringify([...beforeCarriers])})`,
        )
        assert.equal(
            afterCarriers.size,
            0,
            `premise (P side): the carrier is absent from the after-view (${JSON.stringify([...afterCarriers])})`,
        )
        assert.equal(
            valued.totalDelta - installed.preAnchorDelta,
            PER_MESSAGE_OVERHEAD * removedSummaryMessages,
            "PINNED: P exceeds E by exactly the framing envelope of the carriers removed",
        )

        // ⚠ FINDING 2 (§7.48) — THE PARTITION, CLOSED. This case measured the inverse before the fix.
        //
        // The whole saving landed POST-anchor (`pre=0 post=29`), because `preAnchorMessageIdsOf`
        // derives its set from the LIVE RAW array and a synthesized `msg_icm_summary_*` carrier can
        // never be in it (measured: `inPreAnchorSet=false`, the set covering 9 of 10 raw messages).
        // Since `hooks.ts` adjusts the transaction base by the PRE-anchor half ONLY, a block-only
        // queue moved the base by 0: R-C6 restored the credit into `totalDelta` while the base
        // adjustment stayed blind to it — a capability gap of the same shape, one layer down.
        //
        // A carrier now takes the anchor side of THE RANGE IT REPLACES. That is not a new rule: it
        // is the one `targetPositions` already applies to the block prune itself — "a block is
        // positioned by its ANCHOR, which is why the staged operation carries one per block"
        // (`staged-queue.ts:3714-3719`) — which is exactly why E called this saving pre-anchor all
        // along. The two currencies now agree about WHERE the saving sits and differ only by the
        // framing term pinned above. Mutation `cx` drops the carrier rule; the base moves 0 again.
        assert.equal(
            valued.postAnchorDelta,
            0,
            `PARTITION: none of the saving lands post-anchor (post=${valued.postAnchorDelta})`,
        )
        assert.equal(
            valued.preAnchorDelta,
            valued.totalDelta,
            "PARTITION: the whole saving is pre-anchor, so the transaction base actually moves",
        )
        assert.deepEqual(
            summaryOccurrences(observe(f, f.raw).model),
            [],
            "and live agrees with the projection that the summary is gone",
        )
        console.log(
            `[gate b block] R-C6: summary at ${JSON.stringify(beforeAt)} is GONE from the bound ` +
                `projection; P total=${valued.totalDelta} (pre=${valued.preAnchorDelta} ` +
                `post=${valued.postAnchorDelta}); live install credits ${installed.preAnchorDelta}; ` +
                `carriers removed=${removedSummaryMessages}; carrier side=` +
                `${viewSideOf([...beforeCarriers][0]!, views.partition)} ` +
                `(E mass=${stagedSummaryMass}, framing=${PER_MESSAGE_OVERHEAD})`,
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
/**
 * GATE (b) — THE TWO REGION KINDS, the last of the six, driven through their own fixtures.
 *
 * ⚠ WHY THESE COULD NOT BE DRIVEN BEFORE, AND WHAT CHANGED. §7.47 established by DEMONSTRATION
 * that region prune and region extract-distill could not reach a non-zero P effect while design C
 * passed `bound = null`: an unbound `installStagedQueue` withholds block-removal AND region
 * operations whole and by design (CP-033 B-1, `staged-queue.ts:2617-2643`), through the single call
 * `withheldStagedEffectsOf(blockRemovals, regionApplications)` at `:2466`. That was a property of
 * the mechanism, not a fixture difficulty — which is exactly why §7.47 declined to build the
 * fixtures and recorded the kinds as structurally withheld instead.
 *
 * R-C6 removed that cause for all three kinds at once by binding on the clone. §7.48 drove the
 * block kind and left the two region kinds as "expressible by construction, unmeasured here" —
 * the honest status, and the one this closes.
 *
 * P = E here, so the two figures are directly comparable. A region changes a callback's TEXT and
 * removes no message, so design C's per-message framing allowance appears identically in both
 * views and cancels in the subtraction — unlike the block case, where a whole carrier leaves and
 * the framing term is exactly the pinned P − E difference.
 */
describe("CP-ctx-058 R-C6 gate (b) — the REGION kinds ARE expressed by the bound projection", () => {
    async function drive(kind: "prune" | "distill") {
        const { f } = await stagedRegionOverflowFixture(MATCHED, kind)
        const tx = f.state.overflowBoundEffects!.transaction!
        assert.equal(tx.requiresPValuation, false, "PREMISE: P == E, so the figures are comparable")
        const stagedPlan = (f.state.stagedOps[0] as any).plannedDelta

        const views = viewsOf(f)
        assert.ok(views.bound, "premise: the projection BOUND its clone (R-C6)")
        const before = regionTextIn(views.beforeMessages)
        const after = regionTextIn(views.afterMessages)

        const valued = valueStagedQueueInProjectionCurrency({
            state: f.state,
            config: f.config,
            logger: f.logger,
            messages: f.raw,
            compressionOmittedMessageIds: new Set<string>(),
            bind: projectionBindInputsFor(f.state, f.config, f.raw),
        })
        const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
        assert.ok(applied, "premise: the same queue installs live through the real preflight")

        // ⚠ THE EQUALITY IS THE POINT, SO IT IS ASSERTED RATHER THAN PRINTED. Non-zero first: two
        // zeros agreeing would establish nothing.
        assert.ok(valued.totalDelta > 0, `premise: the P figure is non-zero (${valued.totalDelta})`)
        assert.equal(applied.representation, "bound-real", "the live install bound its commit")
        assert.equal(
            valued.totalDelta,
            applied.totalDelta,
            "under P == E the projection's figure EQUALS what the live install credits",
        )
        // And the framing term genuinely cancels here, which is what makes the equality EXACT
        // rather than approximate. The block case is the contrast: there a whole carrier leaves the
        // view, so P exceeds E by exactly `PER_MESSAGE_OVERHEAD × removedCarriers` (§7.49 finding 1).
        // A region rewrites a callback's text and removes no message, so both views carry the same
        // message count and the allowance subtracts to zero. If a future change made a region
        // remove its carrier, this equality breaks and says so.
        assert.equal(
            valued.postAnchorDelta,
            0,
            "the whole region saving is pre-anchor, so the base actually moves",
        )

        console.log(
            `[gate b region ${kind}] beforeLen=${before.length} afterLen=${after.length} ` +
                `P=${valued.totalDelta} (pre=${valued.preAnchorDelta} post=${valued.postAnchorDelta}) ` +
                `E=${applied.preAnchorDelta}/${applied.totalDelta} rep=${applied.representation} ` +
                `plan=${stagedPlan} counter=${valued.counterKind}`,
        )
        return { f, views, before, after, valued, applied, stagedPlan }
    }

    it("region EXTRACT-DISTILL: the after-view carries the replacement, and P is non-zero", async () => {
        const r = await drive("distill")
        // PREMISE FIRST — the raw body is genuinely there before, or the change below is vacuous.
        assert.ok(r.before.includes("RAW REGION BODY"), "premise: the raw region renders before")
        assert.ok(
            r.before.length > r.after.length,
            `the bound projection EXPRESSES the region distill (${r.before.length} -> ${r.after.length})`,
        )
        assert.ok(!r.after.includes("RAW REGION BODY"), "the raw body is gone from the after-view")
        assert.ok(r.valued.totalDelta > 0, `premise: the P figure is non-zero (${r.valued.totalDelta})`)
    })

    it("region PRUNE: the same expression, by the other kind", async () => {
        const r = await drive("prune")
        assert.ok(r.before.includes("RAW REGION BODY"), "premise: the raw region renders before")
        assert.ok(
            r.before.length > r.after.length,
            `the bound projection EXPRESSES the region prune (${r.before.length} -> ${r.after.length})`,
        )
        assert.ok(r.valued.totalDelta > 0, `premise: the P figure is non-zero (${r.valued.totalDelta})`)
    })
})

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

/**
 * ⚠ THE MANDATORY SAME-TAIL TEST (R-C6), and the digest control cannot stand in for it.
 *
 * Round 4 measured that two commits binding the SAME `request-tail` identity make CJ-4.2 reject the
 * whole queue: the validator re-checks the FIRST commit's exact record against the SECOND commit's
 * pre-commit omit set and fails closed, naming a block the queue never touched
 * (`compress-journal.ts:432`). R-C6 now performs TWO binds per preflight step over exactly one
 * request tail — the clone-bind inside the valuation, then the live bind.
 *
 * If the clone-bind wrote through any bind-side store the selective spread shares, the live bind
 * would hit precisely that rejection. The digest control would NOT catch it: the digest asserts
 * live state is UNCHANGED, whereas the hazard here is that the live bind still SUCCEEDS. And it is
 * reachable only on the P != E path, because that is the only path that clone-binds at all.
 */
describe("CP-ctx-058 R-C6 — clone-bind then live-bind over the SAME request tail", () => {
    it("the P != E production sequence binds twice on one tail and still installs", async () => {
        const f = await stagedOverflowFixture(MISMATCHED, "compress", 1)
        const tx = f.state.overflowBoundEffects!.transaction!
        assert.equal(
            tx.requiresPValuation,
            true,
            "PREMISE: P != E, so the preflight genuinely clone-binds before it live-binds",
        )
        const tailBefore = resolveRequestTailBoundary(f.raw)
        assert.ok(tailBefore, "PREMISE: the request tail is provable")

        const marker = f.events.length
        const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
        const events = f.events.slice(marker) as any[]

        // POSITIVE CONTROL — the clone-bind actually ran. Without it this case would pass equally
        // well on a step where no valuation happened, and would prove nothing whatever.
        assert.ok(
            events.some((e) => e.message === "Overflow queue valued in projection currency"),
            `control: the P valuation ran (${JSON.stringify(events.map((e) => e.message)).slice(0, 300)})`,
        )
        assert.ok(applied, "the LIVE bind over the SAME tail still installs")
        assert.ok(applied.opCount > 0, "and it applied the operation rather than voiding it")
        assert.equal(f.state.stagedOps.length, 0, "the queue was consumed")

        // THE DISCRIMINATOR — a shared bind-side store surfaces as a FAIL-CLOSED COMMIT, not as a
        // state diff. CJ-4.2 arrives through exactly this warning.
        assert.deepEqual(
            events
                .filter(
                    (e) =>
                        typeof e.message === "string" &&
                        e.message.includes("Overflow queue auto-apply failed"),
                )
                .map((e) => String(e.fields?.error ?? "").slice(0, 200)),
            [],
            "no fail-closed commit on the second bind",
        )
        assert.deepEqual(
            resolveRequestTailBoundary(f.raw),
            tailBefore,
            "and both binds saw ONE tail — the premise that makes this a collision test",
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
    async function installsByPFigure(
        name: string,
        identity: any,
        factor: number,
        outgoing: { providerId: string; modelId: string } | null = null,
    ) {
        const f = await stagedOverflowFixture(identity, "compress", factor, outgoing)
        const tx = f.state.overflowBoundEffects!.transaction!
        assert.equal(tx.requiresPValuation, true, `${name}: PREMISE — P != E`)
        // ⚠ THE ROW MUST PROVE IT EXERCISED THE CURRENCY IT NAMES. Each row's title asserts a
        // specific P arithmetic, and `name` is exactly the `counterKind` that arithmetic reports.
        // Without this a route change would silently redirect a row to `bytelen` — every other
        // assertion here would still pass, and the matrix would claim coverage it no longer had.
        // That is the B8 half §7.44 could only cover by flag: the o200k row asserted how
        // `requiresPValuation` is CONSTRUCTED and never which counter an install actually spent.
        const baseBefore = tx.base
        assert.ok(baseBefore !== null, `${name}: fixture carries a base`)

        const valued = valueStagedQueueInProjectionCurrency({
            state: f.state,
            config: f.config,
            logger: f.logger,
            messages: f.raw,
            compressionOmittedMessageIds: new Set<string>(),
            bind: projectionBindInputsFor(f.state, f.config, f.raw),
        })
        assert.equal(
            valued.counterKind,
            name,
            `${name}: PREMISE — the row spent the P arithmetic its title names`,
        )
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
            `[B8 outcome] ${name}: counter=${valued.counterKind} P=${valued.preAnchorDelta} ` +
                `E=${applied.preAnchorDelta} Ptotal=${valued.totalDelta} Ppost=${valued.postAnchorDelta}`,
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

    it("legacy-E x O200K P installs, base adjusted in P", async () => {
        // ⚠ THE THIRD B8 CELL, DRIVEN THROUGH THE OUTCOME PATH AT LAST. §7.44, §7.45, §7.48 and
        // §7.49 each recorded this row as "flag-only": `cp058-l5a-fixes.test.ts` proved an OpenAI
        // route makes `requiresPValuation` true, but nothing established which counter an install
        // then SPENT, or that the base moved by it. Bytes and a scaled Claude count were both driven;
        // the one genuinely modern, genuinely non-Claude arithmetic was not.
        //
        // E stays unscaled legacy because the fixture's identity is unchanged; only the outgoing
        // route moves. Measured here: P = 220 (o200k) against E = 240 (unscaled legacy), so the two
        // are close enough that a base taking the WRONG one still lands near the right answer —
        // which is precisely why the `notEqual` premise and the exact-base assertion both matter.
        await installsByPFigure("o200k", MISMATCHED, 1, { providerId: "openai", modelId: "gpt-5.6" })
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

/**
 * CP §10.3 DISCRIMINATOR 3 — "Profile-stable transaction (T4/T7): provider-base Q → auto-applied E
 * queue → ordinary-derived shared-state write → suppression → final projection. Use deliberately
 * different P/E values and different placeholder/real-summary sizes; assert both the consumed
 * bound-real partition and unchanged P."
 *
 * ⚠ WHY THIS EXISTS BESIDE `cp058-l5a-projection-transaction.test.ts`'s TWO HALVES, WHICH ALREADY
 * CARRY THE DISCRIMINATOR'S NAME. Both of those SIMULATE the middle of the sequence: the L5a half
 * writes the derived count and then hand-assigns `transaction.base = 250_000` to stand in for what
 * preflight does, and the L5b-ii half performs a bare write with no queue at all. Neither drives
 * `applyQueueOnOverflowPreflight`, so neither could observe the property activation introduced —
 * that a P figure and an E figure are produced in the same step and spent by DIFFERENT readers.
 * Before activation there was nothing to observe: `requiresPValuation` retained every P != E queue,
 * so no step ever carried both numbers at once.
 *
 * The sequence below is driven end to end through the real hook, on both binders.
 */
describe("CP-ctx-058 discriminator 3 — a profile-stable transaction, driven under ACTIVATION", () => {
    async function driveTheSequence(name: string, enrolled: boolean) {
        // THE BINDER IS SELECTED BEFORE THE BIND. `contextAwareness.enabled=false` disables
        // ordinary awareness while the transport floor still runs, and T7 requires that binder
        // tested SEPARATELY from the enrolled handlers rather than by a blanket guarantee.
        const f = await stagedOverflowFixture(MISMATCHED, "compress", 1, null, enrolled)
        const tx = f.state.overflowBoundEffects!.transaction!
        assert.equal(
            (f.config as any).contextAwareness.enabled,
            enrolled,
            `${name}: PREMISE — the intended binder is the one that bound this transaction`,
        )
        assert.equal(tx.requiresPValuation, true, `${name}: PREMISE — P != E`)

        // P's identity, its currency OBJECT and its counter, captured before anything mutates.
        const pProfile = tx.currency.profile?.profileId ?? null
        const pCurrency = tx.currency
        const pOrigin = tx.origin
        const pCounterKind = resolveStepOverflowCounter(f.state, f.config, f.raw).kind
        const baseBefore = tx.base!
        const stagedPlan = (f.state.stagedOps[0] as any).plannedDelta

        const valued = valueStagedQueueInProjectionCurrency({
            state: f.state,
            config: f.config,
            logger: f.logger,
            messages: f.raw,
            compressionOmittedMessageIds: new Set<string>(),
            bind: projectionBindInputsFor(f.state, f.config, f.raw),
        })

        // ── AUTO-APPLIED E QUEUE, through the real hook ───────────────────────────────────────
        const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
        assert.ok(applied, `${name}: the queue auto-applied`)
        const creditAfterApply = f.state.stats.manageTokenCounter
        const totalAfterApply = f.state.stats.totalManageTokens

        // ── ORDINARY-DERIVED SHARED-STATE WRITE ───────────────────────────────────────────────
        // §5.3 step 3's named hazard: "a provider/Q transaction must not become an E transaction
        // merely because preflight subsequently writes an ordinary-derived count."
        setContextCount(f.state, {
            count: 12_345,
            usagePct: 12,
            provenance: "derived",
            basis: { kind: "establish" },
        } as any)

        // ── SUPPRESSION + FINAL PROJECTION ────────────────────────────────────────────────────
        const projection = projectOverflow(f.state, f.config, f.raw, new Set())

        // ── PREMISES — three figures, all genuinely distinct ──────────────────────────────────
        // Without these the identities below are satisfiable by coincidence, which is the
        // degeneracy this CP's record names repeatedly.
        assert.notEqual(
            valued.preAnchorDelta,
            applied.preAnchorDelta,
            `${name}: PREMISE — P (${valued.preAnchorDelta}) and E (${applied.preAnchorDelta}) differ`,
        )
        assert.notEqual(
            stagedPlan,
            applied.preAnchorDelta,
            `${name}: PREMISE — the staged PLACEHOLDER (${stagedPlan}) and the REAL summary differ`,
        )
        assert.equal(
            applied.postAnchorDelta,
            0,
            `${name}: PREMISE — E is wholly pre-anchor, so the credit identity below is exact`,
        )

        // ── (a) THE CONSUMED BOUND-REAL PARTITION ─────────────────────────────────────────────
        assert.equal(applied.representation, "bound-real", `${name}: the applied arm is bound-real`)
        assert.equal(
            totalAfterApply,
            applied.preAnchorDelta,
            `${name}: credit/stats consumed the E-valued record`,
        )
        // THE DISCRIMINATING HALF. An equality alone would be satisfied by a stats sink that took
        // the P figure if the two ever coincided; these say WHICH numbers it refused.
        assert.notEqual(totalAfterApply, valued.preAnchorDelta, `${name}: stats did NOT take P`)
        assert.notEqual(totalAfterApply, stagedPlan, `${name}: stats did NOT take the placeholder`)
        assert.equal(creditAfterApply, 0, `${name}: the per-cycle counter rolled up and reset`)

        // ── (b) THE BASE MOVED BY THE P EFFECT'S PRE-ANCHOR PART ──────────────────────────────
        assert.equal(
            tx.base,
            Math.max(0, baseBefore - valued.preAnchorDelta),
            `${name}: the transaction base moved by P, not by E`,
        )
        assert.equal(
            projection?.components.baseTokens,
            tx.base,
            `${name}: the FINAL projection reads the P-adjusted base`,
        )

        // ── (c) P IS UNCHANGED THROUGH THE WHOLE SEQUENCE ─────────────────────────────────────
        // Identity, currency and the counter object — all three, because a change that preserved
        // the profile id while re-resolving the counter would satisfy a test that checked only the
        // id. Mutation `cz` re-resolves P after the E-derived write and must break this.
        assert.equal(tx.currency.profile?.profileId ?? null, pProfile, `${name}: P's profile is fixed`)
        assert.equal(tx.currency, pCurrency, `${name}: the SAME currency object, not an equal copy`)
        assert.equal(tx.origin, pOrigin, `${name}: P's origin is fixed`)
        assert.equal(
            resolveStepOverflowCounter(f.state, f.config, f.raw).kind,
            pCounterKind,
            `${name}: the step counter still resolves to P after the E-derived write`,
        )

        console.log(
            `[disc3 ${name}] P=${valued.preAnchorDelta} E=${applied.preAnchorDelta} ` +
                `rep=${applied.representation} plan=${stagedPlan} statsTotal=${totalAfterApply} ` +
                `base ${baseBefore}->${tx.base} projBase=${projection?.components.baseTokens} ` +
                `counter=${pCounterKind}`,
        )
        return { f, tx, valued, applied, projection }
    }

    it("ENROLLED binder: E credits, P adjusts the base, and P survives the whole sequence", async () => {
        const r = await driveTheSequence("enrolled", true)
        assert.ok(r.projection, "the final projection still runs")
    })

    it("OVERFLOW-ONLY binder (contextAwareness.enabled=false): the same separation holds", async () => {
        const r = await driveTheSequence("overflow-only", false)
        assert.ok(r.projection, "the final projection still runs")
    })

    it("CONTROL: with P == E there is ONE figure, and both readers take it", async () => {
        // ⚠ THE CONFUSABLE NEGATIVE. The cases above assert a SEPARATION — base takes P, stats take
        // E. That separation is only observable while the currencies differ; when they agree there
        // is a single number and both readers take it, which is what most sessions do. Without this
        // control the pair above could not distinguish "the readers are correctly separated" from
        // "the readers happen to disagree because something is wrong", and a regression that
        // collapsed the P path entirely would still leave them green.
        const f = await stagedOverflowFixture(MATCHED)
        const tx = f.state.overflowBoundEffects!.transaction!
        assert.equal(tx.requiresPValuation, false, "PREMISE: the currencies agree, so no P valuation")
        const pCurrency = tx.currency
        const baseBefore = tx.base!

        const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
        assert.ok(applied, "the agreeing path must keep working")
        assert.ok(applied.preAnchorDelta !== 0, "PREMISE: the E figure is non-zero")

        setContextCount(f.state, {
            count: 12_345,
            usagePct: 12,
            provenance: "derived",
            basis: { kind: "establish" },
        } as any)
        const projection = projectOverflow(f.state, f.config, f.raw, new Set())

        // ONE figure, both readers.
        assert.equal(
            tx.base,
            Math.max(0, baseBefore - applied.preAnchorDelta),
            "the base took the E figure, because here it IS the P figure",
        )
        assert.equal(f.state.stats.totalManageTokens, applied.preAnchorDelta, "and so did stats")
        assert.equal(projection?.components.baseTokens, tx.base, "the final projection follows")
        assert.equal(tx.currency, pCurrency, "and P is still fixed across the derived write")
    })
})

/**
 * CP §10.2 T7 — "Test enrolled optimize/cyclic handlers, separate `contextAwareness.enabled=false`
 * binder, standalone projection and actual enrollment guard separately; also disabled/no-limit/
 * no-base, healthy/unhealthy queue, present/absent queue and admitted E/Q mismatch. Bind before
 * model-bearing message removal."
 *
 * ⚠ WHAT IS NEW HERE, AND WHAT ALREADY STOOD. `cp058-l5a-projection-transaction.test.ts`'s T7
 * describe covers the ingress matrix for BINDING — which ingress binds a transaction and which
 * provably does not. Those cases stand unchanged. What none of them could cover is the DISPOSITION
 * an admitted E/Q mismatch earns, because at L5a a mismatch meant RETAIN: `requiresPValuation` was
 * a refusal, so no ingress ever installed one. Activation changed the disposition, not the binding,
 * so each ingress needs its mismatch arm re-asked.
 *
 * The two installing ingresses (enrolled, overflow-only) are driven end to end by discriminator 3
 * above. These are the remaining arms — the ones whose correct answer is that NOTHING is valued.
 */
describe("CP-ctx-058 T7 — each ingress's mismatch arm under ACTIVATION", () => {
    it("ABSENT queue: a mismatch with nothing staged installs nothing and values nothing", async () => {
        const f = await stagedOverflowFixture(MISMATCHED)
        f.state.stagedOps.length = 0
        const tx = f.state.overflowBoundEffects!.transaction!
        assert.equal(tx.requiresPValuation, true, "PREMISE: the mismatch is admitted")
        const baseBefore = tx.base
        const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
        assert.equal(applied, null, "no queue, no application")
        assert.equal(tx.base, baseBefore, "and the base is untouched — nothing was valued")
    })

    /**
     * ⚠ MEASURED FINDING — A KEYLESS QUEUE DOES NOT RETAIN, AND THE ROUND-7 BRIEF EXPECTED IT TO.
     *
     * The brief asked for "unhealthy queue (unhealthy → the existing retain, no valuation
     * attempted)". That is true of the unhealthiness the RETAIN path was built for — an
     * unresolvable projection profile, or CB-4's unprovable request tail — both already driven by
     * the two failure cases above ("throws ProjectionValuationError" / "the preflight turns that
     * throw into retain-and-withhold, disclosed").
     *
     * It is NOT true of a keyless op, and the difference is worth pinning because the shape looks
     * identical from the queue's side. `compileQueue`'s authored-key gate treats a keyless
     * operation as SUBSUMED rather than invalid (a keyless op reaching bind is necessarily
     * subsumed), so the queue compiles, `bindPreparedQueue` returns null, and BOTH the projection's
     * clone-bind and the live install then take the same unbound route. R-C7 does not refuse
     * because a compress is neither a block removal nor a region application, so nothing is
     * withheld. The result is a consistent DEGRADED application, not a retain.
     *
     * Measured: `representation=degraded-real-summary`, `opCount=1`, E=240, base 19999 → 18695.
     * The separation discriminator 3 establishes still holds on this route — the base moved by P
     * and stats took E — which is the reassuring half. The half worth recording is that "the queue
     * could not bind" and "the queue is retained" are NOT the same condition.
     */
    it("KEYLESS queue: an unbindable mismatch DEGRADES and installs — it does not retain", async () => {
        const f = await stagedOverflowFixture(MISMATCHED)
        const tx = f.state.overflowBoundEffects!.transaction!
        assert.equal(tx.requiresPValuation, true, "PREMISE: the mismatch is admitted")
        const valued = valueStagedQueueInProjectionCurrency({
            state: f.state,
            config: f.config,
            logger: f.logger,
            messages: f.raw,
            compressionOmittedMessageIds: new Set<string>(),
            bind: projectionBindInputsFor(f.state, f.config, f.raw),
        })
        delete (f.state.stagedOps[0] as any).authoredKey
        const baseBefore = tx.base!
        const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())

        assert.ok(applied, "it INSTALLS rather than retaining")
        assert.equal(
            applied.representation,
            "degraded-real-summary",
            "and does so on the DEGRADED route, because neither bind produced a commit",
        )
        assert.equal(f.state.stagedOps.length, 0, "the queue was CONSUMED, not retained")
        // The separation still holds on the degraded route — this is the half that reassures.
        assert.equal(
            tx.base,
            Math.max(0, baseBefore - valued.preAnchorDelta),
            "the base still moved by the P figure",
        )
        assert.equal(
            f.state.stats.totalManageTokens,
            applied.preAnchorDelta,
            "and stats still took the E figure",
        )
        assert.notEqual(valued.preAnchorDelta, applied.preAnchorDelta, "PREMISE: P and E differ")
    })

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

    it("NO-BASE: a mismatch with no transaction base values nothing", async () => {
        const f = await stagedOverflowFixture(MISMATCHED)
        const tx = f.state.overflowBoundEffects!.transaction!
        assert.equal(tx.requiresPValuation, true, "PREMISE: the mismatch is admitted")
        tx.base = null
        const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
        // MEASURED: nothing applies, the queue survives whole, and no base is invented. A null base
        // means the step has no counted scope to adjust, so a P figure would have nothing to move.
        assert.equal(applied, null, "no base, no application")
        assert.equal(tx.base, null, "a null base is not invented by the valuation")
        assert.equal(f.state.stagedOps.length, 1, "the queue is retained for a later execute")
    })

    it("STALE transaction: a mismatch on a stale record is refused, keeping the pre-activation path", async () => {
        const f = await stagedOverflowFixture(MISMATCHED)
        const tx = f.state.overflowBoundEffects!.transaction!
        assert.equal(tx.requiresPValuation, true, "PREMISE: the mismatch is admitted")
        ;(tx as any).stale = true
        const baseBefore = tx.base
        const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
        // `requiresProjectionValuation` refuses a stale record because the consumer at the other
        // end declines to spend a figure against one — the two agree by construction.
        assert.equal(
            requiresProjectionValuation(tx as any),
            false,
            "a stale record is not a request for a P valuation",
        )
        // MEASURED: the pre-activation disposition survives for exactly this population — nothing
        // applies, the base is untouched, and the queue is retained whole. This is the one arm
        // where activation deliberately did NOT change the answer.
        assert.equal(applied, null, "a stale record keeps the pre-activation retain")
        assert.equal(tx.base, baseBefore, "and the base never moved")
        assert.equal(f.state.stagedOps.length, 1, "the queue is retained whole")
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
