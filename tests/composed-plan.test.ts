import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    createTestSessionState as createSessionState,
    TEST_ORDINARY_EPOCH,
} from "./ordinary-epoch-fixture.js"
import { clearStagedOps, stageOperation } from "../lib/state/staged-queue.js"
import { recomposeStagedPlan } from "../lib/state/bind.js"
import { restComposedPlan, storeComposedPlan } from "../lib/state/composed-plan.js"
import { exitManagementPhase, stayOpenManagementPhase } from "../lib/state/phase-lifecycle.js"

/**
 * CP-038 §5.3 row 1 / CQ-10 / §6.1 — `state.composedPlan` stage-time wiring, the empty-valid
 * resting rule, and TRUE plan identity (G-03).
 */

const CURRENCY: any = {
    ordinaryCounterId: "c",
    legacyCounterId: "legacy-test",
    ordinaryCounterEpoch: TEST_ORDINARY_EPOCH,
    reading: { messageId: "a1", stepPartId: "sf1", createdAt: 200 },
    overflowCounterId: "o",
    provider: "p",
    model: "m",
    tokenizer: "t",
}

function state(): any {
    const s = createSessionState()
    s.sessionId = "ses_plan"
    return s
}

function stagePrune(s: any, callID: string): void {
    stageOperation(s, {
        tool: "prune",
        callIDs: [callID],
        plannedDelta: 100,
        origins: new Map(),
    } as any)
}

function stageDistill(s: any, callID: string): void {
    stageOperation(s, {
        tool: "extract-distill",
        callID,
        replacementText: "distilled",
        originalTokens: 200,
        replacementTokens: 20,
        plannedDelta: 180,
        origins: new Map(),
    } as any)
}

/** §6.1: the resting variant carries no reading, no effects and no commit draft. */
function assertResting(plan: any, context: string): void {
    assert.equal(plan.valid, true, `${context}: resting plan is valid`)
    assert.equal(plan.empty, true, `${context}: resting plan is empty`)
    assert.deepEqual(plan.displaySummaries, [], `${context}: no display summaries`)
    assert.equal(plan.plan, undefined, `${context}: exposes NO plan/effects/commit draft`)
    assert.equal(plan.errors, undefined, `${context}: the empty variant is not an error variant`)
}

describe("CP-038 — the empty-valid resting plan is total (§6.1, CQ-10)", () => {
    it("session init rests", () => {
        assertResting(state().composedPlan, "init")
    })

    it("clear-all rests", () => {
        const s = state()
        stagePrune(s, "cA")
        stageDistill(s, "cB")
        recomposeStagedPlan(s, [], CURRENCY)
        assert.notEqual(s.composedPlan.empty, true, "precondition: a nonempty plan was stored")

        clearStagedOps(s)
        assertResting(s.composedPlan, "clear-all")
    })

    it("a scoped clear that removes the LAST operation rests", () => {
        const s = state()
        stagePrune(s, "cA")
        recomposeStagedPlan(s, [], CURRENCY)

        clearStagedOps(s, "prune")
        assert.equal(s.stagedOps.length, 0)
        assertResting(s.composedPlan, "scoped clear of the last op")
    })

    it("a scoped clear that leaves a remainder never rests", () => {
        const s = state()
        stagePrune(s, "cA")
        stageDistill(s, "cB")

        clearStagedOps(s, "prune")
        assert.equal(s.stagedOps.length, 1, "the extract-distill survives")
        // The surviving plan must be RECOMPILED by the caller; whether it compiles
        // valid-nonempty or invalid depends on the view, but it must never be the resting
        // variant, which would claim nothing is staged while an operation still is.
        recomposeStagedPlan(s, [], CURRENCY)
        assert.notEqual(
            s.composedPlan.empty,
            true,
            "an unstaged remainder must not be reported as nothing staged",
        )
    })

    it("a whole-state reset rests", () => {
        const s = state()
        stagePrune(s, "cA")
        recomposeStagedPlan(s, [], CURRENCY)
        restComposedPlan(s)
        assertResting(s.composedPlan, "whole-state reset")
    })
})

describe("CP-038 CQ-10 — clearing binds to ACTUAL exit, never to a provisional one", () => {
    function phaseWithQueue(): any {
        const s = state()
        s.contextAwareness.managementPhaseActive = true
        stagePrune(s, "cA")
        stageDistill(s, "cB")
        recomposeStagedPlan(s, [], CURRENCY)
        // No manual gate seeding: `stageOperation` populates `stagedPrimaryTargets` itself
        // for prune and extract-distill targets, so both "cA" and "cB" are already gated.
        // Seeding by hand would make the fixture describe a state production never builds.
        assert.equal(s.stagedPrimaryTargets.size, 2, "fixture precondition: both targets gated")
        return s
    }

    it("an actual exit clears queue, gates and plan atomically", () => {
        const s = phaseWithQueue()
        assert.notEqual(s.composedPlan.empty, true, "precondition: a plan was stored")

        exitManagementPhase(s)

        assert.equal(s.stagedOps.length, 0, "queue cleared")
        assert.equal(s.stagedPrimaryTargets.size, 0, "staged-target gates cleared")
        assertResting(s.composedPlan, "actual exit")
    })

    /**
     * THE discriminating case. §5.3's constraint: under CP-042 an exit decision is
     * provisional — `cooldownPending`/`lastExitTier` are set, and the disposition may
     * afterwards call `stayOpenManagementPhase`, leaving the phase open. An implementation
     * that cleared on the provisional signal would destroy a plan the agent never abandoned.
     *
     * Without this test, a wrong implementation that clears on `cooldownPending` passes every
     * other assertion in this file.
     */
    it("an unwound provisional exit leaves queue, gates and plan UNTOUCHED", () => {
        const s = phaseWithQueue()
        const planBefore = s.composedPlan
        const generationBefore = s.planGeneration

        // The provisional half: an exit was decided…
        s.cooldownPending = true
        s.lastExitTier = "turn-end"
        // …and then unwound.
        stayOpenManagementPhase(s)

        assert.equal(s.contextAwareness.managementPhaseActive, true, "the phase stayed open")
        assert.equal(s.stagedOps.length, 2, "the queue survived")
        assert.equal(s.stagedPrimaryTargets.size, 2, "the gates survived")
        assert.equal(s.composedPlan, planBefore, "the SAME plan object, not a rebuilt one")
        assert.notEqual(s.composedPlan.empty, true, "and it was not rested")
        assert.equal(
            s.planGeneration,
            generationBefore,
            "no plan revision occurred, so plan identity did not move",
        )
    })

    it("telemetry can be derived before clearing, because the caller reads first", () => {
        const s = phaseWithQueue()
        // CQ-10: "discard telemetry derived from the plan BEFORE clearing". The contract is
        // that the values are still present when the caller looks — this pins that ordering
        // rather than the caller's own reporting.
        const discardedCount = s.stagedOps.length
        const discardedPlan = s.composedPlan
        exitManagementPhase(s)

        assert.equal(discardedCount, 2)
        assert.notEqual(discardedPlan.empty, true, "the captured plan is the pre-clear one")
        assertResting(s.composedPlan, "post-clear")
    })
})

describe("CP-038 G-03 — TRUE plan identity", () => {
    it("advances on every store, and is distinct from lifecycle activity", () => {
        const s = state()
        const startPlan = s.planGeneration
        const startActivity = s.managementActivityGeneration

        recomposeStagedPlan(s, [], CURRENCY) // empty → rests, but still a store
        assert.equal(s.planGeneration, startPlan + 1, "a store dates the plan")
        assert.equal(
            s.managementActivityGeneration,
            startActivity,
            "storing a plan is not phase-lifecycle activity",
        )
    })

    it("never reuses a generation across a rest", () => {
        const s = state()
        const seen = new Set<number>([s.planGeneration])
        for (let i = 0; i < 5; i++) {
            stagePrune(s, `c${i}`)
            recomposeStagedPlan(s, [], CURRENCY)
            assert.equal(seen.has(s.planGeneration), false, "generation reused after stage")
            seen.add(s.planGeneration)

            clearStagedOps(s)
            assert.equal(seen.has(s.planGeneration), false, "generation reused after rest")
            seen.add(s.planGeneration)
        }
    })

    it("storeComposedPlan is the single home that advances identity", () => {
        const s = state()
        const before = s.planGeneration
        storeComposedPlan(s, { valid: true, empty: true, displaySummaries: [] })
        assert.equal(s.planGeneration, before + 1)
    })

    it("staging revises the plan, so the two identities move independently", () => {
        const s = state()
        const planBefore = s.planGeneration
        const activityBefore = s.managementActivityGeneration

        stagePrune(s, "cA")
        // `stageOperation` advances lifecycle activity but stores no plan…
        assert.equal(s.managementActivityGeneration, activityBefore + 1)
        assert.equal(s.planGeneration, planBefore, "…so plan identity has not moved yet")

        // …the tool's recompose is what revises the plan.
        recomposeStagedPlan(s, [], CURRENCY)
        assert.equal(s.planGeneration, planBefore + 1)
    })
})
