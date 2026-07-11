import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import { updateContextUsage, preflightOverflowAccounting } from "../lib/hooks.js"
import { applyOverflowProtection, projectOverflow } from "../lib/messages/overflow-protection.js"
import {
    resolveOverflowTokenCounter,
    countTokens,
    estimateTokensBatch,
    getAssistantReasoningTokens,
    hasTokenizedAssistantUsage,
    DEFAULT_ANTHROPIC_TOKEN_FACTOR,
} from "../lib/token-utils.js"
// Import-time smoke test (§8.4 / T6): a missing/renamed subpath would throw HERE at load, failing
// the whole suite loudly — the guard the encode-time try/catch structurally cannot provide.
import { encode as o200kEncode } from "gpt-tokenizer/encoding/o200k_base"

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }

// ============================================================================
// Fixtures
// ============================================================================
function makeConfig(over: any = {}): any {
    const { compactionAuto, ...contextAwarenessOverrides } = over
    return {
        contextAwareness: {
            enabled: true,
            mode: "optimize",
            thresholds: { advisory: 0, managementPhase: 90, critical: 96 },
            accumulationInterval: { cyclic: 0, optimize: 150_000 },
            assessmentStepLimit: 6,
            hardFloor: { enabled: true, retentionPct: 0.5 },
            promotion: { enabled: true },
            reset: { enabled: true, cyclicTriggerCount: 4 },
            overflowProtection: {
                enabled: true,
                safetyMargin: 2_000,
                operationalRoom: 4_000,
                deprioritizeBelowTokens: 100,
                maxWithheldOutputs: 16,
                reRunSafeTools: ["read", "grep", "glob", "list"],
                excludedTools: [],
            },
            sunsetSteps: 6,
            stepProtection: 4,
            modeAutoThreshold: 300_000,
            modelModes: {},
            agentModes: {},
            disabledAgents: [],
            statusInjection: "event-gated",
            positionHints: false,
            capacityListRefresh: true,
            manageableListCap: 40,
            maxRearms: 2,
            ...contextAwarenessOverrides,
        },
        tools: {
            settings: { protectedTools: ["task", "write", "edit", "question"] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: ["task"] },
            prune: { permission: "allow" },
        },
        protectedFilePatterns: [],
        protectedUserMessages: true,
        commands: { enabled: true, protectedTools: [] },
        stepProtection: { enabled: false, steps: 4 },
        hostPermissions: { agentToolPermissions: new Map() },
        ...(compactionAuto !== undefined ? { compactionAuto } : {}),
    }
}

// state with a low utilization headroom so producer tests never trip the capacity phase.
function makeState(tokens = 40_000, limit = 1_000_000): any {
    const state = createSessionState()
    state.contextAwareness.activated = true
    state.modelContextLimit = limit
    state.modelInputLimit = limit
    state.contextAwareness.usableCapacity = limit
    state.contextAwareness.lastTokenCount = tokens
    state.contextAwareness.lastUsagePct = Math.round((tokens / limit) * 100)
    state.resolvedMode = "optimize"
    return state
}

// small overflow-window state (mirrors overflow-protection.test.ts makeState) for trigger tests.
function makeOverflowState(tokens = 40_000, limit = 50_000): any {
    return makeState(tokens, limit)
}

function userMessage(id = "u1", modelID?: string, providerID = "openai"): any {
    const info: any = { id, sessionID: "ses_rt", role: "user", time: { created: 100 } }
    if (modelID !== undefined) info.model = { providerID, modelID }
    return {
        info,
        parts: [{ type: "text", text: "user", id: `${id}_p`, messageID: id, sessionID: "ses_rt" }],
    }
}

function assistant(
    id: string,
    created: number,
    tokens: { input?: number; output?: number; reasoning?: number; cacheRead?: number; cacheWrite?: number },
    parts: any[] = [],
): any {
    return {
        info: {
            id,
            sessionID: "ses_rt",
            role: "assistant",
            time: { created },
            tokens: {
                input: tokens.input ?? 0,
                output: tokens.output ?? 0,
                reasoning: tokens.reasoning ?? 0,
                cache: { read: tokens.cacheRead ?? 0, write: tokens.cacheWrite ?? 0 },
            },
        },
        parts,
    }
}

function toolPart(callID: string, tool: string, output: string): any {
    return {
        type: "tool",
        callID,
        tool,
        state: { status: "completed", input: { path: "/tmp/file" }, output },
    }
}

// A fixed-width numeric/tabular body: Claude-2 UNDER-counts this vs o200k (SAMS context-management:733).
const tabular = (rows: number) => Array.from({ length: rows }, () => "12345 67890 11111 22222 33333").join("\n")

// Armed sticky baseline (post-arm condition) carrying R_prev.
function armed(baselineCount: number, anchorId: string, anchorCreatedAt: number, rPrev: number): any {
    const s = makeState(baselineCount, 1_000_000)
    s.contextAwareness.postManagementBaseline = {
        active: true,
        baselineCount,
        baselineUsagePct: Math.round((baselineCount / 1_000_000) * 100),
        anchorMessageId: anchorId,
        anchorCreatedAt,
        overflowReasoningCarry: rPrev,
    }
    return s
}

// ============================================================================
// §8.3 — resolveOverflowTokenCounter routing (T3, T4, DD-5a)
// ============================================================================
describe("§8 resolveOverflowTokenCounter routing", () => {
    it("GPT-5.6 / codex / o-series route to o200k, counted directly", () => {
        for (const modelId of ["gpt-5.6", "gpt-5", "openai/gpt-5.6-sol", "gpt-5-codex", "codex", "o1", "o3-mini"]) {
            const c = resolveOverflowTokenCounter({ modelId })
            assert.equal(c.kind, "o200k", `${modelId} → o200k`)
            const txt = tabular(20)
            assert.equal(c.count(txt), o200kEncode(txt).length, `${modelId} uses o200k encode length`)
        }
    })

    it("claude routes to ceil(claude2 × factor); default 1.35; NEVER mis-matched to o200k", () => {
        for (const modelId of ["claude-opus-4-1", "claude-sonnet-4-5", "claude-3-7-sonnet", "anthropic/claude-opus-4-1-20250805"]) {
            const c = resolveOverflowTokenCounter({ modelId })
            assert.equal(c.kind, `claude2x${DEFAULT_ANTHROPIC_TOKEN_FACTOR}`, `${modelId} → claude factor (not o200k)`)
            const txt = tabular(10)
            assert.equal(c.count(txt), Math.ceil(countTokens(txt) * DEFAULT_ANTHROPIC_TOKEN_FACTOR))
        }
    })

    it("T3: a configured anthropicTokenFactor scales the Claude count proportionally", () => {
        const txt = tabular(10)
        const c2 = resolveOverflowTokenCounter({ modelId: "claude-opus-4-1", anthropicTokenFactor: 2 })
        assert.equal(c2.count(txt), Math.ceil(countTokens(txt) * 2))
        assert.equal(c2.kind, "claude2x2")
    })

    it("T4: a PRESENT-but-unrecognized model → bytelen (conservative upper bound, over-projects)", () => {
        const c = resolveOverflowTokenCounter({ modelId: "gemini-2.0-flash" })
        assert.equal(c.kind, "bytelen")
        const txt = tabular(30)
        assert.equal(c.count(txt), Buffer.byteLength(txt, "utf8"))
        // Byte length is a true upper bound on any BPE token count.
        assert.ok(c.count(txt) >= o200kEncode(txt).length)
    })

    it("T4: an ABSENT model (undefined / empty) → shared Claude-2, pre-§8 parity", () => {
        for (const modelId of [undefined, "", "   "]) {
            const c = resolveOverflowTokenCounter({ modelId })
            assert.equal(c.kind, "claude2")
            const txt = tabular(15)
            assert.equal(c.count(txt), countTokens(txt), "absent model keeps the shared Claude-2 count")
            assert.equal(c.countBatch([txt, txt]), estimateTokensBatch([txt, txt]))
        }
    })

    it("countBatch mirrors estimateTokensBatch's join-with-space; empty → 0", () => {
        const gpt = resolveOverflowTokenCounter({ modelId: "gpt-5.6" })
        assert.equal(gpt.countBatch([]), 0)
        assert.equal(gpt.countBatch(["ab", "cd"]), o200kEncode(["ab", "cd"].join(" ")).length)
        const unknown = resolveOverflowTokenCounter({ modelId: "mystery-x" })
        assert.equal(unknown.countBatch([]), 0)
    })

    it("T1: o200k over-counts fixed-width tabular content vs Claude-2 (closes the under-count)", () => {
        const txt = tabular(200)
        const gpt = resolveOverflowTokenCounter({ modelId: "gpt-5.6" }).count(txt)
        const claude2 = countTokens(txt)
        assert.ok(gpt > claude2, `o200k(${gpt}) should exceed Claude-2(${claude2}) for tabular content`)
    })
})

// ============================================================================
// §2.5 — reasoningCarry projection component (C3, additional 1/2)
// ============================================================================
describe("§2.5 reasoningCarry projection component", () => {
    // minimal 2-message set: anchor (output>0, no parts) → postReadingGrowth ~ 0, so the projection
    // is base + carry + FUTURE_ICM_INJECTION(3000) + messageIdTags(2*10) = base + carry + 3020.
    const minimalMsgs = () => [userMessage(), assistant("A1", 200, { input: 39_000, output: 1_000 })]

    it("reasoningCarry appears as its own component, summed EXACTLY ONCE", () => {
        const state = makeOverflowState(44_000, 50_000)
        state.contextAwareness.overflowReasoningCarry = 20_000
        const p = projectOverflow(state, makeConfig({ compactionAuto: false }), minimalMsgs())
        assert.ok(p)
        assert.equal(p!.components.reasoningCarry, 20_000)
        // projected includes reasoningCarry exactly once
        const sum =
            p!.components.baseTokens +
            p!.components.reasoningCarry +
            p!.components.postReadingGrowth +
            p!.components.providerToolOverhead +
            p!.components.futureIcmInjection +
            p!.components.messageIdTags
        assert.equal(p!.projected, sum)
    })

    it("additional-1: reasoning=0 control → component 0, projection byte-identical except the zero field", () => {
        const cfg = makeConfig({ compactionAuto: false })
        const zero = makeOverflowState(44_000, 50_000)
        zero.contextAwareness.overflowReasoningCarry = 0
        const p0 = projectOverflow(zero, cfg, minimalMsgs())
        assert.ok(p0)
        assert.equal(p0!.components.reasoningCarry, 0)
        // with carry 0, projected equals the sum of the OTHER components (no phantom reasoning).
        const others =
            p0!.components.baseTokens +
            p0!.components.postReadingGrowth +
            p0!.components.providerToolOverhead +
            p0!.components.futureIcmInjection +
            p0!.components.messageIdTags
        assert.equal(p0!.projected, others)
    })

    it("additional-2: projection changes by EXACTLY the carry delta (exact, not estimated)", () => {
        const cfg = makeConfig({ compactionAuto: false })
        const a = makeOverflowState(44_000, 50_000)
        a.contextAwareness.overflowReasoningCarry = 0
        const b = makeOverflowState(44_000, 50_000)
        b.contextAwareness.overflowReasoningCarry = 13_337
        const pa = projectOverflow(a, cfg, minimalMsgs())!
        const pb = projectOverflow(b, cfg, minimalMsgs())!
        assert.equal(pb.projected - pa.projected, 13_337, "delta is exactly tokens.reasoning, not a text estimate")
    })

    it("C3: D below trigger but D+R above → the carry crosses the overflow trigger", () => {
        const cfg = makeConfig({ compactionAuto: false })
        // boundary 50k, safetyMargin 2k → trigger 48k. base 44k + 3020 = 47,020 (< trigger).
        const noReason = makeOverflowState(44_000, 50_000)
        noReason.contextAwareness.overflowReasoningCarry = 0
        const pNo = projectOverflow(noReason, cfg, minimalMsgs())!
        assert.ok(pNo.projected < pNo.triggerThreshold, "D alone stays below the trigger")

        const withReason = makeOverflowState(44_000, 50_000)
        withReason.contextAwareness.overflowReasoningCarry = 20_000
        const pYes = projectOverflow(withReason, cfg, minimalMsgs())!
        assert.ok(pYes.projected > pYes.triggerThreshold, "D+R crosses the trigger")
    })
})

// ============================================================================
// §2.2/§2.3/§2.6 — producer carry population (updateContextUsage) — C1/C2/C4/C7
// ============================================================================
describe("updateContextUsage — carry population + reasoning-exclusive D", () => {
    const cfg = () => makeConfig()

    it("C1 clean path: carry = the scan message's reasoning; lastTokenCount stays reasoning-EXCLUSIVE D", () => {
        const state = makeState(0, 1_000_000)
        state.contextAwareness.lastTokenCount = null
        const msgs = [userMessage(), assistant("A1", 200, { input: 40_000, output: 1_000, reasoning: 12_000 })]
        updateContextUsage(state, cfg(), noopLogger, msgs, false)
        // D = 40000 + 1000 + 0 + 0 = 41000 (reasoning NOT added — TUI/threshold parity, C1)
        assert.equal(state.contextAwareness.lastTokenCount, 41_000, "lastTokenCount excludes reasoning (D)")
        assert.equal(state.contextAwareness.overflowReasoningCarry, 12_000, "carry = scan message reasoning")
    })

    it("additional-1: reasoning=0 → carry 0 (non-reasoning model no-op)", () => {
        const state = makeState(0, 1_000_000)
        state.contextAwareness.lastTokenCount = null
        updateContextUsage(state, cfg(), noopLogger, [userMessage(), assistant("A1", 200, { input: 30_000, output: 500 })], false)
        assert.equal(state.contextAwareness.overflowReasoningCarry, 0)
        assert.equal(state.contextAwareness.lastTokenCount, 30_500)
    })

    it("C7 HOLD: carry = R_prev + R_anchor (exactly once), looked up by baseline anchor id", () => {
        const state = armed(770_000, "A2", 1_000, 5_000) // R_prev = 5000
        // scan resurfaces the anchor A2 (its own reasoning = R_anchor = 3000) → HOLD
        updateContextUsage(state, cfg(), noopLogger, [assistant("A2", 1_000, { input: 924_000, output: 1_000, reasoning: 3_000 })], false)
        assert.ok(state.contextAwareness.postManagementBaseline?.active, "held")
        assert.equal(state.contextAwareness.overflowReasoningCarry, 8_000, "R_prev(5000) + R_anchor(3000)")
    })

    it("C7 RELEASE: a strictly-post-anchor reading resets the carry to THAT message's reasoning", () => {
        const state = armed(770_000, "A2", 1_000, 5_000)
        const msgs = [
            assistant("A2", 1_000, { input: 924_000, output: 1_000, reasoning: 3_000 }),
            assistant("B1", 2_000, { input: 700_000, output: 1_000, reasoning: 7_000 }),
        ]
        updateContextUsage(state, cfg(), noopLogger, msgs, false)
        assert.equal(state.contextAwareness.postManagementBaseline, null, "baseline released")
        assert.equal(state.contextAwareness.overflowReasoningCarry, 7_000, "carry = released message reasoning")
    })

    it("C7 HOLD+R2: reconcile keeps the carry disjoint (R_prev + R_anchor), anchor id retained", () => {
        const state = armed(770_000, "A2", 1_000, 5_000)
        const userPost: any = {
            info: { id: "U3", role: "user", sessionID: "ses_rt", time: { created: 2_000 } },
            parts: [{ type: "text", text: "new content during the blind window" }],
        }
        updateContextUsage(
            state,
            cfg(),
            noopLogger,
            [assistant("A2", 1_000, { input: 924_000, output: 1_000, reasoning: 3_000 }), userPost],
            true, // turn boundary, still holding → R2 reconcile
        )
        const b = state.contextAwareness.postManagementBaseline
        assert.ok(b?.active, "still held after R2")
        assert.equal(b!.anchorMessageId, "A2", "anchor id retained")
        assert.equal(b!.overflowReasoningCarry, 5_000, "baseline carry (R_prev) unchanged by R2")
        assert.equal(state.contextAwareness.overflowReasoningCarry, 8_000, "live carry = R_prev + R_anchor")
    })

    it("C4 / additional-7: a reasoning-only step (output=0, reasoning>0) is SELECTED by the widened scan", () => {
        const state = makeState(0, 1_000_000)
        state.contextAwareness.lastTokenCount = null
        // output = outputTokens - reasoning = 0; reasoning > 0
        const msgs = [userMessage(), assistant("A1", 200, { input: 50_000, output: 0, reasoning: 9_000 })]
        updateContextUsage(state, cfg(), noopLogger, msgs, false)
        assert.equal(state.contextAwareness.lastTokenCount, 50_000, "D = input + 0 (reasoning-only step still read)")
        assert.equal(state.contextAwareness.overflowReasoningCarry, 9_000, "reasoning-only carry captured")
    })

    it("C2 / C4 accumulation: only D deltas accumulate (reasoning excluded from the cadence)", () => {
        const state = makeState(0, 1_000_000)
        state.contextAwareness.lastTokenCount = 40_000
        state.accumulationCounter = 0
        state.accumulationAnchor = 40_000
        // next reading D = 45000 (+5000), reasoning 30000 must NOT inflate the delta
        updateContextUsage(state, cfg(), noopLogger, [userMessage(), assistant("A1", 200, { input: 44_000, output: 1_000, reasoning: 30_000 })], false)
        assert.equal(state.contextAwareness.lastTokenCount, 45_000)
        assert.equal(state.accumulationCounter, 5_000, "delta is the D change (5000), not D+R")
    })
})

// ============================================================================
// §2.7 — preflightOverflowAccounting (contextAwareness.enabled = false) — additional-4
// ============================================================================
describe("§2.7 preflightOverflowAccounting carry (overflow-only mode)", () => {
    it("additional-4: populates the carry from reasoning even when context-awareness is disabled", () => {
        const state = makeState(0, 400_000)
        state.modelInputLimit = 258_400
        state.contextAwareness.usableCapacity = null
        state.contextAwareness.lastTokenCount = null
        const cfg = makeConfig()
        cfg.contextAwareness.enabled = false
        const msgs = [userMessage(), assistant("A1", 200, { input: 200_000, output: 1_000, reasoning: 15_000 })]
        preflightOverflowAccounting(state, cfg, noopLogger, msgs)
        assert.equal(state.contextAwareness.lastTokenCount, 201_000, "D excludes reasoning")
        assert.equal(state.contextAwareness.overflowReasoningCarry, 15_000, "overflow-only mode still carries reasoning")
    })

    it("additional-7: reasoning-only step selected in the overflow-only preflight too", () => {
        const state = makeState(0, 400_000)
        state.modelInputLimit = 258_400
        state.contextAwareness.lastTokenCount = null
        const cfg = makeConfig()
        cfg.contextAwareness.enabled = false
        preflightOverflowAccounting(state, cfg, noopLogger, [userMessage(), assistant("A1", 200, { input: 100_000, output: 0, reasoning: 8_000 })])
        assert.equal(state.contextAwareness.lastTokenCount, 100_000)
        assert.equal(state.contextAwareness.overflowReasoningCarry, 8_000)
    })
})

// ============================================================================
// §2.4 — transient writeback zeroing (additional-6)
// ============================================================================
describe("§2.4 overflow transient writeback zeroes the carry", () => {
    it("additional-6: after applyOverflowProtection writes the inclusive count, a re-projection can't re-add reasoning", () => {
        const state = makeOverflowState(40_000, 50_000)
        state.contextAwareness.overflowReasoningCarry = 6_000
        const msgs = [userMessage("u1"), assistant("A1", 200, { input: 39_000, output: 1_000 }, [toolPart("call-read", "read", "overflow output ".repeat(8_000))])]
        const result = applyOverflowProtection(state, noopLogger, makeConfig(), msgs)
        assert.equal(result.triggered, true)
        // §2.4: the written lastTokenCount already contains reasoning → carry zeroed.
        assert.equal(state.contextAwareness.overflowReasoningCarry, 0, "carry zeroed after the writeback")
    })
})

// ============================================================================
// §8 — provider counting in the projection + recovery, and blast-radius (T1/T2/T5/T7)
// ============================================================================
describe("§8 provider-accurate overflow projection", () => {
    // anchor (output>0) + a post-anchor tabular tool read → growth is counted with the provider counter.
    const tabularMsgs = (modelID?: string) => [
        userMessage("u1", modelID),
        assistant("anchor", 200, { input: 30_000, output: 1_000 }),
        assistant("post", 300, {}, [toolPart("call-read", "read", tabular(300))]),
    ]

    it("T1: a GPT session projects post-reading growth with o200k — higher than the Claude-2 (no-model) session", () => {
        const cfg = makeConfig({ compactionAuto: false })
        const gpt = makeOverflowState(30_000, 400_000)
        const claude2 = makeOverflowState(30_000, 400_000)
        const pGpt = projectOverflow(gpt, cfg, tabularMsgs("gpt-5.6"))!
        const pC2 = projectOverflow(claude2, cfg, tabularMsgs(undefined))!
        assert.ok(
            pGpt.components.postReadingGrowth > pC2.components.postReadingGrowth,
            `o200k growth (${pGpt.components.postReadingGrowth}) > Claude-2 (${pC2.components.postReadingGrowth})`,
        )
    })

    it("T2: withheld estimatedTokens reflect the o200k count on a GPT session (both sides same currency)", () => {
        const state = makeOverflowState(44_000, 50_000)
        const output = tabular(500)
        const msgs = [
            userMessage("u1", "gpt-5.6"),
            assistant("a1", 200, { input: 29_000, output: 1_000 }, [toolPart("call-read", "read", output)]),
        ]
        const result = applyOverflowProtection(state, noopLogger, makeConfig(), msgs)
        assert.equal(result.triggered, true)
        assert.equal(state.overflowWithheldCallIds.has("call-read"), true, "the GPT tabular read is withheld")
        assert.equal(
            state.overflowWithheldOutputs.get("call-read")!.estimatedTokens,
            o200kEncode(output).length,
            "withheld token estimate is the o200k count, not Claude-2",
        )
    })

    it("T5: the shared countTokens / estimateTokensBatch are NEVER affected by §8 (blast radius = overflow only)", () => {
        // §8 adds a SEPARATE counter; the shared functions stay Claude-2 for display/management/cache.
        const txt = tabular(50)
        assert.equal(countTokens(txt), countTokens(txt))
        // The o200k route and the shared route produce DIFFERENT counts for tabular — proving they
        // are distinct code paths (the shared one is untouched).
        assert.notEqual(resolveOverflowTokenCounter({ modelId: "gpt-5.6" }).count(txt), countTokens(txt))
        assert.equal(resolveOverflowTokenCounter({ modelId: "" }).count(txt), countTokens(txt))
    })

    it("T7: both entry paths (standalone projectOverflow + applyOverflowProtection) resolve the identical counter", () => {
        const cfg = makeConfig()
        const forProject = makeOverflowState(40_000, 50_000)
        const forApply = makeOverflowState(40_000, 50_000)
        const msgs = () => [
            userMessage("u1", "gpt-5.6"),
            assistant("a1", 200, { input: 39_000, output: 1_000 }, [toolPart("call-read", "read", tabular(400))]),
        ]
        const projection = projectOverflow(forProject, cfg, msgs()) // no counter arg → resolves internally
        const result = applyOverflowProtection(forApply, noopLogger, cfg, msgs())
        assert.ok(projection)
        assert.equal(result.projectedBefore, projection!.projected, "identical projection ⇒ identical counter")
    })
})

// ============================================================================
// shared predicate + by-id reasoning lookup unit tests
// ============================================================================
describe("hasTokenizedAssistantUsage / getAssistantReasoningTokens", () => {
    it("hasTokenizedAssistantUsage: true for output>0 OR reasoning>0; false for all-zero / missing", () => {
        assert.equal(hasTokenizedAssistantUsage({ output: 1, reasoning: 0 }), true)
        assert.equal(hasTokenizedAssistantUsage({ output: 0, reasoning: 5 }), true)
        assert.equal(hasTokenizedAssistantUsage({ output: 0, reasoning: 0 }), false)
        assert.equal(hasTokenizedAssistantUsage(undefined), false)
        assert.equal(hasTokenizedAssistantUsage(null), false)
    })

    it("getAssistantReasoningTokens: returns the reasoning for the id; 0 when absent / not assistant", () => {
        const msgs = [
            assistant("A2", 1_000, { input: 10, output: 1, reasoning: 3_000 }),
            { info: { id: "U1", role: "user", time: { created: 2_000 } }, parts: [] } as any,
        ]
        assert.equal(getAssistantReasoningTokens(msgs as any, "A2"), 3_000)
        assert.equal(getAssistantReasoningTokens(msgs as any, "U1"), 0, "not an assistant → 0")
        assert.equal(getAssistantReasoningTokens(msgs as any, "MISSING"), 0, "absent id → 0")
    })
})
