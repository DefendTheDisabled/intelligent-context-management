/**
 * CP-ctx-058 L9-R1 — ONE ANCHOR DECISION, AT PART GRANULARITY.
 *
 * L9-R (plan §7.67 R1) settled the anchor-message tool-part residual as EVIDENCE and a safety
 * property, and deliberately built no arithmetic. This file is the arithmetic.
 *
 * THE TWO POPULATIONS, AND WHY ONE SURFACE CANNOT SERVE BOTH. The host appends every `step-start`
 * and `step-finish` to the SAME assistant message and OVERWRITES `assistantMessage.tokens` at each
 * step-finish (`packages/opencode/src/session/processor.ts:709-746`), so a message's reading is its
 * FINAL step's usage. That splits the anchor message's own tool parts in two:
 *
 *   - a part with a LATER `step-start` in its own message was carried in a later step of that
 *     message, whose step-finish rewrote the reading => it IS inside the base;
 *   - a part at the message's FINAL step was produced after the reading => it is NOT.
 *
 * Before this landing both surfaces answered one rule for both populations, in opposite directions:
 * the partition (`isPreAnchorOperation`, `preAnchorMessageIdsOf`) called the WHOLE anchor message
 * pre-anchor, while the growth walk charged EVERY tool part at `i === anchorIdx` "regardless of the
 * anchor rule". Measured at L9-R: base 429 AND growth 429 for one prune of either population,
 * ratio 2.000, against 389/0 for a genuinely pre-anchor target on an earlier message.
 *
 * The two errors are NOT the same error, and that is the point:
 *
 *   - EARLIER-step part: the base holds it, so the walk's charge is a standing conservative
 *     OVER-charge. `before` reads TRUE + X; the 2S drop lands on truth by accident.
 *   - FINAL-step part: the base never held it, so subtracting it removes a saving the base never
 *     had. `before` is exact and `after` reads TRUE − X: an UNDER-projection, the one direction
 *     the transport floor cannot absorb.
 *
 * HOW THESE CASES DERIVE THEIR EXPECTATIONS — independently, never through the code under test.
 * Two routes, deliberately different in kind:
 *
 *   1. PLACEMENT INVARIANCE (the no-queue cases). A tool output the reading already holds costs the
 *      projection NOTHING, wherever it sits — so moving it between the anchor message's earlier
 *      step and a genuinely pre-anchor message must leave every projection component identical.
 *      The expectation is a structural invariant, not a number this code produced. Its confusable
 *      NEGATIVE is the same move performed on a FINAL-step part, which must CHANGE the projection,
 *      because that part really is growth. Without the negative, "equal" would be satisfied by a
 *      walk that had simply stopped charging the anchor message at all.
 *   2. COMPONENT RECONCILIATION (the queue cases). `ProjectionComponents` is a seven-term sum, so
 *      asserting the six unchanged terms term-by-term makes "the movement is growth's alone" an
 *      identity rather than a claim. This is the L5 activation audit's own method
 *      (`2026-09-16T22-44_review_cp058-l5-activation-audit.md`: `23160 − 389 + 3090 = 25861`).
 *
 * EVERY CASE ASSERTS ITS OWN PREMISES FIRST — that the step really advanced, that the target really
 * sits where the case says, that the saving is non-zero, and that the arm is genuinely ANCHORED
 * (`anchorIdx >= 0`). A fixture whose step-starts were dropped, or whose anchor resolved to -1,
 * would satisfy most of these assertions by having nothing to measure: that is the §7.58 `dn`
 * failure mode and the L5 re-audit's own recorded reason for declining to settle reachability.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { updateContextUsage } from "../lib/hooks.js"
import {
    findLastTokenizedAssistantIndex,
    projectOverflow,
    resolveOverflowAnchorIndex,
} from "../lib/messages/overflow-protection.js"
import { prepareStagedQueue } from "../lib/state/staged-queue.js"
import { measureMessageTokensFor } from "../lib/tools/compress.js"
import { anchorPartSide } from "../lib/state/utils.js"
import { message, observe, productionFixture, toolPart } from "./cp054-production-fixture.js"

const stepStart = (id: string) => ({ id, type: "step-start" })

/** P (bytes) != E (unscaled legacy) — the population activation exists to serve. */
const MISMATCHED = { providerId: "test", modelId: "test", apiModelId: "test-api" }
/** P == E: no valuation runs and the E-denominated `applied.preAnchorDelta` reaches the base. */
const MATCHED = {
    providerId: "anthropic",
    modelId: "claude-legacy-unqualified",
    apiModelId: "claude-legacy-unqualified",
}

/**
 * A production fixture whose ANCHOR MESSAGE carries two genuine steps.
 *
 * The stock fixture's messages hold no `step-start` at all, which is exactly why the L5 re-audit
 * could not settle reachability — "my aging instrument is weak: the trailing messages carry no
 * `step-start`/`step-finish` parts, so they may never have advanced the step count at all."
 *
 *   anchor parts := [ss-1, ...anchorEarly, ss-2, ...anchorFinal, <the fixture's own execute-call>]
 *
 * `stepChronology` gives a tool part the step count standing when it is reached, so everything in
 * `anchorEarly` is step 1 and everything in `anchorFinal` — plus the fixture's own trailing
 * `execute-call` — is step 2 == `currentStep`, i.e. the message's FINAL step.
 *
 * `earlier` places tool parts on message `P` (raw index 2), which is genuinely pre-anchor. That is
 * the placement-invariance control's other arm, and `bodyBB` already lives there, so the arm is
 * the same one the committed anchor-partition suite uses for its 389/0 control.
 */
function build(options: {
    identity?: any
    stepProtection?: number
    resetActive?: boolean
    anchorEarly?: string[]
    anchorFinal?: string[]
    earlier?: string[]
} = {}) {
    const f = productionFixture({ identity: options.identity ?? MISMATCHED })
    // Pin the factor. Left at the config default of 1.35 an Anthropic route's declared incumbent is
    // `claude2x1.35`, so a fixture meant to be MATCHED is silently a mismatch (§7.50's own finding).
    ;(f.config as any).contextAwareness.overflowProtection.anthropicTokenFactor = 1
    f.config.contextAwareness.stepProtection = options.stepProtection ?? 0
    f.state.resetActive = options.resetActive ?? false

    const raw = f.raw.slice()

    if (options.earlier?.length) {
        const p = raw[2] as any
        assert.equal(p.info.id, "P", "fixture: raw index 2 is the pre-anchor tool-bearing message")
        raw[2] = message(
            p.info.id,
            p.info.time.created,
            [...p.parts, ...options.earlier.map((id) => toolPart(id))],
            "assistant",
        )
        for (const key of Object.keys(p.info)) (raw[2]!.info as any)[key] = p.info[key]
    }

    const last = raw[raw.length - 1] as any
    const rebuilt = message(
        last.info.id,
        last.info.time.created,
        [
            stepStart("ss-1"),
            ...(options.anchorEarly ?? []).map((id) => toolPart(id)),
            stepStart("ss-2"),
            ...(options.anchorFinal ?? []).map((id) => toolPart(id)),
            ...last.parts,
        ],
        "assistant",
    )
    for (const key of Object.keys(last.info)) (rebuilt.info as any)[key] = last.info[key]
    ;(rebuilt.info as any).tokens = {
        input: 10_000,
        output: 1,
        reasoning: 0,
        cache: { read: 0, write: 0 },
    }
    raw[raw.length - 1] = rebuilt
    f.raw = raw
    return f
}

/** Where a tool part actually sits, asked of the raw array rather than of the builder's intent. */
function locate(f: any, callID: string) {
    for (let index = 0; index < f.raw.length; index++) {
        const parts = (f.raw[index].parts ?? []) as any[]
        const at = parts.findIndex((p) => p.type === "tool" && p.callID === callID)
        if (at >= 0) {
            return {
                index,
                partIndex: at,
                laterStepStart: parts.slice(at + 1).some((p) => p.type === "step-start"),
            }
        }
    }
    return null
}

/**
 * Bind, seed and assert the arm is genuinely ANCHORED.
 *
 * Bind first, then seed: `updateContextUsage` recomputes `lastTokenCount` from the real messages,
 * so a count seeded before it is overwritten and overflow never triggers. Seed BOTH the shared
 * scalar and the transaction's own base, because `getProjectionBase` reads the transaction's.
 */
function arm(f: any) {
    f.ready()
    updateContextUsage(f.state, f.config, f.logger, f.raw, new Set(), false)
    const bound = f.state.overflowBoundEffects?.transaction
    assert.ok(bound, "fixture: the enrolled binder bound a transaction to seed")
    f.state.contextAwareness.lastTokenCount = 19_999
    bound.base = 19_999

    const lastTokenized = findLastTokenizedAssistantIndex(f.raw)
    assert.equal(
        lastTokenized,
        f.raw.length - 1,
        "fixture premise: the rebuilt final message is the last tokenized assistant",
    )
    const anchorIdx = resolveOverflowAnchorIndex(f.state, f.raw)
    assert.equal(
        anchorIdx,
        lastTokenized,
        "fixture premise: this arm is ANCHORED — at -1 the -1 gate would answer every case below",
    )
    assert.equal(f.state.currentStep, 2, "fixture premise: two genuine steps advanced")
    return anchorIdx
}

/**
 * The projection as production reads it: over the RENDERED view, not over raw.
 *
 * Projecting over `f.raw` after an install reports NO movement at all, because an applied operation
 * lives in `state.outputAuthority` and only the render expresses it in the message array — a
 * perfectly green measurement of nothing (§7.51's second instrument incident).
 */
function projectRendered(f: any) {
    const projection = projectOverflow(f.state, f.config, observe(f, f.raw).model, new Set())
    assert.ok(projection, "premise: the projection resolves over the rendered view")
    return projection
}

describe("CP-ctx-058 L9-R1 — the anchor message's tool parts, priced by the step that delivered them", () => {
    it("PLACEMENT INVARIANCE: a tool output the reading already holds costs the projection NOTHING, wherever it sits", async () => {
        const onAnchor = build({ anchorEarly: ["earlyAA"], anchorFinal: ["lateBBB"] })
        const onEarlier = build({ anchorFinal: ["lateBBB"], earlier: ["earlyAA"] })

        // PREMISES: the same bytes, one inside the anchor message's earlier step, one on a message
        // that is genuinely pre-anchor. Without these the equality could be satisfied by a fixture
        // that simply lost the part.
        const a = locate(onAnchor, "earlyAA")!
        const b = locate(onEarlier, "earlyAA")!
        assert.equal(a.index, onAnchor.raw.length - 1, "premise: arm A puts earlyAA ON the anchor message")
        assert.equal(a.laterStepStart, true, "premise: and in an EARLIER step of it — a step-start follows")
        assert.equal(b.index, 2, "premise: arm B puts the same output on the pre-anchor message P")

        arm(onAnchor)
        arm(onEarlier)
        const pa = projectRendered(onAnchor)
        const pb = projectRendered(onEarlier)

        assert.equal(
            pa.components.postReadingGrowth,
            pb.components.postReadingGrowth,
            "the walk must not charge a part the base already holds",
        )
        assert.equal(
            pa.components.providerToolOverhead,
            pb.components.providerToolOverhead,
            "nor its provider envelope",
        )
        assert.equal(
            pa.projected,
            pb.projected,
            "THE INVARIANT: in-base material is placement-invariant to the projection",
        )
    })

    it("CONFUSABLE NEGATIVE: the SAME move on a FINAL-step output must CHANGE the projection", async () => {
        const onAnchor = build({ anchorEarly: ["earlyAA"], anchorFinal: ["lateBBB"] })
        const onEarlier = build({ anchorEarly: ["earlyAA"], earlier: ["lateBBB"] })

        const a = locate(onAnchor, "lateBBB")!
        const b = locate(onEarlier, "lateBBB")!
        assert.equal(a.index, onAnchor.raw.length - 1, "premise: arm A puts lateBBB ON the anchor message")
        assert.equal(a.laterStepStart, false, "premise: and at its FINAL step — no step-start follows")
        assert.equal(b.index, 2, "premise: arm B moves it to the pre-anchor message P")

        arm(onAnchor)
        arm(onEarlier)
        const pa = projectRendered(onAnchor)
        const pb = projectRendered(onEarlier)

        assert.ok(
            pa.components.postReadingGrowth > pb.components.postReadingGrowth,
            "a FINAL-step output is genuinely growth, so moving it out of the reading's tail must be visible",
        )
        assert.ok(
            pa.projected > pb.projected,
            "WITHOUT THIS the case above would be satisfied by a walk that stopped charging the anchor message entirely",
        )
    })

    /*
     * ICM 3.x: the queue cases that followed drove v1's overflow tier zero
     * (`applyQueueOnOverflowPreflight`) and pinned its P valuation and its transaction-base
     * write-back, neither of which any 3.x path performs; they were retired with it, as was the
     * declared-forcing coverage describe. The rule they priced, `anchorPartSide`, stays live in
     * the shared queue partition (`staged-queue.ts`, reached by `prepareStagedQueue`, which both
     * explicit execute and the v2 floor call first) and in the v2 accounting adapter's growth
     * walk, application pricing and restoration pricing. The E-partition pair below is ported
     * onto `prepareStagedQueue` itself; the rule's own cases follow in the next describe.
     */
    it("E's ORDINARY partition puts a FINAL-step target post-anchor (ported from the P = E queue case)", async () => {
        const f = build({ identity: MATCHED, anchorEarly: ["earlyAA"], anchorFinal: ["lateBBB"] })
        const staged: any = await f.body("prune", "lateBBB")
        assert.ok(!staged?.isError, `fixture: prune of lateBBB staged (${staged?.output ?? ""})`)
        assert.ok(arm(f) >= 0, "premise: the arm is genuinely anchored")
        const prepared = prepareStagedQueue(f.state, f.raw, f.logger, measureMessageTokensFor(f.state, new Set()))
        assert.ok(prepared.candidate.totalDelta > 0, "premise: the queue really removes something")
        assert.equal(prepared.candidate.preAnchorDelta, 0,
            "E's ORDINARY partition must reach the same side - `computeQueueApplication` takes no state")
    })

    it("CONTROL: the same partition puts an EARLIER-step target pre-anchor", async () => {
        const f = build({ identity: MATCHED, anchorEarly: ["earlyAA"], anchorFinal: ["lateBBB"] })
        const staged: any = await f.body("prune", "earlyAA")
        assert.ok(!staged?.isError, `fixture: prune of earlyAA staged (${staged?.output ?? ""})`)
        assert.ok(arm(f) >= 0, "premise: the arm is genuinely anchored")
        const prepared = prepareStagedQueue(f.state, f.raw, f.logger, measureMessageTokensFor(f.state, new Set()))
        assert.ok(prepared.candidate.preAnchorDelta > 0, "a part the reading held IS pre-anchor")
        assert.equal(prepared.candidate.preAnchorDelta, prepared.candidate.totalDelta, "and nothing is post-anchor")
    })
})

describe("CP-ctx-058 L9-R1 — the rule itself", () => {
    it("classifies by the last step-start in the part's OWN message", () => {
        const f = build({ anchorEarly: ["earlyAA"], anchorFinal: ["lateBBB"] })
        const anchor = f.raw[f.raw.length - 1]!
        const parts = anchor.parts as any[]
        const early = parts.find((p) => p.type === "tool" && p.callID === "earlyAA")
        const late = parts.find((p) => p.type === "tool" && p.callID === "lateBBB")
        const trailing = parts.find((p) => p.type === "tool" && p.callID === "execute-call")

        assert.equal(anchorPartSide(anchor, early), "pre", "a step-start follows it — the reading held it")
        assert.equal(anchorPartSide(anchor, late), "post", "nothing follows it — it is the final step's")
        assert.equal(
            anchorPartSide(anchor, trailing),
            "post",
            "and so is EVERY part after the last step-start, not just the first one",
        )
    })

    it("DECLINES a message that carries no step boundary, and the control shows it can answer", () => {
        // The stock fixture's messages hold no `step-start` at all. That is not a production shape —
        // the host emits one per step to the same assistant message — but it is the ordinary shape
        // of this project's fixtures, and neither "pre" nor "post" would be a measurement there.
        const stepless = productionFixture({})
        const bare = stepless.raw[stepless.raw.length - 1]!
        const barePart = (bare.parts as any[]).find((p) => p.type === "tool")
        assert.ok(barePart, "premise: the step-less message really does carry a tool part to classify")
        assert.equal(
            anchorPartSide(bare, barePart),
            null,
            "no step boundary => not adjudicable, so every consumer keeps its pre-existing answer",
        )

        // POSITIVE CONTROL. Without it, `null` is equally satisfied by a function that can only ever
        // return `null` — the negative-only-instrument trap this project has now hit five times.
        const stepped = build({ anchorEarly: ["earlyAA"] })
        const steppedMsg = stepped.raw[stepped.raw.length - 1]!
        const steppedPart = (steppedMsg.parts as any[]).find(
            (p) => p.type === "tool" && p.callID === "earlyAA",
        )
        assert.equal(
            anchorPartSide(steppedMsg, steppedPart),
            "pre",
            "CONTROL: the same function DOES classify once a step boundary exists",
        )
    })

    it("DECLINES a part that is not in the message at all", () => {
        const f = build({ anchorEarly: ["earlyAA"] })
        const anchor = f.raw[f.raw.length - 1]!
        const foreign = (f.raw[2]!.parts as any[])[0]
        assert.ok(foreign, "premise: the foreign part exists, so `null` is not simply 'undefined in'")
        assert.equal(anchorPartSide(anchor, foreign), null, "a part it does not hold is not its to place")
    })
})