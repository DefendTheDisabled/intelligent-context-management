/**
 * CP-ctx-058 L9-R / R1 - WHICH TOOL PARTS OF THE ANCHOR MESSAGE CAN STAGING ADMIT.
 *
 * WHY THIS FILE EXISTS. `hooks.ts` adjusts the projection base by the PRE-ANCHOR half of an applied
 * queue, and `isPreAnchorOperation` (`staged-queue.ts:3556-3566`) calls a target pre-anchor when
 * every target index is `<= anchorIndex` - so a target ON the anchor message counts as pre-anchor.
 * The growth walk answers the opposite question about the same bytes: at `i === anchorIdx` it
 * charges every TOOL part regardless of the anchor rule (`overflow-protection.ts:1902-1904`) while
 * skipping that message's text/reasoning as "scaffolding the reading already priced".
 *
 * MEASURED, and recorded here rather than asserted as correct: with a prune of a tool output on the
 * anchor message the base falls by S AND the growth falls by S, so the projection drops by 2S
 * (measured 429/429/858 on the P arm and 112/112/224 on P=E; a genuinely pre-anchor target on an
 * EARLIER message drops the base by 389 and the growth by 0, ratio 1.000 - the discriminating
 * control, already pinned in `cp058-l5b-ii-b-1c-projection-anchor-partition.test.ts`).
 *
 * WHICH SURFACE IS RIGHT DEPENDS ON THE STEP THAT PRODUCED THE PART, and the host settles it.
 * `packages/opencode/src/session/processor.ts` appends both `step-start` (`:709-716`) and
 * `step-finish` (`:719-746`) to `ctx.assistantMessage.id` - one assistant message holds many steps -
 * and `:733` OVERWRITES `ctx.assistantMessage.tokens = usage.tokens` at every step-finish. A
 * message's reading is therefore its FINAL completed step's usage:
 *
 *   - a tool part with a later `step-start` IN ITS OWN MESSAGE had its result carried in a later
 *     step of that message, whose step-finish rewrote the reading => it IS inside the base, so the
 *     partition is right and the walk's charge is a standing conservative over-charge;
 *   - a tool part with NO later `step-start` in its own message sits at that message's final step,
 *     so its result was produced after the reading => it is NOT inside the base, and subtracting its
 *     saving from the base removes a saving the base never held: an UNDER-projection of S.
 *
 * SO THE SECOND POPULATION IS THE ONE THAT MATTERS, AND THESE CASES MEASURE WHAT KEEPS IT OUT OF
 * REACH. Under production step protection it is refused: its age is 0 by construction (nothing can
 * follow the final step), so `isStepProtected` holds it and `syncToolCache` never admits it. The
 * two routes that DO admit it are `contextAwareness.stepProtection: 0` ("0 = disabled", per the
 * schema; the deployed value is 4) and the reset bypass, which the schema documents as intended -
 * "an in-session reset lifts it, promotion does not" - and which LATCHES, because admission is
 * decided once and `syncToolCache` short-circuits on an existing entry.
 *
 * These cases therefore pin the ADMISSION property and the reachability facts. They deliberately
 * assert NO arithmetic for an anchor-message target: the measured 2S is the finding, not a contract,
 * and pinning it would make the under-projection a golden. Disposition is CP-ctx-058 L9-R's return.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { syncToolCache } from "../lib/state/tool-cache.js"
import { stepChronology } from "../lib/state/utils.js"
import { findLastTokenizedAssistantIndex } from "../lib/messages/overflow-protection.js"
import { message, productionFixture, toolPart } from "./cp054-production-fixture.js"

const stepStart = (id: string) => ({ id, type: "step-start" })

/**
 * The anchor message gains TWO GENUINE STEPS. The L5 re-audit could not settle reachability because
 * its trailing messages carried no `step-start` parts at all, so nothing in its fixture had ever
 * advanced the step count and its refusals were evidence about the fixture.
 *
 *   [step-start, earlyAA(tool), step-start, lateBBB(tool), execute-call(tool)]
 *
 * `stepChronology` gives a tool part the count standing when it is reached, so `earlyAA` is step 1
 * and `lateBBB` is step 2 == `currentStep`: age 1 and age 0.
 */
function build(stepProtection: number, resetActive = false) {
    const f = productionFixture({})
    f.config.contextAwareness.stepProtection = stepProtection
    f.state.resetActive = resetActive
    const raw = f.raw.slice()
    const last = raw[raw.length - 1] as any
    const rebuilt = message(
        last.info.id,
        last.info.time.created,
        [
            stepStart("ss-1"),
            toolPart("earlyAA"),
            stepStart("ss-2"),
            toolPart("lateBBB"),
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

/** Drive the REAL sync the transform drives, at the step count the transform derives. */
function sync(f: ReturnType<typeof build>) {
    f.state.currentStep = stepChronology(f.state, f.raw, new Set()).total
    syncToolCache(f.state, f.config, f.logger, f.raw, new Set())
    // PREMISE, asserted rather than assumed: both targets really are on the anchor message, and the
    // steps really did advance. Without this a fixture whose step-starts were dropped would satisfy
    // every refusal below by having no tool parts there at all.
    assert.equal(f.state.currentStep, 2, "premise: two genuine steps advanced")
    const anchor = findLastTokenizedAssistantIndex(f.raw)
    assert.equal(anchor, f.raw.length - 1, "premise: the last message is the anchor")
    const parts = (f.raw[anchor]!.parts as any[]).filter((p) => p.type === "tool").map((p) => p.callID)
    assert.ok(parts.includes("earlyAA") && parts.includes("lateBBB"), "premise: both targets sit on the anchor message")
    return f
}

async function stageAttempt(f: ReturnType<typeof build>, callID: string) {
    try {
        const result: any = await f.body("prune", callID)
        if (result?.isError) return { admitted: false, detail: String(result.output ?? "") }
        return { admitted: true, detail: `staged ${f.state.stagedOps.length}` }
    } catch (error: any) {
        return { admitted: false, detail: String(error?.message ?? error) }
    }
}

describe("CP-ctx-058 L9-R R1 - the anchor message's own tool parts, by the step that produced them", () => {
    it("PRODUCTION DEFAULT: the anchor message's FINAL-step tool output is refused, and so is the earlier one at four steps of hold", async () => {
        const f = sync(build(4))
        assert.equal(f.state.toolParameters.has("lateBBB"), false, "age 0 at the final step is held")
        assert.equal(f.state.toolParameters.has("earlyAA"), false, "age 1 is still inside a four-step hold")
        const late = await stageAttempt(build(4), "lateBBB")
        assert.equal(late.admitted, false, "the final-step output cannot be staged")
        assert.match(
            late.detail,
            /delivered too recently to manage; step protection clears on its own, and promotion does not lift it\./,
            "and the refusal names the step hold (CP-ctx-066 P6(b)) rather than denying the output exists - the DECIDING site is tool-cache.ts:100-102, which never admitted it",
        )
    })

    it("ONE VARIABLE: at a one-step hold the EARLIER-step output ages in while the FINAL-step one still cannot", async () => {
        const f = sync(build(1))
        assert.equal(f.state.toolParameters.has("earlyAA"), true, "age 1 clears a one-step hold")
        assert.equal(f.state.toolParameters.get("earlyAA")?.step, 1, "and it is cached AT its own delivery step")
        assert.equal(
            f.state.toolParameters.has("lateBBB"),
            false,
            "THE STRUCTURAL RESULT: nothing can follow the view's final step, so its age is 0 for every hold >= 1",
        )
        const early = await stageAttempt(build(1), "earlyAA")
        assert.equal(early.admitted, true, `POSITIVE CONTROL: an anchor-message target IS stageable once aged (${early.detail})`)
        const late = await stageAttempt(build(1), "lateBBB")
        assert.equal(late.admitted, false, "so the refusal above is about AGE, not about the fixture")
    })

    it("REACHABILITY: the reset bypass admits the final-step output and LATCHES it past the reset", async () => {
        const f = sync(build(4, true))
        assert.equal(f.state.toolParameters.has("lateBBB"), true, "reset lifts the hold - schema: 'an in-session reset lifts it'")
        // Reset ends; production re-syncs on every transform.
        f.state.resetActive = false
        syncToolCache(f.state, f.config, f.logger, f.raw, new Set())
        assert.equal(
            f.state.toolParameters.has("lateBBB"),
            true,
            "LATCHED: syncToolCache short-circuits on an existing entry, so the hold is never re-applied",
        )
        // NEGATIVE CONTROL, and it is what makes 'latched' mean something: a fixture that never saw
        // reset must still be refused, or these assertions would be satisfied by a hold that had
        // simply never applied.
        const never = sync(build(4))
        assert.equal(never.state.toolParameters.has("lateBBB"), false, "never-reset stays refused")
        const staged = await stageAttempt(
            (() => {
                const g = sync(build(4, true))
                g.state.resetActive = false
                return g
            })(),
            "lateBBB",
        )
        assert.equal(staged.admitted, true, `and the latched output is still stageable after reset ended (${staged.detail})`)
    })

    it("SEPARABLE FROM THE MESSAGE ITSELF: a later step-start inside the anchor message decides which population a tool part is in", () => {
        // A SHAPE FACT, LABELLED AS ONE. This is not a product discriminator - it records that the
        // classification the disposition needs is available from the anchor message's own parts, so
        // whoever builds the fix does not have to reach for step chronology across the view.
        const f = build(0)
        const parts = f.raw[f.raw.length - 1]!.parts as any[]
        const laterStepStart: Record<string, boolean> = {}
        for (let i = 0; i < parts.length; i++) {
            if (parts[i].type !== "tool") continue
            laterStepStart[parts[i].callID] = parts.slice(i + 1).some((p) => p.type === "step-start")
        }
        assert.equal(laterStepStart["earlyAA"], true, "earlyAA's result was carried in a later step of this message")
        assert.equal(laterStepStart["lateBBB"], false, "lateBBB sits at this message's final step")
        assert.equal(laterStepStart["execute-call"], false, "so does every part after the last step-start")
    })
})
