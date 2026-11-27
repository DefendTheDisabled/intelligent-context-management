import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createTestSessionState as createRawSessionState } from "./ordinary-epoch-fixture.js"
import { updateContextUsage } from "../lib/hooks.js"
import {
    projectOverflow,
    buildOverflowReplacementNotice,
    findLastTokenizedAssistantIndex,
    collectCandidates,
    selectCandidates,
    resolveStepOverflowCounter,
} from "../lib/messages/overflow-protection.js"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"
import { classifyAsyncCallbacks } from "../lib/messages/async-task-return.js"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting.js"
import { O200K_BODY_COUNTER_DESCRIPTOR } from "../lib/accounting/o200k-body-counter.js"
import { decodeAccountingDelta } from "../lib/host/v2/accounting-facts.js"
import {
    createA3Fixture,
    tool as v2Tool,
    usage as v2Usage,
} from "./host-v2-a3-phaseb-fixture.js"
import { armPostManagementBaseline } from "../lib/state/post-management-baseline.js"
import { refreshToolEntryAmount, syncToolCache } from "../lib/state/tool-cache.js"
import { resolveInformationalBasis } from "../lib/messages/informational-basis.js"
import { stageOperation, applyStagedQueue } from "../lib/state/staged-queue.js"
import {
    resolveOverflowTokenCounter,
    countTokens,
    estimateTokensBatch,
    getAssistantReasoningTokens,
    hasTokenizedAssistantUsage,
    DEFAULT_ANTHROPIC_TOKEN_FACTOR,
    GPT_GENERATION_CLASS_PATTERN,
} from "../lib/token-utils.js"
// Import-time smoke test (§8.4 / T6): a missing/renamed subpath would throw HERE at load, failing
// the whole suite loudly — the guard the encode-time try/catch structurally cannot provide.
import { encode as o200kEncode } from "gpt-tokenizer/encoding/o200k_base"

const createSessionState = (): any => {
    const state = createRawSessionState()
    state.agentName = "test-agent"
    return state
}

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
            topologyAtCheckpoint: false,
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
    // `agent` is FIXTURE FAITHFULNESS (CP-040 DR-1): `getLastUserMessage` now asks
    // `isIcmTurnBoundaryMessage`, which requires agent AND model together. Without it this
    // fixture is never selected, `modelID` never reaches `resolveOverflowTokenCounter`, and
    // every counter in this suite silently collapses to the unfactored `claude2` fallback —
    // which is exactly what the "counters differ" assertions exist to disprove.
    //
    // The no-`modelID` calls are unaffected either way: an unselected message and a selected
    // one carrying no model both resolve `modelId: undefined`, i.e. the same `claude2` branch.
    const info: any = {
        id,
        sessionID: "ses_rt",
        role: "user",
        time: { created: 100 },
        agent: "build",
    }
    if (modelID !== undefined) info.model = { providerID, modelID }
    return {
        info,
        parts: [{ type: "text", text: "user", id: `${id}_p`, messageID: id, sessionID: "ses_rt" }],
    }
}

function assistant(
    id: string,
    created: number,
    tokens: {
        input?: number
        output?: number
        reasoning?: number
        cacheRead?: number
        cacheWrite?: number
    },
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

// A fixed-width numeric/tabular body: Claude-2 UNDER-counts this vs o200k.
const tabular = (rows: number) =>
    Array.from({ length: rows }, () => "12345 67890 11111 22222 33333").join("\n")

// R47: only the retired request writer's integration duties use this thin wrapper.
// A3 runs the actual M2a/service factory and C0 presentation, with the existing
// fe23 git-show conversion seam. Scheduling/usage are fixture inputs, NOT Native
// runner or provider evidence. Pure counter/arm/HOLD/reach tests stay direct below.
function createOverflowFixture() {
    return createA3Fixture({
        model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
        carrier: "refuse",
        initialTotal: 40_000,
        change(config) {
            config.contextAwareness.thresholds.managementPhase = 0
            config.contextAwareness.accumulationInterval.optimize = 150_000
            Object.assign(config.contextAwareness.overflowProtection, {
                safetyMargin: 2_000,
                operationalRoom: 4_000,
                deprioritizeBelowTokens: 100,
                // A3's two seed reads are not this test's candidate. The new
                // grep result remains a genuine rerun-safe, addressable output.
                excludedTools: ["read"],
            })
        },
    })
}

// Armed sticky baseline (post-arm condition) carrying R_prev.
function armed(
    baselineCount: number,
    anchorId: string,
    anchorCreatedAt: number,
    rPrev: number,
): any {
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
        for (const modelId of [
            "gpt-5.6",
            "gpt-5",
            "openai/gpt-5.6-sol",
            "gpt-5.6-sol",
            "gpt-5.6-terra",
            "gpt-5-codex",
            "codex",
            "o1",
            "o3-mini",
        ]) {
            const c = resolveOverflowTokenCounter({ modelId })
            assert.equal(c.kind, "o200k", `${modelId} → o200k`)
            const txt = tabular(20)
            assert.equal(
                c.count(txt),
                o200kEncode(txt).length,
                `${modelId} uses o200k encode length`,
            )
        }
    })

    it("environment Anthropic aliases route to the Claude counter without a claude prefix", () => {
        for (const modelId of [
            "opus-5-thinking",
            "fable-5-thinking",
            "sonnet-5-thinking",
            "haiku-5-thinking",
        ]) {
            const c = resolveOverflowTokenCounter({ modelId })
            assert.equal(
                c.kind,
                `claude2x${DEFAULT_ANTHROPIC_TOKEN_FACTOR}`,
                `${modelId} → Claude counter`,
            )
        }
    })

    it("the non-letter o-series anchor prevents embedded oN aliases from preempting opus/sonnet", () => {
        // Sourced from production rather than hand-copied, so this calibration cannot silently
        // drift from the generation-class alternation it anchors (Gate C Guard 2). The mutant is
        // derived from the SAME source by removing exactly the anchor construct under test, so a
        // future change to the generation-class alternation moves both cases together.
        const anchored = GPT_GENERATION_CLASS_PATTERN
        const anchorDropped = new RegExp(anchored.source.replace("(?:^|[^a-z])o[0-9]", "o[0-9]"))

        for (const modelId of ["opuso5-thinking", "sonneto3-thinking"]) {
            assert.match(modelId, anchorDropped, `${modelId}: unanchored mutation would match o-series`)
            assert.doesNotMatch(modelId, anchored, `${modelId}: production boundary rejects embedded oN`)
            assert.equal(
                resolveOverflowTokenCounter({ modelId }).kind,
                `claude2x${DEFAULT_ANTHROPIC_TOKEN_FACTOR}`,
                `${modelId}: brand routing survives because o-series does not preempt it`,
            )
        }
    })

    it("providerId is an Anthropic secondary signal while a recognized modelId stays primary", () => {
        for (const providerId of ["anthropic", "google-vertex-anthropic"]) {
            assert.equal(
                resolveOverflowTokenCounter({
                    providerId,
                    modelId: "future-family-5-thinking",
                }).kind,
                `claude2x${DEFAULT_ANTHROPIC_TOKEN_FACTOR}`,
                `${providerId} catches model-family alias drift`,
            )
        }

        assert.equal(
            resolveOverflowTokenCounter({
                providerId: "google-vertex-anthropic",
                modelId: "gpt-5.6-sol",
            }).kind,
            "o200k",
            "recognized modelId routing remains primary over the provider fallback",
        )
    })

    it("claude routes to ceil(claude2 × factor); default 1.35; NEVER mis-matched to o200k", () => {
        for (const modelId of [
            "claude-opus-4-1",
            "claude-sonnet-4-5",
            "claude-3-7-sonnet",
            "anthropic/claude-opus-4-1-20250805",
        ]) {
            const c = resolveOverflowTokenCounter({ modelId })
            assert.equal(
                c.kind,
                `claude2x${DEFAULT_ANTHROPIC_TOKEN_FACTOR}`,
                `${modelId} → claude factor (not o200k)`,
            )
            const txt = tabular(10)
            assert.equal(c.count(txt), Math.ceil(countTokens(txt) * DEFAULT_ANTHROPIC_TOKEN_FACTOR))
        }
    })

    it("T3: a configured anthropicTokenFactor scales the Claude count proportionally", () => {
        const txt = tabular(10)
        const c2 = resolveOverflowTokenCounter({
            modelId: "claude-opus-4-1",
            anthropicTokenFactor: 2,
        })
        assert.equal(c2.count(txt), Math.ceil(countTokens(txt) * 2))
        assert.equal(c2.kind, "claude2x2")
    })

    it("T4: kimi / glm / gemini keep the bytelen fallthrough", () => {
        const txt = tabular(30)
        for (const modelId of ["kimi-k2.5", "glm-4.7", "gemini-2.0-flash"]) {
            const c = resolveOverflowTokenCounter({ modelId })
            assert.equal(c.kind, "bytelen", modelId)
            assert.equal(c.count(txt), Buffer.byteLength(txt, "utf8"), modelId)
            // Byte length is a true upper bound on any BPE token count.
            assert.ok(c.count(txt) >= o200kEncode(txt).length, modelId)
        }
    })

    it("a GPT generation successor routes to o200k, never the bytelen fallback", () => {
        // CP-055 26308a6 regression: the GPT arm was the literal `gpt-5`, so `gpt-6-astra` matched
        // nothing and fell through to bytelen. The measured ~4x byte/token ratio concerns GPT-6's
        // incremental tail text — not the whole provider-anchored projection, and not proof of
        // GPT-6's exact server encoding — and it fired overflow protection below the real input
        // ceiling (38 withholding events / 8 autonomous queue applications in one live session).
        // The arm must match the generation CLASS, not one generation.
        const txt = tabular(30)
        for (const modelId of ["gpt-6-astra", "gpt-6", "gpt-7-preview", "gpt-10-x", "gpt-5.6-sol"]) {
            const c = resolveOverflowTokenCounter({ modelId })
            assert.equal(c.kind, "o200k", `${modelId} → o200k`)
            assert.equal(c.count(txt), o200kEncode(txt).length, `${modelId} counts with o200k`)
        }
        // Negative controls: cl100k-era GPT ids and genuinely unknown families must NOT be captured
        // by the widened class — otherwise the assertion above would pass for the wrong reason.
        for (const modelId of ["gpt-3.5-turbo", "gpt-4", "kimi-k2.5", "mystery-x"]) {
            assert.equal(
                resolveOverflowTokenCounter({ modelId }).kind,
                "bytelen",
                `${modelId} stays on the fallback`,
            )
        }
    })

    it("T4: an ABSENT model (undefined / empty) → shared Claude-2, pre-§8 parity", () => {
        for (const modelId of [undefined, "", "   "]) {
            const c = resolveOverflowTokenCounter({ modelId })
            assert.equal(c.kind, "claude2")
            const txt = tabular(15)
            assert.equal(
                c.count(txt),
                countTokens(txt),
                "absent model keeps the shared Claude-2 count",
            )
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
        assert.ok(
            gpt > claude2,
            `o200k(${gpt}) should exceed Claude-2(${claude2}) for tabular content`,
        )
    })

    // M1 (safety hardening) — an invalid loaded factor is normalized at the resolver boundary; it
    // can NEVER reach the projection/recovery arithmetic (no under-projection, no NaN/Infinity).
    it("M1: an invalid anthropicTokenFactor is normalized to 1.35 (cannot reach projection arithmetic)", () => {
        const txt = tabular(10)
        const expected = Math.ceil(countTokens(txt) * DEFAULT_ANTHROPIC_TOKEN_FACTOR)
        for (const bad of [
            0.5,
            0,
            5,
            -1,
            NaN,
            Infinity,
            -Infinity,
            "big" as any,
            null as any,
            undefined as any,
        ]) {
            const c = resolveOverflowTokenCounter({
                modelId: "claude-opus-4-1",
                anthropicTokenFactor: bad,
            })
            assert.equal(
                c.kind,
                `claude2x${DEFAULT_ANTHROPIC_TOKEN_FACTOR}`,
                `${String(bad)} → falls back to 1.35`,
            )
            const n = c.count(txt)
            const nb = c.countBatch([txt, txt])
            assert.ok(
                Number.isFinite(n) && Number.isFinite(nb),
                `${String(bad)} → finite (no NaN/Infinity)`,
            )
            assert.equal(n, expected, "Claude counter stays over-projecting at the 1.35 default")
        }
        // a VALID factor in [1,4] is still honored (normalization does not clobber good values)
        const good = resolveOverflowTokenCounter({
            modelId: "claude-opus-4-1",
            anthropicTokenFactor: 2,
        })
        assert.equal(good.kind, "claude2x2")
        assert.equal(good.count(txt), Math.ceil(countTokens(txt) * 2))
    })
})

// ============================================================================
// §2.5 — reasoningCarry projection component (C3, additional 1/2)
// ============================================================================
describe("§2.5 reasoningCarry projection component", () => {
    // minimal 2-message set: anchor (output>0, no parts) → postReadingGrowth ~ 0, so the projection
    // is base + carry + FUTURE_ICM_INJECTION(3000) + messageIdTags(2*10) = base + carry + 3020.
    const minimalMsgs = () => [
        userMessage(),
        assistant("A1", 200, { input: 39_000, output: 1_000 }),
    ]

    it("reasoningCarry appears as its own component, summed EXACTLY ONCE", () => {
        const state = makeOverflowState(44_000, 50_000)
        state.contextAwareness.overflowReasoningCarry = 20_000
        const p = projectOverflow(
            state,
            makeConfig({ compactionAuto: false }),
            minimalMsgs(),
            new Set<string>(),
        )
        assert.ok(p)
        assert.equal(p!.components.reasoningCarry, 20_000)
        // projected includes reasoningCarry exactly once
        const sum =
            p!.components.baseTokens +
            p!.components.reasoningCarry +
            p!.components.postReadingGrowth +
            p!.components.imageMediaTokens +
            p!.components.providerToolOverhead +
            p!.components.futureIcmInjection +
            p!.components.messageIdTags
        assert.equal(p!.projected, sum)
    })

    it("additional-1: reasoning=0 control → component 0, projection byte-identical except the zero field", () => {
        const cfg = makeConfig({ compactionAuto: false })
        const zero = makeOverflowState(44_000, 50_000)
        zero.contextAwareness.overflowReasoningCarry = 0
        const p0 = projectOverflow(zero, cfg, minimalMsgs(), new Set<string>())
        assert.ok(p0)
        assert.equal(p0!.components.reasoningCarry, 0)
        // with carry 0, projected equals the sum of the OTHER components (no phantom reasoning).
        const others =
            p0!.components.baseTokens +
            p0!.components.postReadingGrowth +
            p0!.components.imageMediaTokens +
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
        const pa = projectOverflow(a, cfg, minimalMsgs(), new Set<string>())!
        const pb = projectOverflow(b, cfg, minimalMsgs(), new Set<string>())!
        assert.equal(
            pb.projected - pa.projected,
            13_337,
            "delta is exactly tokens.reasoning, not a text estimate",
        )
    })

    it("C3: D below trigger but D+R above → the carry crosses the overflow trigger", () => {
        const cfg = makeConfig({ compactionAuto: false })
        // boundary 50k, safetyMargin 2k → trigger 48k. base 44k + 3020 = 47,020 (< trigger).
        const noReason = makeOverflowState(44_000, 50_000)
        noReason.contextAwareness.overflowReasoningCarry = 0
        const pNo = projectOverflow(noReason, cfg, minimalMsgs(), new Set<string>())!
        assert.ok(pNo.projected < pNo.triggerThreshold, "D alone stays below the trigger")

        const withReason = makeOverflowState(44_000, 50_000)
        withReason.contextAwareness.overflowReasoningCarry = 20_000
        const pYes = projectOverflow(withReason, cfg, minimalMsgs(), new Set<string>())!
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
        const msgs = [
            userMessage(),
            assistant("A1", 200, { input: 40_000, output: 1_000, reasoning: 12_000 }),
        ]
        updateContextUsage(state, cfg(), noopLogger, msgs, new Set<string>(), false)
        // D = 40000 + 1000 + 0 + 0 = 41000 (reasoning NOT added — TUI/threshold parity, C1)
        assert.equal(
            state.contextAwareness.lastTokenCount,
            41_000,
            "lastTokenCount excludes reasoning (D)",
        )
        assert.equal(state.contextAwareness.lastTokenCountProvenance, "measured")
        assert.equal(
            state.contextAwareness.overflowReasoningCarry,
            12_000,
            "carry = scan message reasoning",
        )
    })

    it("additional-1: reasoning=0 → carry 0 (non-reasoning model no-op)", () => {
        const state = makeState(0, 1_000_000)
        state.contextAwareness.lastTokenCount = null
        updateContextUsage(
            state,
            cfg(),
            noopLogger,
            [userMessage(), assistant("A1", 200, { input: 30_000, output: 500 })],
            new Set<string>(),
            false,
        )
        assert.equal(state.contextAwareness.overflowReasoningCarry, 0)
        assert.equal(state.contextAwareness.lastTokenCount, 30_500)
    })

    it("C7 HOLD: carry = R_prev + R_anchor (exactly once), looked up by baseline anchor id", () => {
        const state = armed(770_000, "A2", 1_000, 5_000) // R_prev = 5000
        // scan resurfaces the anchor A2 (its own reasoning = R_anchor = 3000) → HOLD
        updateContextUsage(
            state,
            cfg(),
            noopLogger,
            [assistant("A2", 1_000, { input: 924_000, output: 1_000, reasoning: 3_000 })],
            new Set<string>(),
            false,
        )
        assert.ok(state.contextAwareness.postManagementBaseline?.active, "held")
        assert.equal(
            state.contextAwareness.overflowReasoningCarry,
            8_000,
            "R_prev(5000) + R_anchor(3000)",
        )
    })

    it("C7 RELEASE: a strictly-post-anchor reading resets the carry to THAT message's reasoning", () => {
        const state = armed(770_000, "A2", 1_000, 5_000)
        const msgs = [
            assistant("A2", 1_000, { input: 924_000, output: 1_000, reasoning: 3_000 }),
            assistant("B1", 2_000, { input: 700_000, output: 1_000, reasoning: 7_000 }),
        ]
        updateContextUsage(state, cfg(), noopLogger, msgs, new Set<string>(), false)
        assert.equal(state.contextAwareness.postManagementBaseline, null, "baseline released")
        assert.equal(
            state.contextAwareness.overflowReasoningCarry,
            7_000,
            "carry = released message reasoning",
        )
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
            new Set<string>(),
            true, // turn boundary, still holding → R2 reconcile
        )
        const b = state.contextAwareness.postManagementBaseline
        assert.ok(b?.active, "still held after R2")
        assert.equal(b!.anchorMessageId, "A2", "anchor id retained")
        assert.equal(b!.overflowReasoningCarry, 5_000, "baseline carry (R_prev) unchanged by R2")
        assert.equal(
            state.contextAwareness.overflowReasoningCarry,
            8_000,
            "live carry = R_prev + R_anchor",
        )
    })

    it("C4 / additional-7: a reasoning-only step (output=0, reasoning>0) is SELECTED by the widened scan", () => {
        const state = makeState(0, 1_000_000)
        state.contextAwareness.lastTokenCount = null
        // output = outputTokens - reasoning = 0; reasoning > 0
        const msgs = [
            userMessage(),
            assistant("A1", 200, { input: 50_000, output: 0, reasoning: 9_000 }),
        ]
        updateContextUsage(state, cfg(), noopLogger, msgs, new Set<string>(), false)
        assert.equal(
            state.contextAwareness.lastTokenCount,
            50_000,
            "D = input + 0 (reasoning-only step still read)",
        )
        assert.equal(
            state.contextAwareness.overflowReasoningCarry,
            9_000,
            "reasoning-only carry captured",
        )
    })

    it("C2 / C4 accumulation: only D deltas accumulate (reasoning excluded from the cadence)", () => {
        const state = makeState(0, 1_000_000)
        state.contextAwareness.lastTokenCount = 40_000
        state.accumulationCounter = 0
        state.accumulationAnchor = 40_000
        // next reading D = 45000 (+5000), reasoning 30000 must NOT inflate the delta
        updateContextUsage(
            state,
            cfg(),
            noopLogger,
            [
                userMessage(),
                assistant("A1", 200, { input: 44_000, output: 1_000, reasoning: 30_000 }),
            ],
            new Set<string>(),
            false,
        )
        assert.equal(state.contextAwareness.lastTokenCount, 45_000)
        assert.equal(state.accumulationCounter, 5_000, "delta is the D change (5000), not D+R")
    })
})

// ============================================================================
// §2.7 — preflightOverflowAccounting (contextAwareness.enabled = false) — additional-4
// ============================================================================
// RETIRED (v1-only): describe "2.7 preflightOverflowAccounting carry (overflow-only mode)", 2
// cases ("additional-4: populates the carry from reasoning even when context-awareness is
// disabled", "additional-7: reasoning-only step selected in the overflow-only preflight too").
// v1's overflow-only binder, `preflightOverflowAccounting`, left the 3.x line (necessity recheck
// N2). 3.x has one binder: `host/v2/accounting.ts` runs `updateContextUsage` with
// `contextAwareness.enabled` forced true (phase policy deferred), so an awareness-off session takes
// the enrolled binder, whose cases stay. Awareness-off through the native floor is
// compared with pinned v1 in host-v2-fu1o-awareness-off (fu1 F2). Canonical v1 keeps these cases.
// The enrolled binder's reasoning carry is the 2.1-2.6 cases above.

// ============================================================================
// §2.4 / R47 — replace the H-only inclusive-writeback assumption, keep M's
// disjoint reasoning, exactly-once reprojection and genuine recovery duties.
// ============================================================================
describe("§2.4 overflow keeps reasoning disjoint from ordinary D", () => {
    it("additional-6: real accepted floor and reprojection count missing reasoning exactly once, without inclusive-D writeback", async (t) => {
        const h = await createOverflowFixture()
        try {
            await h.prepare("msg_reasoning")
            await h.complete("msg_reasoning", undefined, [
                { type: "reasoning", text: "", native: { reasoningEncryptedContent: "fixture-encrypted-reasoning" } },
                v2Tool("call-read", "overflow output ".repeat(8_000), "grep"),
            ], { tokens: v2Usage(40_000, 6_000) })
            h.window(50_000)
            const before = await h.prepare("msg_reasoning_floor")
            const frame = h.services.accounting.getFrame(h.sid)!
            assert.equal(before.projection.overTrigger, true)
            assert.equal(h.state().contextAwareness.lastTokenCount, 40_000, "ordinary D excludes R")
            assert.ok(before.request.messages.some((message) => message.content.some((part) =>
                part.type === "reasoning" && part.providerMetadata?.openai?.reasoningEncryptedContent === "fixture-encrypted-reasoning")),
                "the actual pinned converter replays the source row's native encrypted reasoning")
            assert.equal(frame.projection!.components.reasoningCarry, 6_000)
            assert.equal(h.services.floorFacts(h.sid), undefined, "no acceptance proof before the floor")
            await h.floor(before)
            const after = await h.prepare("msg_reasoning_floor")
            const proof = h.services.floorFacts(h.sid)!
            assert.ok(proof?.recordIDs.length, "own-ID/author/delta proof, not prepared.floor")
            const records = h.core.drive.snapshot().entries.filter((entry) => proof.recordIDs.includes(entry.record.id))
            assert.ok(records.some((entry) => entry.record.kind === "replace" &&
                entry.record.target.messageID === "msg_reasoning" && entry.record.target.callID === "call-read"))
            const carried = h.services.accounting.getFrame(h.sid)!
            const repeated = await h.prepare("msg_reasoning_floor", 1)
            t.diagnostic(JSON.stringify({ before: before.projection.figure, after: after.projection.figure,
                D: h.state().contextAwareness.lastTokenCount, carry: carried.projection!.components.reasoningCarry,
                repeated: repeated.projection.figure, components: carried.projection!.components,
                baseline: h.state().contextAwareness.postManagementBaseline, reading: carried.reading,
                proof: proof.recordIDs }))
            assert.equal(after.projection.figure, Object.values(carried.projection!.components).reduce((sum, n) => sum + n, 0))
            assert.equal(carried.projection!.components.futureIcmInjection, 0, "R70: actual presentation, no v1 stand-in")
            assert.equal(carried.projection!.components.messageIdTags, 0)
            assert.equal(repeated.projection.figure, after.projection.figure, "no second reasoning charge on retry")
            assert.ok(Number.isFinite(repeated.projection.figure))
            assert.equal(carried.projection!.components.reasoningCarry, 6_000, "the same missing R is not added twice by HOLD")
        } finally { await h.close() }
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
        const pGpt = projectOverflow(gpt, cfg, tabularMsgs("gpt-5.6"), new Set<string>())!
        const pC2 = projectOverflow(claude2, cfg, tabularMsgs(undefined), new Set<string>())!
        assert.ok(
            pGpt.components.postReadingGrowth > pC2.components.postReadingGrowth,
            `o200k growth (${pGpt.components.postReadingGrowth}) > Claude-2 (${pC2.components.postReadingGrowth})`,
        )
    })

    it("T2: actual projection, withholding metadata and accepted recovery share the selected o200k currency", async (t) => {
        const output = tabular(500)
        const h = await createOverflowFixture()
        try {
            await h.prepare("msg_tabular")
            await h.complete("msg_tabular", 44_000, [v2Tool("call-read", output, "grep")])
            h.window(50_000)
            const before = await h.prepare("msg_tabular_floor")
            const frame = h.services.accounting.getFrame(h.sid)!
            assert.equal(before.projection.overTrigger, true)
            assert.equal(frame.counter.kind, O200K_BODY_COUNTER_DESCRIPTOR.profileId)
            const address = frame.view.addresses.get("msg_tabular#0")!
            assert.equal(address.addressable, true)
            assert.equal(frame.canWithhold("msg_tabular#0"), true)
            const original = frame.view.messages.flatMap((message) => message.parts)
                .find((part: any) => part.type === "tool" && part.callID === "call-read") as any
            const suffix = original.state.metadata.icmFloorSuffix
            assert.ok(suffix.length > 0, "the actual Core label participates in before/after pricing")
            assert.equal(frame.view.anchorIndex, frame.view.messages.length - 1, "no unrelated suffix growth in this witness")
            assert.deepEqual(original.state.input, { path: "evidence.ts" })
            assert.equal(original.state.output, output + suffix)
            const outputTokens = o200kEncode(output).length
            const notice = buildOverflowReplacementNotice("call-read", {
                tool: "grep", tier: "rerun-safe", estimatedTokens: outputTokens,
            })
            const input = JSON.stringify({ path: "evidence.ts" })
            const joinedBefore = [input, output + suffix].join(" ")
            const joinedAfter = [input, notice + suffix].join(" ")
            const netSaved = o200kEncode(joinedBefore).length - o200kEncode(joinedAfter).length
            assert.notEqual(netSaved, o200kEncode(output + suffix).length - o200kEncode(notice + suffix).length,
                "this seam distinguishes whole-tool valuation from field-local subtraction")
            // R58/R70: P is independently re-projected, not the v1 writer's scalar
            // projectedBefore - netSaved. Joined batch seams need not be additive.
            // This source row has one final-step tool, a 44K reading, no missing R,
            // and no later rows: price the labelled result once and the input its 1-token output cannot hold (CP-ctx-094 C-1),
            // with the retained 4/message and 65/tool framing, no header/stand-ins.
            // CP-ctx-094 C-1: before recovery the base is the 44K reading itself and the call is on its own row, so its
            // input is inside that reading's output as far as the output (1 token in this fixture) holds it; the rest is
            // charged back. After the recovery's commit the base is a net figure and the whole input keeps its charge.
            // netSaved above still prices the whole part.
            const uncovered = Math.max(0, o200kEncode(input).length - 1)
            const expectedBefore = 44_000 + o200kEncode(output + suffix).length + uncovered + 4 + 65
            const expectedAfter = 44_000 + o200kEncode([input, notice + suffix].join(" ")).length + 4 + 65
            assert.equal(before.projection.figure, expectedBefore, "the source-derived joined-counter expectation matches before recovery")
            await h.floor(before)
            const after = await h.prepare("msg_tabular_floor")
            const proof = h.services.floorFacts(h.sid)!
            assert.ok(proof?.recordIDs.length, "actual acceptance requires ICM's own record proof")
            const entries = h.core.drive.snapshot().entries.filter((entry) => proof.recordIDs.includes(entry.record.id))
            const withheld = entries.filter((entry) => (entry.record.meta as any)?.kind === "withholding")
            assert.equal(withheld.length, 1, "the fixture has exactly one eligible output")
            const record = withheld[0].record
            assert.equal(record.kind, "replace")
            if (record.kind !== "replace") throw new Error("expected the genuine withholding record")
            assert.deepEqual(record.target, { messageID: "msg_tabular", callID: "call-read" })
            assert.equal(record.value, notice)
            assert.equal((record.meta as any).withheldTokens, outputTokens)
            assert.equal((record.meta as any).counter, frame.counter.kind)
            const commit = h.core.drive.snapshot().commits.find((commit) => commit.revision === proof.revisions[0])!
            const delta = decodeAccountingDelta(commit.delta, frame.counter.kind)!
            assert.equal(delta.total, netSaved, "actual label-bearing recovery uses P's counter on both sides")
            const mixedSaved = countTokens(joinedBefore) - countTokens(joinedAfter)
            t.diagnostic(JSON.stringify({ before: before.projection.figure, after: after.projection.figure,
                counter: frame.counter.kind, outputTokens, netSaved, mixedSaved, expectedBefore, expectedAfter, delta,
                beforeComponents: frame.projection!.components,
                afterComponents: h.services.accounting.getFrame(h.sid)!.projection!.components,
                baseline: h.state().contextAwareness.postManagementBaseline, normalization: commit.normalized }))
            assert.notEqual(mixedSaved, netSaved, "a Claude-2 recovery amount is not interchangeable with P")
            assert.notEqual(before.projection.figure - mixedSaved, after.projection.figure,
                "mixed-currency relief predicts the wrong remaining projection")
            assert.equal(after.projection.figure, expectedAfter,
                "the authoritative second projection prices the same input + actual labelled notice exactly once")
        } finally { await h.close() }
    })

    it("T5 kernel-only: varying the overflow resolver leaves this fixed legacy ordinary epoch's shared surfaces unchanged", () => {
        // Identical content + tokens; only the user-message MODEL differs → only the overflow
        // resolver changes in THIS unqualified direct fixture. No registry preparation or
        // corroborated model/API observation takes place. A real v2 ordinary BODY profile
        // can differ by model; this is not a blanket cross-model D/cache equality claim.
        const build = (modelID?: string) => {
            const state = makeState(0, 1_000_000)
            state.contextAwareness.lastTokenCount = 40_000
            state.accumulationCounter = 0
            state.accumulationAnchor = 40_000
            state.currentStep = 10 // past stepProtection (4) so syncToolCache actually caches call-x
            const msgs = [
                userMessage("u1", modelID),
                assistant("a1", 200, { input: 44_000, output: 1_000, reasoning: 12_000 }, [
                    toolPart("call-x", "read", tabular(100)),
                ]),
            ]
            updateContextUsage(state, makeConfig(), noopLogger, msgs, new Set<string>(), false)
            syncToolCache(state, makeConfig(), noopLogger, msgs, new Set<string>())
            // Cost fix D2b: the amount is valued on demand (promote's size), through the shared rule.
            const active = buildManagementActiveView(state, msgs, [...state.toolParameters.keys()])
            const decision = resolveInformationalBasis(state)
            for (const [callID, entry] of state.toolParameters) refreshToolEntryAmount(entry, decision, active.get(callID))
            return { state, msgs }
        }
        const gpt = build("gpt-5.6")
        const claude = build("claude-opus-4-1")
        const unknown = build("mystery-model-x")

        for (const other of [claude, unknown]) {
            assert.equal(
                gpt.state.contextAwareness.lastTokenCount,
                other.state.contextAwareness.lastTokenCount,
                "D identical",
            )
            assert.equal(
                gpt.state.contextAwareness.lastUsagePct,
                other.state.contextAwareness.lastUsagePct,
                "displayPct identical",
            )
            assert.equal(
                gpt.state.accumulationCounter,
                other.state.accumulationCounter,
                "accumulation identical",
            )
            assert.equal(
                gpt.state.toolParameters.get("call-x")?.tokenCount,
                other.state.toolParameters.get("call-x")?.tokenCount,
                "toolParameters.tokenCount (shared Claude-2) identical",
            )
        }
        // The toolParameters cache is genuinely populated (not a vacuous undefined===undefined).
        assert.equal(typeof gpt.state.toolParameters.get("call-x")?.tokenCount, "number")

        // ...while the overflow projection growth IS counter-sensitive (o200k ≠ claude2×1.35 ≠ bytelen).
        const cfg = makeConfig({ compactionAuto: false })
        const g = projectOverflow(gpt.state, cfg, gpt.msgs, new Set<string>())!.components
            .postReadingGrowth
        const c = projectOverflow(claude.state, cfg, claude.msgs, new Set<string>())!.components
            .postReadingGrowth
        const u = projectOverflow(unknown.state, cfg, unknown.msgs, new Set<string>())!.components
            .postReadingGrowth
        assert.ok(
            g !== c && g !== u && c !== u,
            `overflow growth differs by counter: o200k=${g} claudeFactor=${c} bytelen=${u}`,
        )
    })

    it("T5 v2 producer: selected ordinary BODY profile governs D/cadence; independently published N/P includes reasoning", async () => {
        const h = await createOverflowFixture()
        try {
            await h.prepare("msg_shared")
            const counterBefore = h.state().accumulationCounter
            await h.complete("msg_shared", undefined, [
                { type: "reasoning", text: "", native: { reasoningEncryptedContent: "fixture-shared-reasoning" } },
                v2Tool("call-shared", tabular(100), "grep"),
            ],
                { tokens: v2Usage(45_000, 12_000) })
            const prepared = await h.prepare("msg_shared_next")
            const state = h.state(), frame = h.services.accounting.getFrame(h.sid)!
            assert.equal(activeOrdinaryCounter(state).profileId, O200K_BODY_COUNTER_DESCRIPTOR.profileId)
            assert.equal(activeOrdinaryCounter(state).count(tabular(100)), o200kEncode(tabular(100)).length)
            assert.equal(state.contextAwareness.lastTokenCount, 45_000, "D is the reasoning-exclusive provider reading")
            assert.equal(state.accumulationCounter - counterBefore, 5_000, "cadence adds only the D delta, not 12K reasoning")
            assert.equal(frame.projection!.components.reasoningCarry, 12_000)
            assert.equal(state.nextRequestEstimate!.count, prepared.projection.figure)
            assert.ok(prepared.projection.figure > 45_000 + 12_000, "current N/P also prices actual post-reading bodies")
        } finally { await h.close() }
    })

    it("T7: standalone resolution, both M2a kernel uses and actual floor metadata select one counter", async () => {
        const h = await createOverflowFixture()
        try {
            await h.prepare("msg_counter")
            await h.complete("msg_counter", 40_000, [v2Tool("call-counter", tabular(400), "grep")])
            h.window(45_000)
            const before = await h.prepare("msg_counter_floor")
            const frame = h.services.accounting.getFrame(h.sid)!
            assert.equal(frame.counter.kind, O200K_BODY_COUNTER_DESCRIPTOR.profileId)
            assert.equal(resolveStepOverflowCounter(h.state(), h.config, frame.view.messages).kind, frame.counter.kind)
            // Counter-resolution property only: no invented transaction/base overlays.
            // R70 removes stand-ins; M2a separately owns actual template-change charges.
            const options = { actualPresentation: true, anchorIndex: frame.view.anchorIndex }
            const standalone = projectOverflow(h.state(), h.config, frame.view.messages, new Set(), undefined, options)!
            const explicit = projectOverflow(h.state(), h.config, frame.view.messages, new Set(), frame.counter, options)!
            assert.equal(standalone.projected, explicit.projected)
            assert.equal(await h.services.accounting.policyFigure(h.sid, before.request as any), before.projection.figure,
                "R58: policy and transport agree over this SAME canonical request")
            assert.equal(before.projection.overTrigger, true)
            await h.floor(before)
            await h.prepare("msg_counter_floor")
            const proof = h.services.floorFacts(h.sid)!
            assert.ok(proof?.recordIDs.length)
            const entries = h.core.drive.snapshot().entries.filter((entry) => proof.recordIDs.includes(entry.record.id))
            const withheld = entries.filter((entry) => (entry.record.meta as any)?.kind === "withholding")
            assert.equal(withheld.length, 1)
            assert.equal((withheld[0].record.meta as any).counter, frame.counter.kind,
                "actual floor recovery shares the projection's bound counter")
        } finally { await h.close() }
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

// ============================================================================
// S2 audit-hardening: carry accumulation, reasoning-only anchors, staged queue,
// reach-floor provider differential, encode-throw fallback
// ============================================================================
describe("carry accumulation across re-arm / zero-carry baseline (C8, Test 11)", () => {
    const cfg = () => makeConfig()

    it("C8: repeated management before RELEASE accumulates the carry (arm₂ = R_prev + R_anchor₁)", () => {
        const state = makeState(760_000, 1_000_000)
        state.contextAwareness.overflowReasoningCarry = 5_000 // R_prev
        const msgs = [
            userMessage(),
            assistant("A1", 1_000, { input: 758_000, output: 1_000, reasoning: 3_000 }),
        ] // R_anchor₁ = 3000
        // arm₁ captures R_prev
        armPostManagementBaseline(state, msgs as any, 758_000, 76)
        assert.equal(
            state.contextAwareness.postManagementBaseline!.overflowReasoningCarry,
            5_000,
            "arm₁ carry = R_prev",
        )
        // a HOLD step accumulates R_prev + R_anchor₁ onto the live carry
        updateContextUsage(state, cfg(), noopLogger, msgs, new Set<string>(), false)
        assert.equal(
            state.contextAwareness.overflowReasoningCarry,
            8_000,
            "HOLD → R_prev + R_anchor₁",
        )
        // arm₂ (repeat management before release) COPIES the already-accumulated carry
        armPostManagementBaseline(state, msgs as any, 700_000, 70)
        assert.equal(
            state.contextAwareness.postManagementBaseline!.overflowReasoningCarry,
            8_000,
            "arm₂ carry = R_prev + R_anchor₁ — reasoning cannot fall out across a re-arm",
        )
    })

    it("Test 11: a zero-carry baseline → arm→HOLD adds only anchor reasoning (no NaN), projection finite", () => {
        const state = makeState(760_000, 1_000_000)
        // M's valid zero-carry arm/HOLD kernel. R47 retires only H's claim that
        // a request writer MUST produce this zero; actual floor carry is tested above.
        state.contextAwareness.overflowReasoningCarry = 0
        const msgs = [
            userMessage(),
            assistant("A1", 1_000, { input: 758_000, output: 1_000, reasoning: 4_000 }),
        ]
        // a management tool arms a baseline BEFORE another genuine API reading
        armPostManagementBaseline(state, msgs as any, 758_000, 76)
        assert.equal(
            state.contextAwareness.postManagementBaseline!.overflowReasoningCarry,
            0,
            "arm captured the zero carry",
        )
        // next-step HOLD reads baseline.overflowReasoningCarry (=0) → 0 + R_anchor, no NaN
        updateContextUsage(state, cfg(), noopLogger, msgs, new Set<string>(), false)
        assert.equal(state.contextAwareness.overflowReasoningCarry, 4_000, "0 + R_anchor")
        assert.ok(Number.isFinite(state.contextAwareness.overflowReasoningCarry))
        const p = projectOverflow(state, makeConfig({ compactionAuto: false }), msgs, new Set<string>())
        assert.ok(p && Number.isFinite(p.projected), "projection stays finite")
    })

    it("Test 11b: HOLD tolerates a baseline whose carry is undefined (?? 0 guard, no NaN)", () => {
        const state = armed(770_000, "A1", 1_000, 0)
        ;(state.contextAwareness.postManagementBaseline as any).overflowReasoningCarry = undefined // legacy/unpopulated
        updateContextUsage(
            state,
            cfg(),
            noopLogger,
            [assistant("A1", 1_000, { input: 924_000, output: 1_000, reasoning: 6_000 })],
            new Set<string>(),
            false,
        )
        assert.equal(
            state.contextAwareness.overflowReasoningCarry,
            6_000,
            "(undefined ?? 0) + R_anchor = 6000",
        )
    })
})

describe("reasoning-only step as MANAGEMENT ANCHOR (Tests 12–14)", () => {
    const cfg = () => makeConfig()

    it("Test 12: a reasoning-only management anchor HOLDs with carry = baseline.carry + anchor reasoning", () => {
        const state = armed(770_000, "RA", 1_000, 5_000) // R_prev = 5000, anchor = reasoning-only "RA"
        const msgs = [assistant("RA", 1_000, { input: 800_000, output: 0, reasoning: 4_000 })] // output=0, reasoning>0
        updateContextUsage(state, cfg(), noopLogger, msgs, new Set<string>(), false)
        assert.ok(
            state.contextAwareness.postManagementBaseline?.active,
            "held on the reasoning-only anchor",
        )
        assert.equal(
            state.contextAwareness.overflowReasoningCarry,
            9_000,
            "R_prev(5000) + R_anchor(4000) via the widened scan",
        )
    })

    it("Test 13: RELEASE after a strictly-post-anchor reasoning-only step resets carry to that message's reasoning", () => {
        const state = armed(770_000, "RA", 1_000, 5_000)
        const msgs = [
            assistant("RA", 1_000, { input: 800_000, output: 0, reasoning: 4_000 }), // reasoning-only anchor
            assistant("RB", 2_000, { input: 810_000, output: 0, reasoning: 7_000 }), // strictly-post-anchor reasoning-only
        ]
        updateContextUsage(state, cfg(), noopLogger, msgs, new Set<string>(), false)
        assert.equal(state.contextAwareness.postManagementBaseline, null, "released")
        assert.equal(
            state.contextAwareness.overflowReasoningCarry,
            7_000,
            "carry = released reasoning-only message reasoning",
        )
    })

    it("Test 14: staged-queue preAnchorDelta aligns with the widened predicate at a reasoning-only anchor", () => {
        const state = makeOverflowState(48_000, 50_000)
        const msgs = [
            userMessage(), // 0
            assistant("a-read", 100, { input: 10, output: 5 }, [
                toolPart("call-old", "read", "some output"),
            ]), // 1: pre-anchor read
            assistant("a-anchor", 200, { input: 47_000, output: 0, reasoning: 5_000 }), // 2: reasoning-only ANCHOR (output=0)
        ]
        // The widened scan selects the reasoning-only step as the shared anchor (index 2), NOT the
        // earlier output>0 read — so the queue's pre/post split uses the same anchor as the projection.
        assert.equal(
            findLastTokenizedAssistantIndex(msgs as any),
            2,
            "widened scan picks the reasoning-only anchor",
        )
        stageOperation(state, {
            tool: "prune",
            callIDs: ["call-old"],
            plannedDelta: 3_000,
            origins: new Map(),
        })
        const applied = applyStagedQueue(state, msgs as any, noopLogger)
        assert.equal(
            applied.preAnchorDelta,
            3_000,
            "the pre-anchor read op is classified preAnchor against the reasoning-only anchor",
        )
        assert.equal(applied.postAnchorDelta, 0)
    })
})

describe("§8 provider-differential reach floor + encode-throw fallback", () => {
    // reachBackstopPct 0.3 × contextWindow 50k = 15k budget. A tab(1200) text filler is 17,999
    // o200k tokens (≥ budget → floor stops AT the filler, the older read is OUT of reach) but only
    // 11,999 Claude-2 tokens (< budget → the floor reaches PAST it to the older read).
    const reachCfg = () =>
        makeConfig({
            overflowProtection: {
                enabled: true,
                safetyMargin: 2_000,
                operationalRoom: 4_000,
                deprioritizeBelowTokens: 100,
                maxWithheldOutputs: 16,
                reRunSafeTools: ["read", "grep", "glob", "list"],
                excludedTools: [],
                reachBackstopPct: 0.3,
            },
        })

    const reachMsgs = (modelID?: string) => [
        userMessage("u1", modelID),
        assistant("a-oldread", 100, { input: 10, output: 5 }, [
            toolPart("call-old-read", "read", tabular(400)),
        ]),
        assistant("a-filler", 200, { input: 10, output: 5 }, [
            { type: "text", text: tabular(1200) },
        ]),
        assistant("a-anchor", 300, { input: 47_000, output: 1_000 }),
    ]

    it("o200k shifts the reach floor vs Claude-2 (older read reachable under Claude-2, out of reach under o200k); tier logic preserved", () => {
        // R47 retains the reach/candidate kernel directly, not a replacement request writer.
        // ABSENT model → Claude-2; a present unknown model still means bytelen.
        const claudeState = makeOverflowState(48_000, 50_000)
        const claudeMsgs = reachMsgs(undefined)
        const candidates = (state: any, messages: any[], modelID?: string) => collectCandidates(
            state, reachCfg(), messages, new Set<string>(),
            () => buildManagementActiveView(state, messages, ["call-old-read"]),
            () => classifyAsyncCallbacks(messages), resolveOverflowTokenCounter({ modelId: modelID }),
        )
        const claudeProjection = projectOverflow(claudeState, reachCfg(), claudeMsgs, new Set())!
        assert.ok(claudeProjection.projected > 48_000)
        const claudeCandidates = candidates(claudeState, claudeMsgs)
        assert.equal(claudeCandidates.length, 1, "positive candidate population, not an empty selector")
        const older = claudeCandidates[0]
        assert.equal(older.kind, "tool-output")
        if (older.kind !== "tool-output") throw new Error("expected the genuine older tool output")
        assert.equal(older.callID, "call-old-read", "Claude-2 reach floor reaches the older read")
        assert.equal(
            older.tier,
            "rerun-safe",
            "tier classification unchanged",
        )
        assert.deepEqual(selectCandidates(claudeCandidates,
            claudeProjection.projected - claudeProjection.recoveryTarget,
            reachCfg().contextAwareness.overflowProtection), [older], "the reachable older read is selected for recovery")

        // GPT → o200k-currency reach is consumed faster → the older read falls OUT of reach.
        const gptState = makeOverflowState(48_000, 50_000)
        const gptMsgs = reachMsgs("gpt-5.6")
        const gptProjection = projectOverflow(gptState, reachCfg(), gptMsgs, new Set())!
        assert.ok(gptProjection.projected > 48_000)
        const gptCandidates = candidates(gptState, gptMsgs, "gpt-5.6")
        assert.deepEqual(gptCandidates, [], "o200k reach floor stops short of the older read")
        assert.deepEqual(selectCandidates(gptCandidates,
            gptProjection.projected - gptProjection.recoveryTarget,
            reachCfg().contextAwareness.overflowProtection), [], "the same older read cannot be selected outside reach")
    })

    /**
     * CP-ctx-058 L5a / EP-C — SUPERSEDED DUTY, inverted deliberately.
     *
     * This asserted that `countO200k` SWALLOWED an encode error and returned `Buffer.byteLength`.
     * The arithmetic was defensible; the label was not. Reporting a byte count under the `o200k`
     * name is the mislabelling EP-11 and §5.4 forbid — "No number from X is reported solely as Y"
     * — and, worse, it hid the failure so completely that nothing downstream could drop the
     * affected candidate or record that anything had gone wrong.
     *
     * The primitive now PROPAGATES, and §5.4's policy receives it path-specifically. This case
     * keeps the same input and asserts the opposite outcome, which is what makes it a real
     * discriminator: restoring the catch turns these `throws` red immediately.
     *
     * ⚠ THE OTHER HALF OF THIS CONTRACT IS NOT HERE. That a propagated error does not abort the
     * request — candidate dropped with zero credit, growth degraded under an explicit label, the
     * floor still running — is asserted against the real producers in
     * `tests/cp058-l5a-projection-transaction.test.ts`. A unit test of the primitive cannot
     * establish it, and must not be read as if it had.
     */
    /**
     * CP-ctx-058 L5a fixes B4 — SUPERSEDED DUTY, and this case is why the audit was owed.
     *
     * L5a removed `countO200k`'s blanket CATCH and this test was written to pin the result: a
     * literal `<|endoftext|>` THREW. That was an improvement on returning bytes under an `o200k`
     * label, and it was still wrong — it pinned a *prohibited* behaviour. The encoder was never
     * the right one. CP A3 requires ordinary and overflow to reuse the corrected primitive, and
     * the ordinary adapter counts that string as the 7 text tokens it is, because conversation
     * bodies legitimately quote marker-shaped strings.
     *
     * So the fix was the ENCODER, not the catch: `countO200k` now delegates to
     * `countO200kBodyLiteral`. Removing a catch around the wrong encoder only made it fail louder.
     */
    it("literal special-token strings count as TEXT on the overflow path (same primitive as ordinary)", () => {
        const gpt = resolveOverflowTokenCounter({ modelId: "gpt-5.6" })
        const special = "<|endoftext|>"
        assert.equal(gpt.count(special), 7, "body text, not a frame marker")
        assert.equal(gpt.countBatch([special]), 7)
        // ⚠ STRUCTURAL-MODE NEGATIVE: `allowedSpecial` would collapse this to ONE id (199999). A
        // test asserting only "does not throw" would pass in that prohibited mode too, so the
        // count itself is what discriminates literal from structural.
        assert.notEqual(gpt.count(special), 1)
        // CONFUSABLE NEGATIVE through the SAME counter: ordinary prose is unaffected.
        assert.ok(gpt.count("ordinary prose counts normally") > 0)
        assert.ok(gpt.countBatch(["ordinary", "prose"]) > 0)
    })
})
