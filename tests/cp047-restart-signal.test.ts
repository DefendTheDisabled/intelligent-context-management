/**
 * CP-ctx-047 §4.3 — the APPLICATION SIGNAL, and the restart cases built on it.
 *
 * WHY THIS FIELD EXISTS AT ALL. §4.3's first restart row requires applied management — explicit
 * execute OR autonomous overflow — to restart a retained `enumerate` scope, and every pre-existing
 * signal answers a different question: `managementActivityGeneration` advances on STAGING and on
 * promote, `planGeneration` counts plan revisions, and `postManagementBaseline` is armed by
 * `execute-management` ONLY (grounding §3.2 records that overflow "deliberately does not" arm it).
 * Re-deriving it from the composition fails too, because a prune leaves a STUB whose occurrence
 * still resolves — a scope member survives its own pruning.
 *
 * THE LOAD-BEARING TEST IS THE OVERFLOW ONE. `postManagementBaseline` was ruled out precisely
 * because it misses the overflow path, so a replacement that repeated that omission would fail
 * IDENTICALLY while looking correct. In v1 both paths funnelled through `installStagedQueue`.
 * In ICM 3.x the overflow path is the v2 floor, which advances the counter on adoption
 * (`host/v2/floor.ts` `consumeQueue`); its apply/decline pair now lives in
 * `host-v2-floor.test.ts` (see section A below), driven through the REAL floor entry point.
 *
 * The mutation that must kill it: gate the increment so only the explicit path advances it. That
 * is the `postManagementBaseline` failure mode reintroduced.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createTestSessionState as createSessionState } from "./ordinary-epoch-fixture.js"
import { stageOperation } from "../lib/state/staged-queue.js"
import {
    captureScopeIdentity,
    membersStillResolve,
    scopeStatus,
    type EnumerateScope,
} from "../lib/commands/enumerate.js"
import type { SessionState } from "../lib/state/types.js"

// ============================================================================
// A. The signal advances on application, not on staging.
//
// ICM 3.x: the load-bearing OVERFLOW pair (advance on autonomous application; no advance on a
// declined one) drove v1's `applyQueueOnOverflowPreflight`, removed from this line. Both halves
// are now asserted on the v2 floor, whose adoption advances the signal (`host/v2/floor.ts`
// `consumeQueue`): `host-v2-floor.test.ts` "real v1 T0 + withholding: proved adoption ..."
// (+1) and "T0 refusal falls back to independently priced withholding ..." (unchanged). The
// explicit path advances it through the shared `installStagedQueue`.
// ============================================================================

describe("CP-ctx-047 4.3 - the application signal is not a staging signal", () => {
    it("STAGING alone does not advance it — §10.3 control 3's `staged is not unusable`", () => {
        const state = createSessionState()
        state.sessionId = "ses_cp047_restart"
        const before = state.queueApplicationGeneration

        stageOperation(state, {
            tool: "prune",
            callIDs: ["c1"],
            plannedDelta: 400,
            origins: new Map(),
        } as any)

        assert.ok(state.stagedOps.length > 0, "FIXTURE GUARD: an operation really was staged")
        assert.equal(
            state.queueApplicationGeneration,
            before,
            "THE REASON `managementActivityGeneration` COULD NOT SERVE: it advances HERE " +
                "(`staged-queue.ts:486`). Keying a restart on it would discard a browsing scope " +
                "because the agent queued something, which §10.3 control 3 forbids",
        )
        assert.notEqual(
            state.managementActivityGeneration,
            before,
            "POSITIVE CONTROL on that contrast: the sibling DID advance on this same staging, so " +
                "the assertion above distinguishes two real signals rather than observing a " +
                "counter nothing ever moves",
        )
    })
})

// ============================================================================
// B. Restart dispositions (§4.3's table).
// ============================================================================

const scopeWith = (state: SessionState, members: string[] = []): EnumerateScope => ({
    id: "s1",
    createdAt: Date.now(),
    view: "tools",
    selector: { klass: "tools", messageSet: [], managedOnly: false, bands: [], sort: "position", limit: null },
    identity: captureScopeIdentity(state),
    members,
})

describe("CP-ctx-047 §4.3 — each restart case returns a NAMED result", () => {
    it("an unchanged session leaves the scope live", () => {
        const state = createSessionState()
        assert.equal(scopeStatus(scopeWith(state), state).kind, "live")
    })

    it("applied management RESTARTS", () => {
        const state = createSessionState()
        const scope = scopeWith(state)
        state.queueApplicationGeneration++
        const status = scopeStatus(scope, state)
        assert.equal(status.kind, "restart")
        assert.match((status as any).cause, /management was applied/)
    })

    it("`icm-cmd reset` RESTARTS", () => {
        const state = createSessionState()
        const scope = scopeWith(state)
        state.resetCount++
        assert.match((scopeStatus(scope, state) as any).cause, /in-session reset/)
    })

    it("native compaction RESTARTS", () => {
        const state = createSessionState()
        const scope = scopeWith(state)
        state.lastCompaction = Date.now()
        assert.match((scopeStatus(scope, state) as any).cause, /compacted/)
    })

    it("a phase change EXPIRES rather than restarts — §4.3 gives it a different disposition", () => {
        const state = createSessionState()
        const scope = scopeWith(state)
        state.contextAwareness.managementCycleCount++
        const status = scopeStatus(scope, state)
        assert.equal(status.kind, "expired", "expiry and restart are different results")
        assert.match((status as any).cause, /phase changed/)
    })

    it("ordinary activity does NOT restart: new tail material and promotions leave it live", () => {
        const state = createSessionState()
        const scope = scopeWith(state)
        // Everything §4.3 explicitly says must NOT invalidate a walk.
        state.transformGeneration++
        state.currentStep += 3
        state.promotedCallIds.add("toolu_whatever")
        assert.equal(
            scopeStatus(scope, state).kind,
            "live",
            "§4.3: 'New tail material, recency changes, and promotions do not invalidate a scope " +
                "or restart a walk.' An earlier draft named `transformGeneration` the restart " +
                "detector, which would restart on the very next step",
        )
    })
})

// ============================================================================
// C. Member resolution — §4.3's sixth row.
// ============================================================================

describe("CP-ctx-047 §4.3 — a retained member that stops resolving restarts the walk", () => {
    it("holds while every member still resolves", () => {
        const state = createSessionState()
        const scope = scopeWith(state, ["t:c1", "t:c2"])
        assert.equal(membersStillResolve(scope, new Set(["t:c1", "t:c2", "t:c3"])), true)
    })

    it("a NEW member alone is not a change — the scope keeps its own members", () => {
        const state = createSessionState()
        const scope = scopeWith(state, ["t:c1"])
        assert.equal(
            membersStillResolve(scope, new Set(["t:c1", "t:c99"])),
            true,
            "§4.3: 'a new tail member alone is not such a change', which falls out of asking only " +
                "about members the scope already holds",
        )
    })

    it("a vanished member restarts", () => {
        const state = createSessionState()
        const scope = scopeWith(state, ["t:c1", "t:c2"])
        assert.equal(membersStillResolve(scope, new Set(["t:c1"])), false)
    })
})
