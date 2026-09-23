import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { getDisplayCeiling } from "../lib/shared-utils.js"
import { updateContextUsage, computeUsableCapacity } from "../lib/hooks.js"
import { createSessionState as createRawSessionState } from "../lib/state/state.js"
import { formatTopologyTokens } from "../lib/messages/topology-surface.js"

// ================================================================
// CP-ICM-displaypct-input-ceiling
// DD-1: displayPct / status label divide by the input ceiling (limit.input || limit.context)
//       so the agent-facing % matches the OpenCode TUI for input-limited models (codex/GPT-5.x)
//       and stays byte-identical for Anthropic/Google (no limit.input).
// ================================================================

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }
const createSessionState = (): any => {
    const state = createRawSessionState()
    state.agentName = "test-agent"
    return state
}

// Minimal optimize-mode config. managementPhase=0 / critical=0 disables the capacity
// path so the display-denominator math is exercised in isolation. accumulation interval
// is large enough that the counter never fires a checkpoint in these single-step tests.
const cfg = (managementPhase = 0): any => ({
    contextAwareness: {
        enabled: true,
        mode: "optimize",
        thresholds: { advisory: 0, managementPhase, critical: 0 },
        accumulationInterval: { cyclic: 0, optimize: 150_000 },
        assessmentStepLimit: 6,
        hardFloor: { enabled: false, retentionPct: 0.5 },
        sunsetSteps: 6,
        modeAutoThreshold: 300_000,
    },
})

// count = input + cache.read + cache.write + output === total
const msgs = (total: number): any[] => [
    {
        info: {
            role: "assistant",
            tokens: { input: total - 100, output: 100, cache: { read: 0, write: 0 }, reasoning: 0 },
        },
        parts: [],
    },
]

// GPT-5.5-shaped input-limited state (codex plugin: context 400K bundles the 128K output
// budget; the real overflow window is the 258.4K input ceiling).
function gptState(): any {
    const s = createSessionState()
    s.modelContextLimit = 400_000
    s.modelInputLimit = 258_400
    s.contextAwareness.usableCapacity = 238_400 // input - 20K reserve (DD-2); irrelevant to displayPct
    s.resolvedMode = "optimize"
    return s
}

// Claude/Gemini-shaped state (no input ceiling reported).
function noInputState(ctx = 1_048_576): any {
    const s = createSessionState()
    s.modelContextLimit = ctx
    s.modelInputLimit = undefined
    s.contextAwareness.usableCapacity = ctx - 32_000
    s.resolvedMode = "optimize"
    return s
}

describe("getDisplayCeiling (CP-ICM-displaypct-input-ceiling)", () => {
    it("returns the input ceiling when present (input-limited model)", () => {
        assert.equal(getDisplayCeiling(gptState()), 258_400)
    })

    it("falls through to contextLimit when modelInputLimit is absent (Claude/Gemini)", () => {
        assert.equal(getDisplayCeiling(noInputState(1_048_576)), 1_048_576)
    })

    it("falls through to contextLimit when modelInputLimit is 0 (schema-legal; NO divide-by-zero)", () => {
        const s = gptState()
        s.modelInputLimit = 0
        assert.equal(getDisplayCeiling(s), 400_000, "zero limit.input must NOT be used as denominator")
    })

    it("uses the input ceiling even when input > context (defensive truthy guard; matches TUI ||)", () => {
        const s = createSessionState()
        s.modelContextLimit = 200_000
        s.modelInputLimit = 258_400
        assert.equal(getDisplayCeiling(s), 258_400)
    })
})

describe("DD-1 displayPct denominator (updateContextUsage)", () => {
    it("(a) input-limited model: 84221 used / 258400 input → displayPct 33 (TUI parity, not 400K-based 21)", () => {
        const s = gptState()
        updateContextUsage(s, cfg(0), noopLogger, msgs(84_221), new Set<string>(), false)
        assert.equal(s.contextAwareness.lastUsagePct, 33)
        // Pre-fix value (84221/400000) rounded to 21 — guard against regression to the total window.
        assert.notEqual(s.contextAwareness.lastUsagePct, 21)
    })

    it("(b) no-input regression: ctx 1048576, no input → unchanged (count / contextLimit)", () => {
        const s = noInputState(1_048_576)
        updateContextUsage(s, cfg(0), noopLogger, msgs(400_000), new Set<string>(), false)
        assert.equal(
            s.contextAwareness.lastUsagePct,
            Math.round((400_000 / 1_048_576) * 100), // 38 — identical to pre-fix behavior
        )
    })
})

describe("DD-1 status label coherence (inject.ts site 5)", () => {
    it("input-limited: limit label uses the display ceiling → used/limit reads 84.2K/258.4K (not 84.2K/400.0K)", () => {
        const s = gptState()
        assert.equal(formatTopologyTokens(getDisplayCeiling(s)), "258.4K")
        assert.equal(formatTopologyTokens(84_221), "84.2K")
    })

    it("no-input: limit label unchanged → contextLimit", () => {
        const s = noInputState(1_048_576)
        assert.equal(formatTopologyTokens(getDisplayCeiling(s)), formatTopologyTokens(1_048_576))
    })
})

describe("DD-1 flip-prevention: all % sites share one ceiling", () => {
    // The CP's core risk: if hooks.ts:86 and the three tool writebacks divide by different
    // ceilings, GPT's % flips between a clean step and a post-management step. The three tools
    // (prune-shared.ts:218, compress.ts:383, distill.ts:489) all run the identical
    // `round(approxNewTokens / getDisplayCeiling(state) * 100)` formula simulated below.
    it("post-management held step and the next clean recompute land on the SAME input ceiling", () => {
        const s = gptState()

        // Clean step establishes the canonical displayPct for this model.
        updateContextUsage(s, cfg(0), noopLogger, msgs(84_221), new Set<string>(), false)
        assert.equal(s.contextAwareness.lastUsagePct, 33)

        // Arm a sticky post-management baseline (the mechanism that replaces the one-shot
        // writeback guard). baselineUsagePct uses the identical tool-writeback formula.
        const approxNewTokens = 60_000
        const writebackPct = Math.round((approxNewTokens / getDisplayCeiling(s)) * 100) // 23
        s.contextAwareness.postManagementBaseline = {
            active: true,
            baselineCount: approxNewTokens,
            baselineUsagePct: writebackPct,
            anchorMessageId: "A2",
            anchorCreatedAt: 5_000,
        }
        s.contextAwareness.lastTokenCount = approxNewTokens

        // Held step: stale pre-management API tokens (84,221) resurface ON THE ANCHOR message →
        // HOLD → displayPct recomputed from the EFFECTIVE count (60K) on the SAME ceiling
        // (getDisplayCeiling), never the 400K nominal total.
        const anchored: any[] = [
            {
                info: {
                    id: "A2",
                    role: "assistant",
                    time: { created: 5_000 },
                    tokens: {
                        input: 84_121,
                        output: 100,
                        cache: { read: 0, write: 0 },
                        reasoning: 0,
                    },
                },
                parts: [],
            },
        ]
        updateContextUsage(s, cfg(0), noopLogger, anchored, new Set<string>(), false)
        assert.equal(
            s.contextAwareness.lastUsagePct,
            writebackPct,
            "held step recomputes on the input ceiling (effective 60K), not the 400K total",
        )

        // Next clean step at the post-management count recomputes — same ceiling → same number.
        s.contextAwareness.postManagementBaseline = null
        updateContextUsage(s, cfg(0), noopLogger, msgs(approxNewTokens), new Set<string>(), false)
        assert.equal(
            s.contextAwareness.lastUsagePct,
            writebackPct,
            "clean recompute matches the held % — single denominator, no flip",
        )
    })
})

// ================================================================
// DD-2: usableCapacity subtracts OpenCode's overflow reserve on the INPUT branch only,
//       so ICM curates before auto-compaction (compaction ON) / leaves margin (compaction OFF).
//       Mirrors isOverflow (compaction.ts:42-46). No configuredReserve arg here → the default
//       fallback min(20000, maxOutputTokens) (config hook not yet run / reserve unset).
//       Non-input branch unchanged. (Config-aware capture cases below.)
// ================================================================
describe("DD-2 computeUsableCapacity (default fallback reserve)", () => {
    it("(e) input-limited, no capture: input 258400, output 128000 → 238400 (input − min(20000, maxOutputTokens))", () => {
        // maxOutputTokens = min(128000, 32000) || 32000 = 32000; reserved = min(20000, 32000) = 20000.
        assert.equal(
            computeUsableCapacity({ limit: { context: 400_000, input: 258_400, output: 128_000 } }),
            238_400,
        )
    })

    it("input-limited with a small output cap: reserved = min(20000, output)", () => {
        // output = min(8000, 32000) || 32000 = 8000; reserved = min(20000, 8000) = 8000.
        assert.equal(
            computeUsableCapacity({ limit: { context: 300_000, input: 272_000, output: 8_000 } }),
            272_000 - 8_000,
        )
    })

    it("no-input model (Claude/Gemini): non-input branch unchanged → context − maxOutputTokens", () => {
        // output = min(64000, 32000) || 32000 = 32000.
        assert.equal(
            computeUsableCapacity({ limit: { context: 1_048_576, output: 64_000 } }),
            1_048_576 - 32_000,
        )
    })

    it("zero input (schema-legal) falls through to the non-input branch (no negative/over-subtract)", () => {
        assert.equal(
            computeUsableCapacity({ limit: { context: 200_000, input: 0, output: 8_000 } }),
            200_000 - 8_000,
        )
    })
})

// ================================================================
// DD-2 refinement (CP-ICM-displaypct-input-ceiling): computeUsableCapacity uses OpenCode's
// ACTUAL captured config.compaction.reserved when present (config plugin hook → compactionReserved),
// with the default fallback when absent. ?? semantics: a captured 0 is a real value, NOT a fallback.
// ================================================================
describe("DD-2 refinement: config-aware reserve (configuredReserve)", () => {
    const gptModel = { limit: { context: 400_000, input: 258_400, output: 128_000 } }

    it("captured reserve 30000 (above the 20K default) → input − 30000 = 228400 (the bug this fixes)", () => {
        // A user-configured reserve > 20K is exactly the case the bare-default would mis-handle:
        // OpenCode would compact at input−30000; ICM must use the same denominator.
        assert.equal(computeUsableCapacity(gptModel, 30_000), 228_400)
    })

    it("captured reserve 0 → input − 0 = 258400 (?? treats 0 as a real value, not fallback)", () => {
        assert.equal(computeUsableCapacity(gptModel, 0), 258_400)
    })

    it("no capture (undefined) → default fallback min(20000, output) = 238400", () => {
        assert.equal(computeUsableCapacity(gptModel, undefined), 238_400)
    })

    it("non-input branch ignores configuredReserve → context − maxOutputTokens (Claude/Gemini inert)", () => {
        assert.equal(
            computeUsableCapacity({ limit: { context: 1_048_576, output: 64_000 } }, 30_000),
            1_048_576 - 32_000,
        )
    })
})
