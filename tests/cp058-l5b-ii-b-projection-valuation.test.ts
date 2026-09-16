import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { computeLiveRemoved } from "../lib/tools/compress.js"
import {
    ProjectionValuationError,
    requiresProjectionValuation,
    valueCompressIntentInP,
    valueRemovedMassInP,
} from "../lib/tools/projection-queue-valuation.js"
import { pairedBodyCounter } from "../lib/state/ordinary-accounting.js"
import { createTestSessionState as createSessionState } from "./ordinary-epoch-fixture.js"
import { seedCurrentLegacyBlocks } from "./output-authority-fixtures.js"
import type { OverflowTokenCounter } from "../lib/token-utils.js"

/**
 * CP-ctx-058 L5b-ii-b-1 — §5.3 step 4's P valuation, and the calibration that pins "SAME METHOD".
 *
 * ⚠ WHAT THESE CASES ARE FOR, because the obvious reading is the wrong one. They are NOT arithmetic
 * conformance tests — the tokenizer is pinned elsewhere. They isolate METHOD from ARITHMETIC.
 *
 * E's per-intent `before` is the staging-time speculative `liveRemoved`: clone the removed messages,
 * run the real `applyManagement` on the clone, resolve the unwithheld active table. §5.3 step 4 asks
 * for the queue's certified affected topology valued "in P", and the cheap way to answer that is a
 * current-representation walk — which would be a SECOND METHOD, comparable to E only by coincidence.
 * This CP has corrected that hazard at four seams already.
 *
 * So the calibration holds the counter CONSTANT and asks whether the two figures agree. If P
 * re-runs E's method, they are equal by construction; if P approximates it, they are not. Holding
 * the arithmetic fixed is what makes the method the only variable — and it is not self-referential,
 * because the method is what is under test while the counter is the control.
 *
 * Every case asserts its own non-zero premise first. A removed range that prices to zero would make
 * both sides trivially equal, and two degraded zeros passing together is the degeneracy this CP's
 * own record names three separate times.
 */

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}
void noopLogger

function text(t: string): any {
    return { type: "text", text: t }
}
function toolPart(callID: string, tool: string, output?: any): any {
    return {
        type: "tool",
        callID,
        tool,
        state: { status: "completed", input: { filePath: "x" }, output },
    }
}
function msg(id: string, role: "assistant" | "user", created: number, parts: any[]): any {
    return { info: { id, role, time: { created } }, parts }
}

const noConfig = {} as any

/** A scene whose removed range carries both text and a tool body, so the figure is comfortably non-zero. */
function scene(): any[] {
    return [
        msg("m1", "assistant", 1000, [
            text("alpha bravo charlie delta echo foxtrot golf hotel india juliett"),
            toolPart("t1", "read", "a fairly large tool output body that exists to be counted twice"),
        ]),
    ]
}

/**
 * THE CONTROL: an `OverflowTokenCounter` whose arithmetic is the ordinary counter's, exactly.
 *
 * This is the one legitimate way to hold arithmetic constant while varying method. In production the
 * counter's provenance is `resolveTransactionCounter` over the bound `ProjectionCurrency` and nothing
 * else (see the module docblock) — that provenance rule is what answers b2-ii's
 * two-counters-that-happen-to-agree hazard, and it is asserted at the activation seam, not here.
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
        count: (t: string) => base.count(t) * 2,
        // `[...ts]` for the same reason line 87 does it: `OverflowTokenCounter.countBatch` takes a
        // MUTABLE `string[]`, so a `readonly string[]` cannot be forwarded to it directly. Landed
        // red at `71a086f` — see §7.40, the green line's typecheck term was measured with the BUILD
        // config, which excludes `tests/`, rather than `tsconfig.typecheck.json`, which exists to
        // include them and says so in its own comment.
        countBatch: (ts: readonly string[]) => base.countBatch([...ts]) * 2,
        kind: "calibration-double-ordinary",
    }
}

describe("CP-ctx-058 L5b-ii-b-1 — the P valuation re-runs E's method (§5.3 step 4)", () => {
    it("CALIBRATION: with P = E and nothing changed, the P figure EQUALS the staged E figure", () => {
        const state = createSessionState()
        const msgs = scene()

        const staged = computeLiveRemoved(state, noConfig, msgs as any, ["m1"], [])
        assert.ok(staged, "PREMISE: the staged representation resolves")
        assert.ok(
            staged!.liveRemoved > 0,
            "PREMISE: the staged figure is NON-ZERO — two zeros would agree for the wrong reason",
        )

        const inP = valueRemovedMassInP({
            state,
            config: noConfig,
            rawMessages: msgs as any,
            manageableMessageIds: ["m1"],
            consumedBlockIds: [],
            counter: counterEqualToOrdinary(state),
        })

        // THE CALIBRATION. Equal because both walked one representation decision and one membership
        // set, differing only in a counter that was held identical. A P built from a
        // current-representation walk instead would land near this number and not on it.
        assert.equal(
            inP,
            staged!.liveRemoved,
            "P must reproduce E's figure exactly when the arithmetic is held constant",
        )
    })

    it("the P COUNTER is genuinely consulted: a physically distinct counter moves the figure", () => {
        const state = createSessionState()
        const msgs = scene()

        const equal = valueRemovedMassInP({
            state,
            config: noConfig,
            rawMessages: msgs as any,
            manageableMessageIds: ["m1"],
            consumedBlockIds: [],
            counter: counterEqualToOrdinary(state),
        })
        const doubled = valueRemovedMassInP({
            state,
            config: noConfig,
            rawMessages: msgs as any,
            manageableMessageIds: ["m1"],
            consumedBlockIds: [],
            counter: doublingCounter(state),
        })

        assert.ok(equal > 0, "PREMISE: the equal-arithmetic figure is non-zero")
        // Strictly greater rather than exactly 2x: the structural envelope is CURRENCY-FREE by
        // construction (wrapper counts, not text), so only the text portion doubles. Asserting 2x
        // would be asserting the envelope away.
        assert.ok(
            doubled > equal,
            "a counter with different arithmetic must produce a different figure",
        )
        // And the envelope is genuinely carried on both sides: if it were dropped, the doubled
        // figure would be exactly twice the equal one.
        assert.notEqual(
            doubled,
            equal * 2,
            "the currency-free structural envelope must NOT scale with the counter",
        )
    })

    it("CONSUMED SUMMARIES are a priced population, not an omission", () => {
        const state = createSessionState()
        // The block is anchored at a message that is PRESENT in the transcript and OUTSIDE the
        // removed range. Anchoring it at `m1` would make the block's own anchor the message being
        // removed, which is a different (and incoherent) scene than the one this case is about.
        const msgs = [msg("m0", "user", 900, [text("anchor message for the consumed block")]), ...scene()]
        seedCurrentLegacyBlocks(state, [
            {
                blockId: 1,
                anchorMessageId: "m0",
                summary: "a consumed block summary whose bytes must be priced in P too",
            } as any,
        ])

        const without = valueRemovedMassInP({
            state,
            config: noConfig,
            rawMessages: msgs as any,
            manageableMessageIds: ["m1"],
            consumedBlockIds: [],
            counter: counterEqualToOrdinary(state),
        })
        const withBlock = valueRemovedMassInP({
            state,
            config: noConfig,
            rawMessages: msgs as any,
            manageableMessageIds: ["m1"],
            consumedBlockIds: [1],
            counter: counterEqualToOrdinary(state),
        })

        assert.ok(without > 0, "PREMISE: the base figure is non-zero")
        assert.ok(
            withBlock > without,
            "consuming a block must add its summary's cost — dropping the population is mutation cn",
        )

        // And it agrees with E on the same population, which is the calibration applied per-term.
        const stagedWith = computeLiveRemoved(state, noConfig, msgs as any, ["m1"], [1])
        assert.ok(stagedWith, "PREMISE: the staged representation resolves with a consumed block")
        assert.ok(
            stagedWith!.consumedSummaryTokens > 0,
            "PREMISE: the consumed summary is itself non-zero",
        )
        assert.equal(
            withBlock - without,
            stagedWith!.consumedSummaryTokens,
            "the P-priced consumed summary must equal E's when the arithmetic is held constant",
        )
    })

    it("a COUNTING FAILURE throws ProjectionValuationError — retain, never a degraded fallback", () => {
        const state = createSessionState()
        const msgs = scene()
        const throwing: OverflowTokenCounter = {
            count: () => {
                throw new Error("injected projection count failure")
            },
            countBatch: () => {
                throw new Error("injected projection count failure")
            },
            kind: "calibration-throwing",
        }

        assert.throws(
            () =>
                valueRemovedMassInP({
                    state,
                    config: noConfig,
                    rawMessages: msgs as any,
                    manageableMessageIds: ["m1"],
                    consumedBlockIds: [],
                    counter: throwing,
                }),
            (error: unknown) => {
                assert.ok(
                    error instanceof ProjectionValuationError,
                    "a failed P count must surface as ProjectionValuationError, not bytes and not zero",
                )
                return true
            },
        )
    })

    it("the itemized intent valuation carries every population and does NOT clamp growth", () => {
        const state = createSessionState()
        const msgs = scene()
        const counter = counterEqualToOrdinary(state)

        const small = valueCompressIntentInP({
            state,
            config: noConfig,
            rawMessages: msgs as any,
            manageableMessageIds: ["m1"],
            consumedBlockIds: [],
            storedSummaryText: "tiny",
            // PREMISE: no certified siblings in this scene, so the closure term is a genuine zero
            // rather than an unvalued one. The sibling arm's own discrimination is b2-ii's suite.
            outputEffects: [],
            counter,
        })

        assert.ok(small.removedMass > 0, "PREMISE: the removed mass is non-zero")
        assert.equal(small.consumedSummaries, 0, "no consumed blocks in this scene")
        assert.ok(small.storedSummary > 0, "PREMISE: the stored summary prices above zero")
        assert.equal(small.siblings, 0, "no certified siblings in this scene")
        assert.equal(
            small.delta,
            small.removedMass + small.consumedSummaries + small.siblings - small.storedSummary,
            "delta must be the signed combination of the itemized populations",
        )
        assert.ok(small.delta > 0, "a small summary over a large range is a net recovery")

        // GROWTH, UNCLAMPED. A summary larger than the mass it replaces is cost the projection must
        // carry; clamping it here would under-state what remains, the one error direction the
        // transport floor cannot absorb.
        const huge = valueCompressIntentInP({
            state,
            config: noConfig,
            rawMessages: msgs as any,
            manageableMessageIds: ["m1"],
            consumedBlockIds: [],
            storedSummaryText: "S".repeat(40_000),
            outputEffects: [],
            counter,
        })
        assert.ok(
            huge.delta < 0,
            "a summary exceeding the removed mass must produce a NEGATIVE delta, not a clamped zero",
        )
    })

    it("requiresProjectionValuation reads the gate, and refuses a stale record", () => {
        assert.equal(requiresProjectionValuation(null), false, "no transaction asks for nothing")
        assert.equal(
            requiresProjectionValuation({ requiresPValuation: false } as any),
            false,
            "P == E needs no P valuation",
        )
        assert.equal(
            requiresProjectionValuation({ requiresPValuation: true } as any),
            true,
            "P != E is what asks for the valuation",
        )
        // A stale record is LAST step's; valuing against it would denominate this step's queue in a
        // currency this step never bound — the same refusal every other transaction consumer makes.
        assert.equal(
            requiresProjectionValuation({ requiresPValuation: true, stale: true } as any),
            false,
            "a stale transaction must not trigger a P valuation",
        )
    })
})
