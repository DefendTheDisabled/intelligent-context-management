import assert from "node:assert/strict"
import { test } from "node:test"
import { createA3Fixture, tool, usage } from "./host-v2-a3-phaseb-fixture"
import { refreshIcmV2CriticalOnOverflowFigure } from "../lib/host/v2/phases"
import { createSessionState } from "../lib/state/state"
import { defaultConfig } from "../lib/config"

test("post-floor critical component: unavailable N is not zero or fresh phase authority", () => {
    const state = createSessionState(), config = structuredClone(defaultConfig)
    state.agentName = "build"
    state.contextAwareness.criticalActive = true
    state.contextAwareness.usableCapacity = 50_000
    const log = { warn() {} } as any
    for (const figure of [null, undefined]) {
        refreshIcmV2CriticalOnOverflowFigure(state, config, log, figure, 50_000)
        assert.equal(state.contextAwareness.criticalActive, true, "unknown projection cannot clear the existing severity")
        assert.equal(state.enrolledContextAwareness, undefined, "unknown projection supplies no enrollment event")
    }
    refreshIcmV2CriticalOnOverflowFigure(state, config, log, 100, 50_000)
    assert.equal(state.contextAwareness.criticalActive, false, "a real below-threshold projection is the confusable control")
})

// Actual C0 acceptance and production factory; usage/window/runner scheduling are
// fixture inputs, not Native or numeric-parity evidence for the M2a kernel.
async function scene(critical: number, reasoning = 0, window = 50_000) {
    const h = await createA3Fixture({ carrier: "allow",
        model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
        change(config) {
            config.contextAwareness.thresholds = { advisory: 0, managementPhase: 0, critical: 96 }
            config.contextAwareness.agentOverrides = { build: { thresholds: { managementPhase: 0, critical } } }
            config.contextAwareness.accumulationInterval.optimize = 10_000_000
            config.contextAwareness.overflowProtection.safetyMargin = 14_000
            config.contextAwareness.overflowProtection.operationalRoom = 4_000
        } })
    h.append({ id: "msg_critical_source", type: "assistant", agent: "build",
        model: { providerID: "openai", id: "gpt-6.1-sol" }, finish: "tool-calls",
        time: { created: 1000, completed: 1001 },
        content: [tool("call_critical_source", "capacity evidence ".repeat(10_000))] })
    await h.prepare("msg_critical_reading")
    await h.complete("msg_critical_reading", undefined, [{ type: "text", text: "counted" }],
        { tokens: usage(40_000, reasoning) })
    h.window(window)
    return h
}

function facts(h: Awaited<ReturnType<typeof scene>>) {
    const state = h.state(), usable = state.contextAwareness.usableCapacity!
    const N = state.lastOverflowProjection?.projectedTokens
    assert.ok(N != null, "the actual post-floor renderer published its governing projection")
    const D = state.contextAwareness.lastTokenCount!
    return { D, N, usable, rawPct: 100 * N / usable, pct: Math.round(100 * N / usable),
        ordinaryPct: Math.round(100 * D / usable), critical: state.contextAwareness.criticalActive }
}

test("post-floor critical: disabled enrolled critical never arms on an accepted recovery", async () => {
    const h = await scene(0)
    try {
        const step = await h.prepare("msg_critical_disabled", 0, { finish: false })
        assert.equal(h.state().contextAwareness.criticalActive, false)
        assert.equal((await h.floor(step)).floor.accepted, "commit")
        await h.prepare("msg_critical_disabled", 0, { promote: false })
        assert.ok(h.services.floorFacts(h.sid)!.acceptedReceipts.length)
        assert.equal(facts(h).critical, false)
    } finally { await h.close() }
})

test("post-floor critical: production rounding can reach the enrolled threshold below its exact percentage", async (t) => {
    const h = await scene(50, 0, 32_100)
    try {
        const step = await h.prepare("msg_critical_rounding", 0, { finish: false })
        assert.equal((await h.floor(step)).floor.accepted, "commit")
        await h.prepare("msg_critical_rounding", 0, { promote: false })
        const actual = facts(h)
        t.diagnostic(JSON.stringify(actual))
        assert.ok(actual.rawPct < 50 && actual.pct === 50, "a real joined projection distinguishes round from floor")
        assert.equal(actual.critical, true, "use v1's rounded percentage")
    } finally { await h.close() }
})

test("post-floor critical: a proved late batch uses N on the new row's ordinary capture", async (t) => {
    const h = await scene(50, 6_000)
    try {
        const step = await h.prepare("msg_critical_rejected", 0, { finish: false })
        assert.equal((await h.floor(step, "late")).floor.accepted, "commit")
        await h.prepare("msg_critical_recovered", 0, { promote: false })
        const actual = facts(h)
        t.diagnostic(JSON.stringify(actual))
        assert.ok(actual.ordinaryPct < 50 && actual.pct >= 50, "the real D/N contrast distinguishes the disclosure's governing figure")
        assert.ok(h.services.floorFacts(h.sid)!.acceptedReceipts.some((receipt) => receipt.mode === "late"))
        assert.equal(actual.critical, true, "late acceptance is captured in the new row's ordinary draft too")
    } finally { await h.close() }
})

test("post-floor critical: unaccepted projection cannot replace ordinary D severity", async () => {
    const h = await createA3Fixture({ carrier: "allow",
        model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
        change(config) {
            config.contextAwareness.thresholds = { advisory: 0, managementPhase: 0, critical: 96 }
            config.contextAwareness.agentOverrides = { build: { thresholds: { managementPhase: 0, critical: 70 } } }
            config.contextAwareness.accumulationInterval.optimize = 10_000_000
            config.contextAwareness.overflowProtection.excludedTools = ["read"]
            config.contextAwareness.overflowProtection.safetyMargin = 14_000
        } })
    try {
        await h.prepare("msg_unaccepted_reading")
        await h.complete("msg_unaccepted_reading", undefined, [{ type: "text", text: "counted" }],
            { tokens: usage(34_000, 6_000) })
        h.window(50_000)
        const step = await h.prepare("msg_unaccepted_projection", 0, { finish: false })
        const state = h.state()
        assert.ok(Math.round(100 * state.contextAwareness.lastTokenCount! / 50_000) < 70)
        assert.ok(Math.round(100 * step.projection.figure / 50_000) >= 70)
        assert.equal((await h.floor(step)).floor.accepted, "none")
        assert.equal(h.services.floorFacts(h.sid), undefined)
        assert.equal(state.contextAwareness.criticalActive, false, "no own accepted event: ordinary D still governs")
    } finally { await h.close() }
})
