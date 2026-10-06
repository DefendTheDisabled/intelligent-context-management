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
import { applyQueueOnOverflowPreflight, updateContextUsage } from "../lib/hooks.js"
import {
    findLastTokenizedAssistantIndex,
    projectOverflow,
    resolveOverflowAnchorIndex,
} from "../lib/messages/overflow-protection.js"
import { presentedPartContribution } from "../lib/messages/overflow-protection.js"
import { presentedFormIdentity } from "../lib/messages/informational-basis.js"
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

const VALUED = "Overflow queue valued in projection currency"

function events(f: any, level: string, prefix: string) {
    return f.events.filter((e: any) => e.level === level && String(e.message).startsWith(prefix))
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
function build(
    options: {
        identity?: any
        stepProtection?: number
        resetActive?: boolean
        anchorEarly?: string[]
        anchorFinal?: string[]
        earlier?: string[]
    } = {},
) {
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

/** The P figure as production reports it — the valuation's own success log, not a re-derivation. */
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

/**
 * THE SIX TERMS THAT MUST NOT MOVE for a prune, asserted term by term.
 *
 * `ProjectionComponents` is a seven-term sum (`overflow-protection.ts:1407-1413`). Pinning six of
 * them makes "the whole movement is the growth term's" an IDENTITY rather than an assertion, which
 * is what lets the seventh be read off the projection difference without deriving it through the
 * code that produced it. A prune leaves message membership and tool count alone, so every one of
 * the six is structurally unchanged; a kind that removed a message would not qualify and this
 * helper would be the wrong instrument for it.
 */
function assertOnlyGrowthMoved(before: any, after: any, note: string) {
    for (const term of [
        "baseTokens",
        "reasoningCarry",
        "imageMediaTokens",
        "providerToolOverhead",
        "futureIcmInjection",
        "messageIdTags",
    ] as const) {
        assert.equal(
            after.components[term],
            before.components[term],
            `${note}: ${term} must not move for a prune`,
        )
    }
    assert.equal(
        before.projected - after.projected,
        before.components.postReadingGrowth - after.components.postReadingGrowth,
        `${note}: with the other six pinned, the movement IS the growth term's`,
    )
}

async function stageAndApply(f: any, callIDs: string[]) {
    for (const callID of callIDs) {
        const staged: any = await f.body("prune", callID)
        assert.ok(!staged?.isError, `fixture: prune of ${callID} staged (${staged?.output ?? ""})`)
    }
    assert.equal(f.state.stagedOps.length, callIDs.length, "fixture: one operation per target")
    const anchorIdx = arm(f)
    const probe = projectOverflow(f.state, f.config, f.raw, new Set())
    assert.ok(
        probe &&
            Number.isFinite(probe.triggerThreshold) &&
            probe.projected > probe.triggerThreshold,
        "fixture premise: overflow genuinely triggers, so a null return can only be a gate's decision",
    )
    const baseBefore = (f.state.overflowBoundEffects as any).transaction.base as number
    const before = projectRendered(f)
    const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
    assert.ok(applied && applied.opCount > 0, "premise: the queue actually installed")
    const after = projectRendered(f)
    const baseAfter = (f.state.overflowBoundEffects as any).transaction.base as number
    return { f, anchorIdx, applied, baseBefore, baseAfter, before, after }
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
        assert.equal(
            a.index,
            onAnchor.raw.length - 1,
            "premise: arm A puts earlyAA ON the anchor message",
        )
        assert.equal(
            a.laterStepStart,
            true,
            "premise: and in an EARLIER step of it — a step-start follows",
        )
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
        assert.equal(
            a.index,
            onAnchor.raw.length - 1,
            "premise: arm A puts lateBBB ON the anchor message",
        )
        assert.equal(
            a.laterStepStart,
            false,
            "premise: and at its FINAL step — no step-start follows",
        )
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

    it("FINAL-STEP TARGET (stepProtection 0), P != E: the base is NOT the saving's home", async () => {
        const r = await stageAndApply(
            build({ anchorEarly: ["earlyAA"], anchorFinal: ["lateBBB"] }),
            ["lateBBB"],
        )
        const p = pFigure(r.f)
        assert.ok(p.total > 0, "premise: a non-zero saving, so two agreeing zeros cannot pass")
        assert.equal(
            p.pre,
            0,
            "the reading never held a FINAL-step part, so nothing is the base's business",
        )
        assert.equal(p.post, p.total, "the whole saving is the growth term's")
        assert.equal(
            r.baseAfter,
            r.baseBefore,
            "THE REPAIR: subtracting here would remove a saving the base never held",
        )
        assert.equal(
            r.before.projected - r.after.projected,
            p.total,
            "THE INVARIANT: a queue that removed S moves the projection by exactly S, never 2S",
        )
        assertOnlyGrowthMoved(r.before, r.after, "final-step prune")
    })

    it("FINAL-STEP TARGET via the RESET route: the same answer through the other admitting door", async () => {
        const f = build({
            anchorEarly: ["earlyAA"],
            anchorFinal: ["lateBBB"],
            stepProtection: 4,
            resetActive: true,
        })
        const staged: any = await f.body("prune", "lateBBB")
        assert.ok(
            !staged?.isError,
            `fixture: the reset bypass admitted the final-step output (${staged?.output ?? ""})`,
        )
        // The reset ends; admission LATCHES, because `syncToolCache` short-circuits on an existing
        // entry. Production re-syncs on every transform, which `arm` drives.
        f.state.resetActive = false

        const anchorIdx = arm(f)
        assert.ok(anchorIdx >= 0, "premise: still anchored after the reset stood down")
        const baseBefore = (f.state.overflowBoundEffects as any).transaction.base as number
        const before = projectRendered(f)
        const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
        assert.ok(applied && applied.opCount > 0, "premise: the queue actually installed")
        assert.equal(
            f.state.overflowQueueAppliedThisStep?.guardedRemoval,
            false,
            "covered content still has a gross priced debit basis even when net growth is zero",
        )
        const after = projectRendered(f)
        const baseAfter = (f.state.overflowBoundEffects as any).transaction.base as number

        const p = pFigure(f)
        assert.ok(p.total > 0, "premise: a non-zero saving")
        assert.equal(p.pre, 0, "the admitting route does not change which step delivered the part")
        assert.equal(baseAfter, baseBefore, "so the base is untouched here too")
        assert.equal(
            before.projected - after.projected,
            p.total,
            "THE INVARIANT, on the reset route",
        )
    })

    it("EARLIER-STEP TARGET, P != E: the base carries it and the WALK MUST NOT", async () => {
        const r = await stageAndApply(
            build({ anchorEarly: ["earlyAA"], anchorFinal: ["lateBBB"] }),
            ["earlyAA"],
        )
        const p = pFigure(r.f)
        assert.ok(p.total > 0, "premise: a non-zero saving")
        assert.equal(p.pre, p.total, "a part the reading held IS the base's business")
        assert.equal(p.post, 0, "nothing is left to the growth term")
        assert.equal(r.baseAfter, r.baseBefore - p.pre, "the base moves by the pre-anchor half")
        assert.equal(
            r.before.components.postReadingGrowth,
            r.after.components.postReadingGrowth,
            "THE REPAIR: the walk never charged it, so pruning it cannot move the growth term",
        )
        assert.equal(
            r.before.projected - r.after.projected,
            p.total,
            "THE INVARIANT: exactly S, where the standing over-charge previously made it 2S",
        )
    })

    it("P = E, FINAL-STEP TARGET: E's own partition reaches the same answer", async () => {
        const r = await stageAndApply(
            build({ identity: MATCHED, anchorEarly: ["earlyAA"], anchorFinal: ["lateBBB"] }),
            ["lateBBB"],
        )
        assert.equal(
            events(r.f, "info", VALUED).length,
            0,
            "premise: P = E, so no valuation runs and only the E figure exists",
        )
        assert.equal(
            r.applied!.preAnchorDelta,
            0,
            "E's ORDINARY partition must reach the same side — `computeQueueApplication` takes no state",
        )
        assert.ok(r.applied!.totalDelta > 0, "premise: the queue really removed something")
        assert.equal(r.baseAfter, r.baseBefore, "so the E figure adjusts nothing")
    })

    it("P = E, EARLIER-STEP TARGET: the control — E still adjusts the base", async () => {
        const r = await stageAndApply(
            build({ identity: MATCHED, anchorEarly: ["earlyAA"], anchorFinal: ["lateBBB"] }),
            ["earlyAA"],
        )
        assert.equal(events(r.f, "info", VALUED).length, 0, "premise: no valuation runs when P = E")
        assert.ok(r.applied!.preAnchorDelta > 0, "premise: E's own pre-anchor half is non-zero")
        assert.equal(
            r.baseAfter,
            r.baseBefore - r.applied!.preAnchorDelta,
            "the base moves by E's pre-anchor half, exactly as before this repair",
        )
    })

    it("ONE QUEUE, BOTH POPULATIONS: each side is exact", async () => {
        const single = async (callID: string) => {
            const r = await stageAndApply(
                build({ anchorEarly: ["earlyAA"], anchorFinal: ["lateBBB"] }),
                [callID],
            )
            return pFigure(r.f)
        }
        const early = await single("earlyAA")
        const late = await single("lateBBB")
        assert.ok(
            early.pre > 0 && late.post > 0,
            "premise: both singles carry a real, non-zero saving",
        )

        const both = await stageAndApply(
            build({ anchorEarly: ["earlyAA"], anchorFinal: ["lateBBB"] }),
            ["earlyAA", "lateBBB"],
        )
        const p = pFigure(both.f)
        assert.equal(
            p.pre,
            early.pre,
            "the earlier-step target's saving lands pre-anchor, undiluted",
        )
        assert.equal(p.post, late.post, "the final-step target's lands post-anchor, undiluted")
        assert.equal(
            both.baseAfter,
            both.baseBefore - early.pre,
            "and the base moves by the earlier-step half ALONE",
        )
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

        assert.equal(
            anchorPartSide(anchor, early),
            "pre",
            "a step-start follows it — the reading held it",
        )
        assert.equal(
            anchorPartSide(anchor, late),
            "post",
            "nothing follows it — it is the final step's",
        )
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
        assert.ok(
            barePart,
            "premise: the step-less message really does carry a tool part to classify",
        )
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
        assert.ok(
            foreign,
            "premise: the foreign part exists, so `null` is not simply 'undefined in'",
        )
        assert.equal(
            anchorPartSide(anchor, foreign),
            null,
            "a part it does not hold is not its to place",
        )
    })
})

/**
 * COVERAGE INTERPLAY — PINNED UNDER DECLARED FORCING, BECAUSE PRODUCTION CANNOT REACH IT.
 *
 * ⚠ THE COMBINATION MEASURED HERE IS STRUCTURALLY UNREACHABLE, and saying so is the point rather
 * than a hedge. `transaction.coveredParts` is written by `applyRetainedOverflowContinuation` alone
 * (`overflow-currency.ts:514`), which `hooks.ts:1722` calls only when `!outcome.readingUsable`.
 * BOTH producers of `readingUsable: false` set `fullProjectionRequired: true` in the same object —
 * PA-3's conservative-unknown branch (`sync.ts:221`) and the §5.4 request-boundary decline
 * (`sync.ts:318-319`) — and the RETURN TYPE binds them together (`sync.ts:132-133`), so the pairing
 * cannot drift apart by accident. `fullProjectionRequired` makes `resolveOverflowAnchorIndex`
 * answer -1, at which point `includeAllParts` is true for every message and the `i === anchorIdx`
 * branch this file is about never runs at all. The overflow-only binder's own continuation
 * (`hooks.ts:2185`) is reached by falling out of the tokenized-assistant scan, which is the same
 * immunity by a different route.
 *
 * So these two cases FORCE coverage onto an anchored transaction. They pin the consistency the
 * repair owes — an earlier-step part at the anchor is the base's business on EVERY surface, the
 * recount included — without claiming the state is production-reachable. The forcing is declared in
 * the fixture rather than hidden, the §7.67 R2 precedent for a case reached by declared forcing.
 */
describe("CP-ctx-058 L9-R1 — coverage at the anchor (DECLARED FORCING; see the note above)", () => {
    /** Cover every part now in the view, at its CURRENT form and a deliberately distinctive price. */
    function forceCoverage(f: any) {
        const covered: any[] = []
        for (const msg of f.raw) {
            for (const part of msg.parts ?? []) {
                const p = part as any
                if (typeof p.id !== "string" || p.id.length === 0) continue
                const contribution = presentedPartContribution(p)
                if (!contribution) continue
                covered.push({
                    id: p.id,
                    formId: presentedFormIdentity(contribution.kind, contribution.texts),
                    tokens: 1,
                    mediaTokens: 0,
                })
            }
        }
        assert.ok(covered.length > 0, "premise: the forced coverage actually covers parts")
        ;(f.state.overflowBoundEffects as any).transaction.coveredParts = covered
        return covered
    }

    async function run(target: string) {
        const f = build({ anchorEarly: ["earlyAA"], anchorFinal: ["lateBBB"] })
        const staged: any = await f.body("prune", target)
        assert.ok(!staged?.isError, `fixture: prune of ${target} staged`)
        arm(f)
        forceCoverage(f)
        const baseBefore = (f.state.overflowBoundEffects as any).transaction.base as number
        const before = projectRendered(f)
        const applied = applyQueueOnOverflowPreflight(f.state, f.config, f.logger, f.raw, new Set())
        assert.ok(applied && applied.opCount > 0, "premise: the queue actually installed")
        const after = projectRendered(f)
        const baseAfter = (f.state.overflowBoundEffects as any).transaction.base as number
        return { f, baseBefore, baseAfter, before, after }
    }

    it("a covered EARLIER-step part is the base's business — exactly once, never recounted", async () => {
        const r = await run("earlyAA")
        const p = pFigure(r.f)
        assert.ok(p.pre > 0, "premise: a non-zero pre-anchor saving")
        assert.equal(r.baseAfter, r.baseBefore - p.pre, "the base carries it")
        assert.equal(
            r.after.components.postReadingGrowth,
            r.before.components.postReadingGrowth,
            "and the covered-part RECOUNT never sees it: skipped before that branch, like any pre-anchor part",
        )
    })

    it("CONTRAST: a covered FINAL-step part is recounted, and the base is untouched", async () => {
        const r = await run("lateBBB")
        const p = pFigure(r.f)
        assert.equal(p.pre, 0, "premise: a final-step part is not the base's business")
        assert.equal(r.baseAfter, r.baseBefore, "so the base does not move")
        assert.notEqual(
            r.after.components.postReadingGrowth,
            r.before.components.postReadingGrowth,
            "THE DISCRIMINATOR: its form changed, so the recount DOES fire — the skip is side-scoped, not blanket",
        )
    })
})
