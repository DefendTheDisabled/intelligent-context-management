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
 * IDENTICALLY while looking correct. The whole point of homing the counter on
 * `installStagedQueue` is that both paths funnel through it — `execute.ts:371` and overflow's
 * `hooks.ts:460` — and the test below drives the REAL overflow entry point rather than asserting
 * the claim from the call graph.
 *
 * The mutation that must kill it: gate the increment so only the explicit path advances it. That
 * is the `postManagementBaseline` failure mode reintroduced, and if the overflow assertion here
 * survives it, this file is not testing what it claims to.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createTestSessionState as createSessionState, establishTestAcceptedReading, TEST_ORDINARY_READING } from "./ordinary-epoch-fixture.js"
import { stageOperation } from "../lib/state/staged-queue.js"
import { applyQueueOnOverflowPreflight } from "../lib/hooks.js"
import {
    captureScopeIdentity,
    membersStillResolve,
    scopeStatus,
    type EnumerateScope,
} from "../lib/commands/enumerate.js"
import type { SessionState } from "../lib/state/types.js"

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }

function makeConfig(): any {
    return {
        compactionAuto: false,
        contextAwareness: {
            enabled: true,
            overflowProtection: { enabled: true },
            hardFloor: { enabled: true, retentionPct: 0.5 },
            stepProtection: 0,
        },
    }
}

function messages(): any[] {
    return [
        { info: { id: "u1", role: "user", time: { created: 100 } }, parts: [{ type: "text", text: "go" }] },
        {
            info: {
                id: "a1",
                role: "assistant",
                providerID: TEST_ORDINARY_READING.providerId,
                modelID: TEST_ORDINARY_READING.modelId,
                time: { created: 200 },
                tokens: { input: 49_900, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
            },
            parts: [
                { type: "step-finish", id: "sf1" },
                {
                    type: "tool",
                    id: "p-c1",
                    callID: "c1",
                    tool: "read",
                    state: { status: "completed", input: {}, output: "raw" },
                },
            ],
        },
    ]
}

/** The overflow fixture, matching `overflow-health-gate.test.ts`'s own seeded shape. */
function seededWithQueue(): SessionState {
    const state = createSessionState()
    state.sessionId = "ses_cp047_restart"
    state.modelContextLimit = 200_000
    state.contextAwareness.lastTokenCount = 50_000
    establishTestAcceptedReading(state, messages()[1])
    stageOperation(state, {
        tool: "prune",
        callIDs: ["c1"],
        plannedDelta: 400,
        origins: new Map(),
    } as any)
    return state
}

// ============================================================================
// A. The signal advances on the AUTONOMOUS OVERFLOW path — the load-bearing case.
// ============================================================================

describe("CP-ctx-047 §4.3 — the application signal covers the OVERFLOW path", () => {
    it("advances when overflow auto-applies the queue", () => {
        const state = seededWithQueue()
        const before = state.queueApplicationGeneration

        const applied = applyQueueOnOverflowPreflight(
            state,
            makeConfig(),
            noopLogger,
            messages(),
            new Set<string>(),
        )

        assert.notEqual(
            applied,
            null,
            "FIXTURE GUARD: overflow really DID auto-apply. If it declined, the counter would " +
                "correctly not advance and this test would pass for the wrong reason — which is " +
                "exactly how a signal that misses overflow looks when it is never exercised",
        )
        assert.equal(
            state.queueApplicationGeneration,
            before + 1,
            "THE LOAD-BEARING ASSERTION. `postManagementBaseline` was rejected for missing this " +
                "path; a replacement homed at the explicit caller instead of the shared " +
                "`installStagedQueue` would fail here and nowhere else",
        )
    })

    it("does NOT advance when overflow DECLINES to apply — the conjugate", () => {
        const state = seededWithQueue()
        state.persistFailedOutstanding = true // §9 rule 7: decline, withhold instead
        const before = state.queueApplicationGeneration

        const applied = applyQueueOnOverflowPreflight(
            state,
            makeConfig(),
            noopLogger,
            messages(),
            new Set<string>(),
        )

        assert.equal(applied, null, "FIXTURE GUARD: the health gate really did decline")
        assert.equal(
            state.queueApplicationGeneration,
            before,
            "NEGATIVE CONTROL: a declined application is not an application. Without this the " +
                "positive above could be satisfied by a counter that advanced on every preflight " +
                "attempt rather than on application",
        )
    })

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
