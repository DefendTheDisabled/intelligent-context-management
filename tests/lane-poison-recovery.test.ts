import { describe, it, beforeEach } from "node:test"
import assert from "node:assert/strict"
import {
    runDurableMutation,
    runLocalMutation,
    LaneInstallError,
    LanePoisonedError,
    __resetLanesForTests,
} from "../lib/state/mutation-lane.js"

/**
 * CP-038 F-79 / ML-3 — the poisoned-lane RECOVERY cycle.
 *
 * ML-3: an unexpected installation exception "tombstones the lane and aborts model work
 * until live state reloads from the authoritative sidecar". The tombstone half landed with
 * the lane; `clearLanePoison` was left as a NAMED OBLIGATION with no caller. This pins the
 * contract that obligation rests on.
 *
 * 3.x: the RECOVERY half left the line. `clearLanePoison`, `isLanePoisoned` and v1's transform reload
 * were v1-host code (necessity recheck N4); nothing on 3.x clears a tombstone (see
 * `mutation-lane.ts`, `poisonedLanes`). The two recovery cases are retired below; the tombstone
 * cases observe the poison through the lane's own refusal instead of the removed probe.
 *
 * COVERAGE BOUNDARY (v1), stated rather than implied: these tests prove the lane-level cycle —
 * poison on install-throw, fail-closed while poisoned, mutability restored only by an
 * explicit clear. The production wiring (the transform-entry gate in `hooks.ts` that
 * reloads from the sidecar and clears only on a SUCCESSFUL reload) is covered here by its
 * type surface and by the existing transform suite continuing to pass; its reload-failure
 * branch wants a live/integration check, which this file deliberately does not claim.
 */

const SESSION = "ses_poison"

describe("CP-038 F-79 — poisoned-lane recovery", () => {
    beforeEach(() => {
        __resetLanesForTests()
    })

    async function poisonLane(): Promise<void> {
        await assert.rejects(
            runDurableMutation(SESSION, {
                prepare: async () => ({ candidate: "c" }),
                persist: async () => {
                    /* persist SUCCEEDS — that is what makes the install throw dangerous */
                },
                install: () => {
                    throw new Error("install blew up after a successful persist")
                },
            }),
            LaneInstallError,
        )
    }

    it("an install that throws AFTER a successful persist tombstones the lane", async () => {
        assert.equal(await runLocalMutation(SESSION, async () => "clean"), "clean", "precondition: lane is clean")
        await poisonLane()
        await assert.rejects(runLocalMutation(SESSION, async () => "x"), LanePoisonedError)
    })

    it("a tombstoned lane fails every later mutation closed", async () => {
        await poisonLane()
        await assert.rejects(
            runLocalMutation(SESSION, async () => "should never run"),
            LanePoisonedError,
            "a poisoned lane must refuse work, not proceed from state ICM cannot vouch for",
        )
    })

    // RETIRED (v1-only): "clearing the tombstone restores mutability - the recovery F-79 specifies".
    // `clearLanePoison` left with v1's transform reload; 3.x has no clear (necessity recheck N4).

    it("NOT clearing leaves the lane closed — recovery is the only exit", async () => {
        // The negative control for the test above: without this, that test could pass
        // because the poison had expired or was never really blocking.
        await poisonLane()
        await assert.rejects(runLocalMutation(SESSION, async () => "x"), LanePoisonedError)
        // …and a second, unrelated attempt is still refused.
        await assert.rejects(runLocalMutation(SESSION, async () => "y"), LanePoisonedError)
    })

    it("poison is per-session — one tombstoned session cannot block another", async () => {
        await poisonLane()
        assert.equal(
            await runLocalMutation("ses_other", async () => "unaffected"),
            "unaffected",
        )
    })

    // RETIRED (v1-only): "clearing a clean lane is a harmless no-op" - `clearLanePoison` (see above).

    it("a persist FAILURE does not poison — nothing was installed to diverge from", async () => {
        // The discrimination that matters: persist-failure and install-failure are different
        // events. Persist failing means no candidate landed, so live state is still coherent
        // and the lane must stay usable. Only a post-persist install throw can leave live
        // state and the sidecar disagreeing.
        await assert.rejects(
            runDurableMutation(SESSION, {
                prepare: async () => ({ candidate: "c" }),
                persist: async () => {
                    throw new Error("sidecar write failed")
                },
                install: () => {
                    throw new Error("install must never run after a failed persist")
                },
            }),
        )
        assert.equal(
            await runLocalMutation(SESSION, async () => "still usable"),
            "still usable",
            "a failed persist must NOT tombstone",
        )
    })
})
