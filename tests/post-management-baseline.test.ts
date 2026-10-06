import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    armPostManagementBaseline,
    estimatePostAnchorGrowth,
    findLastAssistantMessage,
    resolvePostManagementUsage,
    validateRestoredBaseline,
    type ResolvePostManagementInput,
} from "../lib/state/post-management-baseline.js"
import { updateContextUsage } from "../lib/hooks.js"
import {
    createTestSessionState as createRawSessionState,
    establishTestOrdinaryEpoch,
    observeTestReadingRequest,
} from "./ordinary-epoch-fixture.js"
import { handleSweepCommand } from "../lib/commands/sweep.js"
import { getDisplayCeiling } from "../lib/shared-utils.js"
import type { PostManagementBaseline } from "../lib/state/types.js"
import { buildOrdinaryCounterEpoch, LEGACY_STRUCTURE_REVISION } from "../lib/state/ordinary-counter-epoch.js"
import { hostSessionClient } from "./host-session-fixture.js"

const createSessionState = (): any => {
    const state = createRawSessionState()
    state.agentName = "test-agent"
    return state
}

// ================================================================
// Message fixtures (loose `any` — mirrors phase-transitions.test.ts hooks fixtures)
// ================================================================
function assistant(id: string, created: number, tokensOutput = 0): any {
    return {
        info: {
            id,
            role: "assistant",
            time: { created },
            tokens: {
                input: 100,
                output: tokensOutput,
                cache: { read: 0, write: 0 },
                reasoning: 0,
            },
        },
        parts: [],
    }
}

function textMsg(
    id: string,
    role: "assistant" | "user",
    created: number,
    text: string,
    synthetic = false,
): any {
    const part: any = { type: "text", text }
    if (synthetic) part.synthetic = true
    return { info: { id, role, time: { created } }, parts: [part] }
}

const user = (id: string, created: number): any => textMsg(id, "user", created, "hi")

// ================================================================
// resolvePostManagementUsage — the pure decision core (§2.2–§2.4)
// ================================================================
describe("resolvePostManagementUsage", () => {
    // Default: scan resurfaces the anchor (msg_A2 @ 1000) with a stale-HIGH raw reading.
    // The provenance rule must HOLD the baseline (771,257), NOT adopt the stale 925,538.
    const anchorBaseline: PostManagementBaseline = {
        active: true,
        baselineCount: 771_257,
        baselineUsagePct: 77,
        anchorMessageId: "msg_A2",
        anchorCreatedAt: 1000,
        overflowReasoningCarry: 0,
    }

    const defaults: ResolvePostManagementInput = {
        baseline: anchorBaseline,
        scanMsgId: "msg_A2",
        scanMsgCreatedAt: 1000,
        rawReading: 925_538,
        growth: 0,
        isNewTurn: false,
        maxRealMessageCreatedAt: 1000,
    }

    function input(overrides: Partial<ResolvePostManagementInput>): ResolvePostManagementInput {
        return { ...defaults, ...overrides }
    }

    describe("HOLD (provenance, not value)", () => {
        it("scan lands on the anchor — stale suppressed even though raw is HIGHER", () => {
            const r = resolvePostManagementUsage(input({}))
            assert.equal(r.held, true)
            assert.equal(r.released, false)
            assert.equal(r.reconciled, false)
            assert.equal(r.effectiveCount, 771_257, "baseline + growth(0), not the stale 925,538")
            assert.equal(r.newBaseline, anchorBaseline, "baseline retained unchanged")
        })

        it("scan lands on an OLDER message (createdAt < anchor) — held", () => {
            const r = resolvePostManagementUsage(
                input({ scanMsgId: "msg_old", scanMsgCreatedAt: 500, rawReading: 900_000 }),
            )
            assert.equal(r.held, true)
            assert.equal(r.released, false)
            assert.equal(r.effectiveCount, 771_257)
        })

        it("no output>0 message found (scanMsgId null) — nothing genuine to adopt, held", () => {
            const r = resolvePostManagementUsage(
                input({ scanMsgId: null, scanMsgCreatedAt: null, rawReading: null }),
            )
            assert.equal(r.held, true)
            assert.equal(r.released, false)
            assert.equal(r.effectiveCount, 771_257)
        })

        it("effective count = baselineCount + growth while holding", () => {
            const r = resolvePostManagementUsage(input({ growth: 10_000 }))
            assert.equal(r.held, true)
            assert.equal(r.effectiveCount, 781_257)
        })
    })

    describe("RELEASE (R1 — genuine reading always wins)", () => {
        it("strictly-post-anchor reading adopted unconditionally when HIGHER", () => {
            const r = resolvePostManagementUsage(
                input({ scanMsgId: "msg_B1", scanMsgCreatedAt: 2000, rawReading: 940_000 }),
            )
            assert.equal(r.released, true)
            assert.equal(r.held, false)
            assert.equal(r.effectiveCount, 940_000)
            assert.equal(r.newBaseline, null, "baseline cleared on release")
        })

        it("strictly-post-anchor reading adopted unconditionally when LOWER (weak op not masked)", () => {
            const r = resolvePostManagementUsage(
                input({ scanMsgId: "msg_B1", scanMsgCreatedAt: 2000, rawReading: 600_000 }),
            )
            assert.equal(r.released, true)
            assert.equal(r.effectiveCount, 600_000)
            assert.equal(r.newBaseline, null)
        })

        it("release takes precedence over R2 reconcile at a turn boundary", () => {
            const r = resolvePostManagementUsage(
                input({
                    scanMsgId: "msg_B1",
                    scanMsgCreatedAt: 2000,
                    rawReading: 900_000,
                    growth: 10_000,
                    isNewTurn: true,
                    maxRealMessageCreatedAt: 2000,
                }),
            )
            assert.equal(r.released, true)
            assert.equal(r.reconciled, false)
            assert.equal(r.effectiveCount, 900_000)
        })
    })

    describe("R2 turn-end reconciliation", () => {
        it("still holding at a turn boundary rolls the baseline forward (no raw release)", () => {
            const r = resolvePostManagementUsage(
                input({ growth: 10_000, isNewTurn: true, maxRealMessageCreatedAt: 1500 }),
            )
            assert.equal(r.held, true)
            assert.equal(r.released, false)
            assert.equal(r.reconciled, true)
            assert.equal(r.effectiveCount, 781_257)
            assert.ok(r.newBaseline)
            assert.equal(r.newBaseline!.baselineCount, 781_257, "growth folded into baseline")
            assert.equal(
                r.newBaseline!.anchorCreatedAt,
                1500,
                "anchor advanced to max real createdAt",
            )
            assert.equal(r.newBaseline!.anchorMessageId, "msg_A2", "anchorMessageId retained")
        })

        it("does NOT mutate the input baseline (purity)", () => {
            resolvePostManagementUsage(
                input({ growth: 10_000, isNewTurn: true, maxRealMessageCreatedAt: 1500 }),
            )
            assert.equal(anchorBaseline.baselineCount, 771_257, "input baseline unchanged")
            assert.equal(anchorBaseline.anchorCreatedAt, 1000, "input baseline unchanged")
        })
    })

    describe("createdAt-primary hybrid tie-break (DD-1)", () => {
        it("equal createdAt, scan id <= anchor id → HOLD", () => {
            const r = resolvePostManagementUsage(
                input({ scanMsgId: "msg_A1", scanMsgCreatedAt: 1000, rawReading: 930_000 }),
            )
            // "msg_A1" < "msg_A2" lexicographically → at-or-before → HOLD
            assert.equal(r.held, true)
            assert.equal(r.released, false)
        })

        it("equal createdAt, scan id > anchor id → RELEASE", () => {
            const r = resolvePostManagementUsage(
                input({ scanMsgId: "msg_A3", scanMsgCreatedAt: 1000, rawReading: 950_000 }),
            )
            // "msg_A3" > "msg_A2" → strictly after → RELEASE
            assert.equal(r.released, true)
            assert.equal(r.effectiveCount, 950_000)
        })
    })
})

// ================================================================
// armPostManagementBaseline + findLastAssistantMessage (§2.1 / §2.10 / rung 4)
// ================================================================
describe("armPostManagementBaseline", () => {
    it("captures latest assistant id + createdAt (NEVER its tokens), writes estimate, marks persist", () => {
        const state = createSessionState()
        const msgs = [user("msg_u1", 100), assistant("msg_A2", 200, 999_999)]
        armPostManagementBaseline(state, msgs as any, 771_257, 77)

        const b = state.contextAwareness.postManagementBaseline
        assert.ok(b)
        assert.equal(b!.active, true)
        assert.equal(
            b!.baselineCount,
            771_257,
            "baselineCount is the estimate, NOT the message tokens",
        )
        assert.equal(b!.baselineUsagePct, 77)
        assert.equal(b!.anchorMessageId, "msg_A2")
        assert.equal(b!.anchorCreatedAt, 200)
        assert.equal(
            state.contextAwareness.lastTokenCount,
            771_257,
            "immediate post-op estimate preserved",
        )
        assert.equal(state.contextAwareness.lastUsagePct, 77)
        assert.equal(state.persistPending, true)
        assert.equal(state.persistPendingReason, "post-management-baseline")
    })

    it("no assistant message (degradation rung 4) → no baseline, but estimate still written", () => {
        const state = createSessionState()
        armPostManagementBaseline(state, [user("msg_u1", 100)] as any, 500_000, 50)
        assert.equal(state.contextAwareness.postManagementBaseline, null, "no anchor → no baseline")
        assert.equal(
            state.contextAwareness.lastTokenCount,
            500_000,
            "turn-lag estimate still written",
        )
        assert.equal(state.contextAwareness.lastUsagePct, 50)
        assert.equal(state.contextAwareness.lastTokenCountProvenance, "derived")
        assert.equal(
            state.persistPending,
            false,
            "rung 4 does not persist a (nonexistent) baseline",
        )
    })

    it("rung-4 no-anchor path CLEARS a pre-existing stale baseline (Fix 2); estimate still written", () => {
        const state = createSessionState()
        // a stale prior baseline from an earlier management op
        state.contextAwareness.postManagementBaseline = {
            active: true,
            baselineCount: 500_000,
            baselineUsagePct: 50,
            anchorMessageId: "OLD",
            anchorCreatedAt: 100,
            overflowReasoningCarry: 0,
        }
        // new op with NO assistant message to anchor on (rung 4)
        armPostManagementBaseline(state, [user("msg_u1", 200)] as any, 120_000, 12)
        assert.equal(
            state.contextAwareness.postManagementBaseline,
            null,
            "stale prior baseline cleared (its anchor/count predate the new op)",
        )
        assert.equal(state.contextAwareness.lastTokenCount, 120_000, "estimate still written")
        assert.equal(state.contextAwareness.lastUsagePct, 12)
        assert.equal(state.contextAwareness.lastTokenCountProvenance, "derived")
    })

    it("consecutive re-arm replaces the baseline with the new op's estimate + fresh anchor", () => {
        const state = createSessionState()
        armPostManagementBaseline(
            state,
            [user("u1", 100), assistant("msg_A2", 200)] as any,
            771_257,
            77,
        )
        armPostManagementBaseline(
            state,
            [
                user("u1", 100),
                assistant("msg_A2", 200),
                user("u2", 300),
                assistant("msg_A4", 400),
            ] as any,
            650_000,
            65,
        )
        const b = state.contextAwareness.postManagementBaseline
        assert.ok(b)
        assert.equal(b!.baselineCount, 650_000)
        assert.equal(b!.anchorMessageId, "msg_A4")
        assert.equal(b!.anchorCreatedAt, 400)
    })

    // T10 — anchor identity: arms on the LATEST (management-step) assistant, not an earlier one.
    it("T10 anchor identity: arms on the latest assistant (the tool-bearing msg), not an earlier one", () => {
        const state = createSessionState()
        const msgs = [
            user("u1", 100),
            assistant("A_early", 200),
            user("u2", 300),
            assistant("A_late", 400), // the management-step assistant (latest)
        ]
        armPostManagementBaseline(state, msgs as any, 500_000, 50)
        assert.equal(
            state.contextAwareness.postManagementBaseline!.anchorMessageId,
            "A_late",
            "anchor is the latest assistant, not the earlier one",
        )
        assert.equal(state.contextAwareness.postManagementBaseline!.anchorCreatedAt, 400)
    })

    it("findLastAssistantMessage: most recent assistant regardless of tokens; null when none", () => {
        assert.equal(findLastAssistantMessage([user("u1", 100)] as any), null)
        const found = findLastAssistantMessage([
            user("u1", 100),
            assistant("msg_A2", 200, 0),
            user("u2", 300),
        ] as any)
        assert.equal(found?.info.id, "msg_A2", "zero-token assistant still selected")
    })
})

// ================================================================
// estimatePostAnchorGrowth (§2.3)
// ================================================================
describe("estimatePostAnchorGrowth", () => {
    const baseline: PostManagementBaseline = {
        active: true,
        baselineCount: 100_000,
        baselineUsagePct: 50,
        anchorMessageId: "msg_anchor",
        anchorCreatedAt: 1000,
        overflowReasoningCarry: 0,
    }

    it("counts strictly-post-anchor content, excludes at-or-before-anchor", () => {
        const state = createSessionState()
        const pre = textMsg("m_pre", "assistant", 500, "pre-anchor content that must be excluded")
        const post = textMsg("m_post", "assistant", 2000, "brand new post-anchor content")
        const both = estimatePostAnchorGrowth(state, [pre, post] as any, baseline, new Set<string>())
        const postOnly = estimatePostAnchorGrowth(state, [post] as any, baseline, new Set<string>())
        assert.ok(both > 0)
        assert.equal(both, postOnly, "pre-anchor message contributed nothing")
    })

    it("message created exactly at the anchor is excluded (strictly after)", () => {
        const state = createSessionState()
        const atAnchor = textMsg("m_at", "assistant", 1000, "content at the anchor timestamp")
        assert.equal(estimatePostAnchorGrowth(state, [atAnchor] as any, baseline, new Set<string>()), 0)
    })

    it("excludes ICM's OWN injected user messages — by identity, not by syntheticity", () => {
        // CP-040 §4.1. This assertion previously used a HOST-shaped id (`m_syn`) carrying a
        // synthetic part, and read its exclusion as proof that ICM's own messages are excluded.
        // It never exercised that: `m_syn` is not an ICM-generated id, so what it actually pinned
        // was the `allSynthetic` proxy. The real guarantee is exercised here with a genuine
        // `msg_icm_summary` id — the prefix `createSyntheticUserMessage` mints.
        const state = createSessionState()
        const own = textMsg("msg_icm_summary_0123456789abcdef", "user", 2000, "[icm] status", true)
        assert.equal(estimatePostAnchorGrowth(state, [own] as any, baseline, new Set<string>()), 0)
    })

    it("COUNTS a host all-synthetic message as growth — it is real content the request carries", () => {
        // The reversal, stated as an assertion rather than left implicit. An async Task callback
        // or a compaction continuation is host-produced, durably recorded, and genuinely grows
        // the next request. Excluding it understated growth and left the sticky baseline
        // reporting less occupancy than the request actually carried.
        const state = createSessionState()
        const callback = textMsg("m_cb", "user", 2000, "<task_result>child finished</task_result>", true)
        const growth = estimatePostAnchorGrowth(state, [callback] as any, baseline, new Set<string>())
        assert.ok(growth > 0, "host-synthetic content contributes growth")
        // POSITIVE CONTROL: the only difference between this and the test above is the message
        // ID, so the split is ownership rather than anything about the parts.
        const own = textMsg("msg_icm_summary_0123456789abcdef", "user", 2000, "<task_result>child finished</task_result>", true)
        assert.equal(estimatePostAnchorGrowth(state, [own] as any, baseline, new Set<string>()), 0, "same parts, ICM id → excluded")
    })

    it("excludes compacted / managed messages", () => {
        const state = createSessionState()
        const managed = textMsg("m_managed", "assistant", 2000, "content from a managed message")
        // CP-ctx-051: the explicit replay set says "m_managed" is outside the model view.
        assert.equal(
            estimatePostAnchorGrowth(state, [managed] as any, baseline, new Set(["m_managed"])),
            0,
        )
    })

    it("includes text, reasoning, and tool I/O content", () => {
        const state = createSessionState()
        const textOnly = textMsg("m_t", "assistant", 2000, "short")
        const rich: any = {
            info: { id: "m_rt", role: "assistant", time: { created: 2000 } },
            parts: [
                { type: "text", text: "short" },
                {
                    type: "reasoning",
                    text: "a long chain of private reasoning tokens that should be counted",
                },
                {
                    type: "tool",
                    callID: "t1",
                    tool: "read",
                    state: {
                        status: "completed",
                        input: { filePath: "x" },
                        output: "a sizable tool output body that should also count toward growth",
                    },
                },
            ],
        }
        const gText = estimatePostAnchorGrowth(state, [textOnly] as any, baseline, new Set<string>())
        const gRich = estimatePostAnchorGrowth(state, [rich] as any, baseline, new Set<string>())
        assert.ok(gRich > gText, "reasoning + tool content add to the growth estimate")
    })

    it("monotonic in the number of counted post-anchor messages", () => {
        const state = createSessionState()
        const one = [textMsg("m1", "assistant", 2000, "alpha bravo charlie")]
        const two = [...one, textMsg("m2", "user", 2100, "delta echo foxtrot")]
        assert.ok(
            estimatePostAnchorGrowth(state, two as any, baseline, new Set<string>()) >
                estimatePostAnchorGrowth(state, one as any, baseline, new Set<string>()),
        )
    })

    it("no post-anchor messages → 0", () => {
        const state = createSessionState()
        assert.equal(estimatePostAnchorGrowth(state, [] as any, baseline, new Set<string>()), 0)
    })
})

// ================================================================
// updateContextUsage integration (Stage 3 wiring) — T2–T5
// Exercises the real hooks resolution path with an armed baseline.
// ================================================================
describe("updateContextUsage — sticky baseline wiring", () => {
    const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }

    // mode-optimize config; managementPhase=0 disables the capacity path so the baseline
    // resolution is exercised in isolation; large accumulation interval → no checkpoint.
    const optimizeCfg = (managementPhase = 0): any => ({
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

    // assistant message with explicit id / createdAt / total tokens (output>0 → scan picks it)
    function asstMsg(id: string, created: number, total: number): any {
        return {
            info: {
                id,
                role: "assistant",
                time: { created },
                tokens: {
                    input: total - 100,
                    output: 100,
                    cache: { read: 0, write: 0 },
                    reasoning: 0,
                },
            },
            parts: [],
        }
    }

    // State with an active baseline (simulates the post-arm condition).
    function armed(baselineCount: number, anchorId: string, anchorCreatedAt: number): any {
        const s = createSessionState()
        s.modelContextLimit = 1_000_000
        s.contextAwareness.usableCapacity = 1_000_000
        s.resolvedMode = "optimize"
        s.contextAwareness.lastTokenCount = baselineCount
        s.contextAwareness.lastTokenCountProvenance = "derived"
        s.contextAwareness.postManagementBaseline = {
            active: true,
            baselineCount,
            baselineUsagePct: Math.round((baselineCount / 1_000_000) * 100),
            anchorMessageId: anchorId,
            anchorCreatedAt,
            overflowReasoningCarry: 0,
        }
        return s
    }

    // T2 — provenance HOLD: stale resurfacing reading suppressed, effective reported.
    it("T2 hold: scan resurfaces the anchor → effective reported, stale raw NOT adopted", () => {
        const s = armed(771_000, "A2", 1_000)
        // scan lands on A2 whose recorded tokens are the stale pre-management 925K
        updateContextUsage(s, optimizeCfg(), noopLogger, [asstMsg("A2", 1_000, 925_000)], new Set<string>(), false)
        assert.equal(
            s.contextAwareness.lastTokenCount,
            771_000,
            "held at baseline+growth(0); stale 925K not written",
        )
        assert.ok(s.contextAwareness.postManagementBaseline?.active, "baseline still held")
        assert.equal(s.contextAwareness.lastTokenCountProvenance, "derived")
    })

    // T3 — R1 unconditional release, both directions.
    it("T3 R1 release: strictly-post-anchor reading adopted HIGHER and LOWER, baseline cleared", () => {
        const hi = armed(771_000, "A2", 1_000)
        updateContextUsage(hi, optimizeCfg(), noopLogger, [asstMsg("B1", 2_000, 940_000)], new Set<string>(), false)
        assert.equal(
            hi.contextAwareness.lastTokenCount,
            940_000,
            "adopted higher post-anchor reading",
        )
        assert.equal(
            hi.contextAwareness.postManagementBaseline,
            null,
            "baseline cleared on release",
        )
        assert.equal(hi.contextAwareness.lastTokenCountProvenance, "measured")

        const lo = armed(771_000, "A2", 1_000)
        updateContextUsage(lo, optimizeCfg(), noopLogger, [asstMsg("B1", 2_000, 600_000)], new Set<string>(), false)
        assert.equal(
            lo.contextAwareness.lastTokenCount,
            600_000,
            "adopted lower post-anchor reading — weak/failed op not masked",
        )
        assert.equal(lo.contextAwareness.postManagementBaseline, null)
        assert.equal(lo.contextAwareness.lastTokenCountProvenance, "measured")
    })

    // T4 — incident reproduction (§1.1): zero-token abort → hold on the anchor, not 925K.
    it("T4 incident: zero-token abort → hold on the anchor (not 925K), then release to a genuine reading", () => {
        const s = armed(771_000, "A2", 1_000)
        const A2 = asstMsg("A2", 1_000, 925_000) // anchor; recorded tokens are the pre-management count
        const A3aborted: any = {
            info: {
                id: "A3",
                role: "assistant",
                time: { created: 2_000 },
                tokens: { input: 0, output: 0, cache: { read: 0, write: 0 }, reasoning: 0 },
            },
            parts: [],
        }
        // turn boundary; scan skips the zero-token A3 and lands on A2 (the anchor) → HOLD (+R2)
        updateContextUsage(s, optimizeCfg(), noopLogger, [A2, A3aborted], new Set<string>(), true)
        assert.notEqual(
            s.contextAwareness.lastTokenCount,
            925_000,
            "stale pre-management 925K NOT resurfaced",
        )
        // Held ≈ baseline + small post-anchor growth: the aborted A3 is real post-anchor content,
        // so its per-message envelope adds a few tokens (honest-both-directions). The point is
        // ~771K, NOT the stale 925K.
        assert.ok(
            s.contextAwareness.lastTokenCount >= 771_000 &&
                s.contextAwareness.lastTokenCount < 775_000,
            `held near the post-management estimate, got ${s.contextAwareness.lastTokenCount}`,
        )

        // a genuine post-anchor assistant (output>0) arrives → RELEASE to it
        updateContextUsage(
            s,
            optimizeCfg(),
            noopLogger,
            [A2, A3aborted, asstMsg("B1", 3_000, 780_000)],
            new Set<string>(),
            false,
        )
        assert.equal(
            s.contextAwareness.lastTokenCount,
            780_000,
            "released to the genuine post-anchor reading",
        )
        assert.equal(
            s.contextAwareness.postManagementBaseline,
            null,
            "baseline cleared after release",
        )
    })

    // T5 — accumulation counted once across held steps (no 154K stale jump).
    it("T5 accumulation: held step counts incremental growth only, never the 154K stale jump", () => {
        const s = armed(771_000, "A2", 1_000)
        s.accumulationCounter = 0
        s.accumulationAnchor = 771_000
        const A2 = asstMsg("A2", 1_000, 925_000)
        const userPost: any = {
            info: { id: "U3", role: "user", time: { created: 2_000 } },
            parts: [{ type: "text", text: "some genuinely new user content after the anchor" }],
        }
        updateContextUsage(s, optimizeCfg(), noopLogger, [A2, userPost], new Set<string>(), false)
        const counted = s.accumulationCounter
        assert.ok(
            counted > 0 && counted < 5_000,
            `incremental growth only (~${counted}), never the stale 925,000 − 771,000 = 154K jump`,
        )
        assert.equal(
            s.contextAwareness.lastTokenCount,
            771_000 + counted,
            "effective = baseline + growth; stale 925K never became the count",
        )
    })

    // T6 — no raw-stale release: repeated held steps never adopt the stale raw.
    it("T6 no raw-stale release: held steps never adopt the stale raw; release only on post-anchor", () => {
        const s = armed(770_000, "A2", 1_000)
        for (let i = 0; i < 3; i++) {
            updateContextUsage(s, optimizeCfg(), noopLogger, [asstMsg("A2", 1_000, 925_000)], new Set<string>(), false)
            assert.notEqual(
                s.contextAwareness.lastTokenCount,
                925_000,
                `step ${i}: stale raw never adopted`,
            )
            assert.ok(s.contextAwareness.postManagementBaseline?.active, `step ${i}: still held`)
        }
        // only a strictly-post-anchor source releases
        updateContextUsage(s, optimizeCfg(), noopLogger, [asstMsg("B1", 2_000, 800_000)], new Set<string>(), false)
        assert.equal(
            s.contextAwareness.lastTokenCount,
            800_000,
            "released only on a post-anchor source",
        )
        assert.equal(s.contextAwareness.postManagementBaseline, null)
    })

    // T8 — R2 turn-end reconciliation (integration): roll forward, never raw-release, never double-count.
    it("T8 R2 reconciliation: held across a turn boundary rolls the baseline forward (no raw release)", () => {
        const s = armed(770_000, "A2", 1_000)
        const userPost: any = {
            info: { id: "U3", role: "user", time: { created: 2_000 } },
            parts: [{ type: "text", text: "new content added during the blind window" }],
        }
        updateContextUsage(
            s,
            optimizeCfg(),
            noopLogger,
            [asstMsg("A2", 1_000, 925_000), userPost],
            new Set<string>(),
            true, // turn boundary, still holding (no fresh post-anchor reading)
        )
        const b = s.contextAwareness.postManagementBaseline
        assert.ok(b?.active, "still holding after R2 (not raw-released)")
        assert.ok(b!.baselineCount > 770_000, "growth folded into the baseline")
        assert.equal(b!.anchorMessageId, "A2", "anchorMessageId retained")
        assert.ok(b!.anchorCreatedAt >= 2_000, "anchorCreatedAt advanced to ~now")
        assert.notEqual(s.contextAwareness.lastTokenCount, 925_000, "never the stale raw")

        // second held step (same content): the reconciled anchor means growth is NOT re-counted
        const before = s.contextAwareness.lastTokenCount!
        updateContextUsage(
            s,
            optimizeCfg(),
            noopLogger,
            [asstMsg("A2", 1_000, 925_000), userPost],
            new Set<string>(),
            false,
        )
        assert.ok(
            s.contextAwareness.lastTokenCount! <= before + 50,
            "post-anchor content folded into the baseline is not re-counted after reconcile",
        )
    })

    // T9 — Phase-exit regression (MUST): held count below threshold closes via Tier-2 (no PATH-A pin).
    it("T9 phase-exit regression: held count below threshold closes via Tier-2 (no PATH-A stale pin)", () => {
        const s = armed(770_000, "A2", 1_000) // effective ~770K → 77% (below managementPhase 90)
        s.contextAwareness.managementPhaseActive = true
        s.managementActivityGeneration = 5
        s.turnBoundaryExit = true
        s.turnBoundaryGeneration = 5
        s.turnBoundaryVoluntary = true
        s.stepsSinceManagement = 1
        // scan resurfaces the stale mgmt-step A2 at 925K (92% — ABOVE threshold)
        updateContextUsage(s, optimizeCfg(90), noopLogger, [asstMsg("A2", 1_000, 925_000)], new Set<string>(), false)
        assert.equal(s.cooldownPending, true, "exit fired — held count is below threshold")
        assert.equal(s.lastExitTier, 2, "Tier-2 turn-end closure (no PATH-A short-circuit)")
    })

    it("T9 control: WITHOUT the baseline the raw 925K pins PATH A (no exit) — proves the fix", () => {
        const s = armed(770_000, "A2", 1_000)
        s.contextAwareness.postManagementBaseline = null // no baseline → raw scan adopted
        s.contextAwareness.managementPhaseActive = true
        s.turnBoundaryExit = true
        s.stepsSinceManagement = 1
        updateContextUsage(s, optimizeCfg(90), noopLogger, [asstMsg("A2", 1_000, 925_000)], new Set<string>(), false)
        assert.equal(
            s.cooldownPending,
            false,
            "PATH A pins above threshold (the original bug, unfixed)",
        )
        assert.equal(s.lastExitTier, null)
    })

    // T11 — Growth counted once across multiple held steps (effective stored; delta 0 on the 2nd).
    it("T11 growth counted once across multiple held steps (effective stored in lastTokenCount)", () => {
        const s = armed(770_000, "A2", 1_000)
        s.accumulationCounter = 0
        s.accumulationAnchor = 770_000
        const u1: any = {
            info: { id: "U1", role: "user", time: { created: 2_000 } },
            parts: [{ type: "text", text: "first new chunk of content" }],
        }
        updateContextUsage(s, optimizeCfg(), noopLogger, [asstMsg("A2", 1_000, 925_000), u1], new Set<string>(), false)
        const c1 = s.contextAwareness.lastTokenCount!
        const acc1 = s.accumulationCounter
        // step 2 — identical messages (no new content): growth must NOT re-accumulate
        updateContextUsage(s, optimizeCfg(), noopLogger, [asstMsg("A2", 1_000, 925_000), u1], new Set<string>(), false)
        assert.equal(
            s.contextAwareness.lastTokenCount,
            c1,
            "effective count stable (growth not re-added)",
        )
        assert.equal(s.accumulationCounter, acc1, "accumulation delta 0 on the second held step")
    })
})

// ================================================================
// T7 consume path — validateRestoredBaseline (MED-2)
// ================================================================
describe("validateRestoredBaseline (MED-2 consume)", () => {
    function withBaseline(anchorId: string): any {
        const s = createSessionState()
        s.contextAwareness.postManagementBaseline = {
            active: true,
            baselineCount: 770_000,
            baselineUsagePct: 77,
            anchorMessageId: anchorId,
            anchorCreatedAt: 1_000,
            overflowReasoningCarry: 0,
        }
        s.postManagementBaselineNeedsValidation = true
        return s
    }

    it("anchor ABSENT from the array → clears the stale baseline; flag consumed", () => {
        const s = withBaseline("A2")
        const cleared = validateRestoredBaseline(s, [
            user("u1", 100),
            assistant("OTHER", 200),
        ] as any)
        assert.equal(cleared, true)
        assert.equal(s.contextAwareness.postManagementBaseline, null, "stale baseline cleared")
        assert.equal(s.postManagementBaselineNeedsValidation, false, "one-shot flag consumed")
    })

    it("anchor PRESENT in the array → baseline retained; flag consumed", () => {
        const s = withBaseline("A2")
        const cleared = validateRestoredBaseline(s, [user("u1", 100), assistant("A2", 200)] as any)
        assert.equal(cleared, false)
        assert.ok(
            s.contextAwareness.postManagementBaseline?.active,
            "retained — discriminator handles it",
        )
        assert.equal(s.postManagementBaselineNeedsValidation, false, "flag consumed regardless")
    })

    it("no active baseline → no-op; flag consumed", () => {
        const s = createSessionState()
        s.postManagementBaselineNeedsValidation = true
        const cleared = validateRestoredBaseline(s, [user("u1", 100)] as any)
        assert.equal(cleared, false)
        assert.equal(s.postManagementBaselineNeedsValidation, false)
    })
})

// ================================================================
// T1 — sweep self-arm (handleSweepCommand); the one site with no prior coverage
// ================================================================
describe("T1 sweep self-arm (handleSweepCommand)", () => {
    const sweepLogger: any = { info() {}, debug() {}, warn() {}, error() {} }
    const sweepClient: any = { session: { prompt: async () => ({}) } }
    const sweepConfig: any = {
        commands: { protectedTools: [] },
        protectedFilePatterns: [],
        protectedUserMessages: false,
        contextAwareness: { enabled: true, stepProtection: 0 },
        stepProtection: { enabled: false, steps: 0 },
        tools: { settings: { protectedTools: [] } },
    }

    const toolPart = (callID: string, output = "some swept output content"): any => ({
        id: `part-${callID}`,
        type: "tool",
        callID,
        tool: "read",
        state: {
            status: "completed",
            input: { filePath: "x" },
            output,
        },
    })

    it("arms the baseline (active, anchor=latest assistant) using getDisplayCeiling — not raw contextLimit", async () => {
        const state = createSessionState()
        state.sessionId = "ses_sweep"
        establishTestOrdinaryEpoch(state, {
            providerId: "anthropic",
            modelId: "claude",
            apiModelId: "claude",
        })
        state.modelContextLimit = 1_000_000
        state.modelInputLimit = 258_400 // input-limited → getDisplayCeiling diverges from contextLimit
        state.contextAwareness.usableCapacity = 238_400
        state.contextAwareness.lastTokenCount = 200_000
        state.modelLimitsFor = {
            providerId: "anthropic",
            modelId: "claude",
            apiModelId: "claude",
        }
        const messages: any[] = [
            {
                info: {
                    id: "u1",
                    role: "user",
                    time: { created: 100 },
                    model: { providerID: "anthropic", modelID: "claude" },
                    agent: "build",
                },
                parts: [{ type: "text", text: "go" }],
            },
            {
                info: {
                    id: "A_sweep",
                    role: "assistant",
                    providerID: "anthropic",
                    modelID: "claude",
                    time: { created: 200 },
                    tokens: {
                        input: 199_900,
                        output: 100,
                        reasoning: 0,
                        cache: { read: 0, write: 0 },
                    },
                },
                parts: [toolPart("t1"), toolPart("t2")],
            },
        ]
        await handleSweepCommand({
            client: { session: { ...sweepClient.session, messages: async () => ({ data: messages }) } },
            state,
            config: sweepConfig,
            logger: sweepLogger,
            sessionId: "ses_sweep",
            messages,
            args: ["2"], // last-2 mode (deterministic)
            workingDirectory: "",
        } as any)

        const b = state.contextAwareness.postManagementBaseline
        assert.ok(b, "sweep self-armed a baseline")
        assert.equal(b!.active, true)
        assert.equal(b!.anchorMessageId, "A_sweep", "anchor = latest assistant at sweep time")
        assert.ok(b!.baselineCount >= 0 && b!.baselineCount <= 200_000)
        // baselineUsagePct uses getDisplayCeiling (258_400), self-consistent...
        assert.equal(
            b!.baselineUsagePct,
            Math.round((b!.baselineCount / getDisplayCeiling(state)) * 100),
        )
        // ...and NOT the raw contextLimit (1M), which would give a different number.
        assert.notEqual(
            b!.baselineUsagePct,
            Math.round((b!.baselineCount / state.modelContextLimit!) * 100),
            "self-arm uses getDisplayCeiling, not contextLimit",
        )
    })

    it("declines request-B/reading-A before representation, stats, baseline, or persistence mutation", async () => {
        const modelA = {
            providerId: "anthropic",
            modelId: "alias-a",
            apiModelId: "claude-opus-5",
        }
        const state = createSessionState()
        establishTestOrdinaryEpoch(state, modelA)
        state.modelLimitsFor = {
            providerId: "anthropic",
            modelId: "alias-b",
            apiModelId: "claude-sonnet-5",
        }
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.contextAwareness.lastTokenCount = 200_000
        state.stats.totalManageTokens = 91
        const messages: any[] = [
            {
                info: {
                    id: "u-b",
                    sessionID: "ses_sweep_mismatch", // Actual prompt identity, not an ambient user-role fragment.
                    role: "user",
                    time: { created: 100 },
                    model: { providerID: "anthropic", modelID: "alias-b" },
                    agent: "build",
                },
                parts: [{ type: "text", text: "switch" }],
            },
            {
                info: {
                    id: "a-old",
                    role: "assistant",
                    providerID: "anthropic",
                    modelID: "alias-a",
                    time: { created: 90 },
                    tokens: {
                        input: 199_900,
                        output: 100,
                        reasoning: 0,
                        cache: { read: 0, write: 0 },
                    },
                },
                parts: [toolPart("t1")],
            },
        ]
        const prompts: string[] = []
        const client: any = {
            ...hostSessionClient(messages),
        }
        client.session.prompt = async (request: any) => prompts.push(request.body.parts[0].text)
        const before = {
            epoch: state.ordinaryCounterEpoch,
            reading: structuredClone(state.ordinaryReadingIdentity),
            manage: Object.keys(state.outputAuthority.outputs.revisions).sort(),
            stats: structuredClone(state.stats),
            baseline: structuredClone(state.contextAwareness.postManagementBaseline),
            persistPending: state.persistPending,
        }

        await handleSweepCommand({
            client,
            state,
            config: sweepConfig,
            logger: sweepLogger,
            sessionId: "ses_sweep_mismatch",
            messages,
            args: ["1"],
            workingDirectory: "",
        } as any)

        assert.match(prompts.join("\n"), /Nothing swept: the current request has no accepted provider reading/)
        assert.deepEqual(
            {
                epoch: state.ordinaryCounterEpoch,
                reading: state.ordinaryReadingIdentity,
                manage: Object.keys(state.outputAuthority.outputs.revisions).sort(),
                stats: state.stats,
                baseline: state.contextAwareness.postManagementBaseline,
                persistPending: state.persistPending,
            },
            before,
        )
    })

    it("preserves a matching legacy held baseline while sweep establishes its exact epoch", async () => {
        const modelA = {
            providerId: "anthropic",
            modelId: "alias-a",
            apiModelId: "claude-opus-5",
        }
        const state = createSessionState()
        state.sessionId = "ses_sweep_legacy"
        await observeTestReadingRequest(state, "a-legacy", modelA)
        state.ordinaryCounterEpoch = null
        state.ordinaryReadingIdentity = null
        state.stats.counterEpoch = "legacy-unscoped"
        state.modelLimitsFor = modelA
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.contextAwareness.lastTokenCount = 220_000
        state.contextAwareness.lastTokenCountProvenance = "derived"
        state.contextAwareness.postManagementBaseline = {
            active: true,
            baselineCount: 220_000,
            baselineUsagePct: 22,
            anchorMessageId: "a-legacy",
            anchorCreatedAt: 200,
            overflowReasoningCarry: 17,
        }
        state.contextAwareness.overflowReasoningCarry = 17
        state.postManagementBaselineNeedsValidation = true
        state.accumulationCounter = 999
        state.accumulationAnchor = 180_000
        state.accumulationNeedsDerive = true
        const messages: any[] = [
            {
                info: {
                    id: "u-a",
                    role: "user",
                    time: { created: 100 },
                    model: { providerID: "anthropic", modelID: "alias-a" },
                    agent: "build",
                },
                parts: [{ type: "text", text: "continue" }],
            },
            {
                info: {
                    id: "a-legacy",
                    role: "assistant",
                    providerID: "anthropic",
                    modelID: "alias-a",
                    time: { created: 200 },
                    tokens: {
                        input: 199_900,
                        output: 100,
                        reasoning: 17,
                        cache: { read: 0, write: 0 },
                    },
                },
                parts: [toolPart("t1", "legacy held sweep output ".repeat(200))],
            },
        ]

        await handleSweepCommand({
            client: hostSessionClient(messages),
            state,
            config: sweepConfig,
            logger: sweepLogger,
            sessionId: "ses_sweep_legacy",
            messages,
            args: ["1"],
            workingDirectory: "",
        } as any)

        assert.equal(state.ordinaryCounterEpoch,
            buildOrdinaryCounterEpoch(modelA, undefined, LEGACY_STRUCTURE_REVISION),
            "sweep preserves the pre-binding HOLD's historical arithmetic rather than relabelling it v3")
        assert.equal(state.stats.counterEpoch, state.ordinaryCounterEpoch)
        assert.equal(
            state.contextAwareness.postManagementBaseline?.baselineCount,
            220_000 - state.stats.totalManageTokens,
            "sweep subtracts from the preserved held estimate rather than the lower raw reading",
        )
        assert.equal(state.contextAwareness.overflowReasoningCarry, 17)
        assert.equal(state.postManagementBaselineNeedsValidation, false)
        assert.equal(state.accumulationCounter, 0)
        assert.equal(state.accumulationAnchor, undefined)
        assert.equal(state.accumulationAnchorNeedsReset, true)
    })

    it("synchronizes a completed B reading before sweep and resets the old stats group", async () => {
        const modelA = {
            providerId: "anthropic",
            modelId: "alias-a",
            apiModelId: "claude-opus-5",
        }
        const modelB = {
            providerId: "anthropic",
            modelId: "alias-b",
            apiModelId: "claude-sonnet-5",
        }
        const state = createSessionState()
        state.sessionId = "ses_sweep_transition"
        await observeTestReadingRequest(state, "b-done", modelB)
        establishTestOrdinaryEpoch(state, modelA)
        state.modelLimitsFor = modelB
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.contextAwareness.lastTokenCount = 200_000
        state.stats.totalManageTokens = 10_000
        const messages: any[] = [
            {
                info: {
                    id: "u-b",
                    role: "user",
                    time: { created: 100 },
                    model: { providerID: "anthropic", modelID: "alias-b" },
                    agent: "build",
                },
                parts: [{ type: "text", text: "switch" }],
            },
            {
                info: {
                    id: "b-done",
                    role: "assistant",
                    providerID: "anthropic",
                    modelID: "alias-b",
                    time: { created: 200 },
                    tokens: {
                        input: 199_900,
                        output: 100,
                        reasoning: 13,
                        cache: { read: 0, write: 0 },
                    },
                },
                parts: [toolPart("t1", "substantial swept output ".repeat(200))],
            },
        ]

        await handleSweepCommand({
            client: hostSessionClient(messages),
            state,
            config: sweepConfig,
            logger: sweepLogger,
            sessionId: "ses_sweep_transition",
            messages,
            args: ["1"],
            workingDirectory: "",
        } as any)

        assert.equal(state.ordinaryCounterEpoch, buildOrdinaryCounterEpoch(modelB))
        assert.deepEqual(state.ordinaryReadingIdentity, modelB)
        assert.equal(state.contextAwareness.overflowReasoningCarry, 13)
        assert.equal(state.stats.counterEpoch, state.ordinaryCounterEpoch)
        assert.ok(state.stats.totalManageTokens > 0)
        assert.ok(state.stats.totalManageTokens < 10_000, "old stats group was reset before credit")
        assert.equal(state.contextAwareness.postManagementBaseline?.anchorMessageId, "b-done")
    })
})
