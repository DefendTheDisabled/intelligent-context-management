/**
 * ICM 3.x reply room per route (CP-ctx-074 R-118), whose strict case is the DeepSeek output reserve (R-108, carrying
 * v1 655efe00/5bc8eb33, DeepSeek audit F2) onto OpenCode v2.
 *
 * On v2 Core picks `max_tokens` (`outputLimit`, frozen below verbatim from 4fcd959559
 * `packages/core/src/session/model-request.ts:120-128`, identical at d449f7bc). Q-AU2 (CP-ocp-097 v0.79 §17.38)
 * fits a managed primary request to ICM's figure F with nothing estimated, so at figure F the reply gets
 * min(requested, max(1,024, floor(0.99 × context) − F)). R-118: each route's 3.x line must leave at least the reference
 * reply room at every distance below it that v1's room had at the same distance below v1's line, lowered only where it
 * would leave less, and then to the highest line that does.
 *
 * The reference room is rebuilt here independently of the helper (`v1Room`): min(catalog output, 32,000), v1's code
 * default (acf-main `provider/transform.ts:1507-1508`, `OUTPUT_TOKEN_MAX`), is R-118's adopted minimum-reply policy,
 * pending the director's disposition of review C-1; on a lenient route the provider ends the reply at the window,
 * otherwise the whole request is kept. The 3.x line is found by search (`expectedLine`) against Core's actual clamped
 * fit and each family's acceptance (`room3`), not by the helper's formula. Route limits are the host's configuration
 * (`opencode.json`) or catalog (`models.json`), read 2026-11-09.
 * Every unaffected route is compared with the pre-change helpers, frozen below verbatim from 8b75c1d4
 * `lib/shared-utils.ts` and `lib/host/v2/floor.ts:382`, so "unchanged" is an equality with the code that shipped.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createTestSessionState } from "./ordinary-epoch-fixture.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { bindCapacity } from "../lib/host/v2/accounting-facts.js"
import { floorNeed, floorWindow } from "../lib/host/v2/floor.js"
import { formatContextFigure } from "../lib/messages/inject.js"
import { formatTopologyTokens } from "../lib/messages/topology-surface.js"
import {
    getDisplayCeiling,
    getEffectiveInputBoundary,
    isDeepSeekFamilyRoute,
    replyRoomCeiling,
    replyRoomFamily,
    replyRoomReserve,
    separateOutputBudget,
    type ReplyRoomFamily,
} from "../lib/shared-utils.js"

// ---------------------------------------------------------------- frozen bases (8b75c1d4)

/** The pre-change `getDisplayCeiling`, verbatim from 8b75c1d4. */
const baseDisplayCeiling = (state: any): number => {
    return state.modelInputLimit && state.modelInputLimit > 0
        ? state.modelInputLimit
        : (state.modelContextLimit ?? 0)
}

/** The pre-change `getEffectiveInputBoundary`, verbatim from 8b75c1d4, over the frozen ceiling. */
const baseBoundary = (state: any, config: any): number | null => {
    const autoCompactionOn = config.compactionAuto !== false
    if (autoCompactionOn) {
        const usable = state.contextAwareness.usableCapacity ?? state.modelContextLimit
        if (!usable || usable <= 0) return null
        return state.modelInputLimit && state.modelInputLimit > 0
            ? Math.min(usable, state.modelInputLimit)
            : usable
    }
    const boundary = baseDisplayCeiling(state)
    return boundary > 0 ? boundary : null
}

/** The pre-change late-floor window, verbatim from 8b75c1d4 `lib/host/v2/floor.ts:110,382`. */
const positive = (n: number | undefined): n is number => typeof n === "number" && Number.isFinite(n) && n > 0
const baseFloorWindow = (live: any): number | undefined =>
    positive(live.modelInputLimit) ? live.modelInputLimit : live.modelContextLimit ?? undefined

// ---------------------------------------------------------------- Core 4fcd `outputLimit`, frozen

const OUTPUT_TOKEN_FALLBACK = 32_000
const OUTPUT_TOKEN_MAX = 256_000
const ESTIMATE_ERROR = 0.15
const WINDOW_HEADROOM = 0.01
const OUTPUT_TOKEN_MIN = 1_024
/** Verbatim from 4fcd959559 `session/model-request.ts:120-128` (identical at d449f7bc) but for its types. */
const outputLimit = (limit: { context: number; output: number }, inputTokens?: { measured: number; estimated: number }, headroom = 0) => {
    const requested = Math.min(limit.output > 0 ? limit.output : OUTPUT_TOKEN_FALLBACK, OUTPUT_TOKEN_MAX)
    if (inputTokens === undefined || limit.context <= 0) return requested
    const room =
        Math.floor(limit.context * (1 - headroom)) -
        inputTokens.measured -
        Math.ceil(inputTokens.estimated * (1 + ESTIMATE_ERROR))
    return Math.min(requested, Math.max(OUTPUT_TOKEN_MIN, room))
}
/** Q-AU2's default fit (§17.38): the owner's figure as measured, nothing estimated, Core's 1% headroom. */
const qau2 = (route: Route, figure: number) => outputLimit({ context: route.context, output: route.output }, { measured: figure, estimated: 0 }, WINDOW_HEADROOM)

// ---------------------------------------------------------------- the reference reply room, rebuilt independently

/**
 * The reference request: v1's code default (acf-main `provider/transform.ts:1507-1508`, `OUTPUT_TOKEN_MAX` 32,000),
 * min(catalog output, 32,000). R-118's adopted minimum-reply policy, pending the director's disposition of review C-1;
 * not a measurement of v1's post-hook request on every route.
 */
const v1Request = (route: Route) => Math.min(route.output, 32_000) || 32_000
/** v1's boundary with compaction off (`getDisplayCeiling`): the input limit, else the context. */
const v1Line = (route: Route) => route.input || route.context
/** The reference room at input `at`: lenient ends the reply at the window; otherwise the whole request. */
const v1Room = (route: Route, family: ReplyRoomFamily, at: number) =>
    family === "lenient" ? Math.min(v1Request(route), Math.max(0, route.context - at)) : v1Request(route)
/** Core's requested output (`outputLimit`'s `requested`): the catalog output, else 32,000, at most 256,000. */
const requested = (route: Route) => Math.min(route.output > 0 ? route.output : 32_000, 256_000)
/**
 * The reply 3.x gets at figure F under Q-AU2's default fit, Core's 1,024 minimum included (`qau2`), as the provider
 * family treats it: lenient ends the reply at the window; strict rejects input plus `max_tokens` past the context,
 * leaving nothing. Separate: where ICM states `outputBudget: "separate"` (Q-AX, CP-ocp-097 §17.42), Core fits the
 * requested output without subtracting input, and the provider's separate budget gives all of it; unclaimed
 * (Antigravity), the provider's separate budget gives the whole Q-AU2 fit. Unknown is taken as strict, the least of these.
 */
const room3 = (route: Route, family: ReplyRoomFamily, figure: number) => {
    if (family === "separate" && separateOutputBudget(identity(route))) return requested(route)
    const fit = qau2(route, figure)
    if (family === "lenient") return Math.min(fit, Math.max(0, route.context - figure))
    if (family === "separate") return fit
    return figure + fit <= route.context ? fit : 0
}
/** ICM's default line offsets below its boundary: the boundary, the trigger (safety 4,000) and the recovery target (+12,000). */
const OFFSETS = [0, 4_000, 16_000]
/**
 * Every offset up to SPAN. Past 32,000 the reference room is constant (its whole request, at most 32,000), while
 * `room3` never shrinks as the figure falls (Core's fit never grows with the figure, and figure plus fit never falls),
 * so offsets past SPAN cannot fail where SPAN passed.
 */
const SPAN = 40_000
const EVERY_OFFSET = Array.from({ length: SPAN + 1 }, (_, offset) => offset)
/** Does a 3.x line keep the reference room at each of `offsets` below it, against the same offset below v1's line? */
const keeps = (route: Route, family: ReplyRoomFamily, line: number, offsets: readonly number[]) =>
    offsets.every((offset) => line - offset <= 0 || room3(route, family, line - offset) >= v1Room(route, family, v1Line(route) - offset))
/**
 * R-118's line by definition, found by search rather than by formula: the highest line, never above the base line,
 * that keeps the reference room at `offsets` below it. Keeping is monotone in the line (Core's fit never grows with the
 * figure, and figure + fit never falls), so a bisection finds it. With EVERY_OFFSET the line does not depend on the
 * configured floor margins; with the default OFFSETS it is exact for the default margins only. The boundary is checked
 * with the trigger and recovery target: it keeps R-108's 32,000 on DeepSeek for a request sent at the boundary (a
 * partial or late outcome); with the two lines alone DeepSeek's line would be 962,000.
 */
const expectedLine = (route: Route, family: ReplyRoomFamily, offsets: readonly number[] = EVERY_OFFSET) => {
    const base = coreInput(route)
    if (keeps(route, family, base, offsets)) return base
    let low = 0, high = base // keeps at low (vacuously at 0), not at high
    while (high - low > 1) {
        const mid = Math.floor((low + high) / 2)
        if (keeps(route, family, mid, offsets)) low = mid
        else high = mid
    }
    return low
}

// ---------------------------------------------------------------- states as v2 binds them

type Route = { providerId: string; modelId: string; apiModelId?: string | null; context: number; input?: number; output: number }

/** Core's `inputWindow` (`session/compaction.ts`): the capacity.input preRender reports. */
const coreInput = (route: Route) => route.input && route.context ? Math.min(route.input, route.context) : (route.input || route.context)

/** The identity `prepare` binds: Core's `apiModelID` is the served model's API ID (the model ID when none is set). */
const identity = (route: Route) => ({ providerId: route.providerId, modelId: route.modelId,
    apiModelId: route.apiModelId === undefined ? route.modelId : route.apiModelId })

/**
 * A policy state as `accounting.ts` `prepare` leaves it: capacity bound from Core's facts for `route`, and
 * `modelLimitsFor` and `requestContext.servingModel` from the same serving fact. `limitsFor`/`serving`
 * override those two to rebuild the stale states other paths leave (null = absent).
 */
function bound(route: Route, opts: { ceiling?: number; serving?: Route | null; limitsFor?: Route | null; tokens?: number } = {}): any {
    const state: any = createTestSessionState()
    state.agentName = "test-agent"
    state.contextAwareness.activated = true
    bindCapacity(state, { context: route.context, input: coreInput(route), output: route.output, auto: false, buffer: 0,
        ceiling: opts.ceiling ?? Number.POSITIVE_INFINITY } as any)
    const limitsFor = opts.limitsFor === undefined ? route : opts.limitsFor
    state.modelLimitsFor = limitsFor ? identity(limitsFor) : null
    const serving = opts.serving === undefined ? route : opts.serving
    state.requestContext = { ...state.requestContext, servingModel: serving ? { providerID: serving.providerId, modelID: serving.modelId } : undefined }
    if (opts.tokens !== undefined) {
        state.contextAwareness.lastTokenCount = opts.tokens
        state.contextAwareness.lastTokenCountProvenance = "measured"
        state.contextAwareness.lastUsagePct = Math.round(opts.tokens / getDisplayCeiling(state) * 100)
    }
    return state
}

function config(compactionAuto?: boolean): any {
    const value: any = deepCloneConfig(defaultConfig)
    value.contextAwareness.enabled = true
    if (compactionAuto !== undefined) value.compactionAuto = compactionAuto
    else delete value.compactionAuto
    return value
}

const DS_GO: Route = { providerId: "opencode-go", modelId: "deepseek-v4.1-flash", context: 1_000_000, output: 384_000 }
const DS_DIRECT: Route = { providerId: "deepseek", modelId: "deepseek-flash", context: 1_048_576, output: 393_216 }
const CLAUDE: Route = { providerId: "anthropic", modelId: "claude-opus-5-5", context: 1_000_000, output: 128_000 }
const CLAUDE_GO: Route = { providerId: "opencode-go", modelId: "claude-haiku-5-5", context: 1_000_000, output: 128_000 }
const GLM: Route = { providerId: "opencode-go", modelId: "glm-5.3-flash", context: 1_000_000, output: 131_072 }
/** The roster's configured GPT route (input-limited; unaffected). */
const GPT_CONFIG: Route = { providerId: "openai", modelId: "gpt-6.1-sol", context: 628_000, input: 500_000, output: 128_000 }
/** The catalog's GPT row (input-limited; unaffected). */
const GPT: Route = { providerId: "openai", modelId: "gpt-6.1-sol", context: 1_050_000, input: 922_000, output: 128_000 }

const label = (route: Route) => `${route.providerId}/${route.modelId}${route.apiModelId !== undefined ? ` (api ${route.apiModelId})` : ""}`

/**
 * [route, family, expected 3.x line, source]. Roster routes first (the agents' configured models), then the registry
 * routes no agent uses (`lib/accounting/model-registrations.ts`), then catalog routes that exercise each rule.
 */
const TABLE: Array<[Route, ReplyRoomFamily, number, string]> = [
    [{ providerId: "anthropic", modelId: "opus-5-5", apiModelId: "claude-opus-5-5", context: 1_000_000, output: 128_000 }, "lenient", 990_000, "roster, config"],
    [{ providerId: "anthropic", modelId: "opus-5", apiModelId: "claude-opus-5", context: 1_000_000, output: 128_000 }, "lenient", 990_000, "roster, config"],
    [{ providerId: "anthropic", modelId: "fable-5-1", apiModelId: "claude-fable-5-1", context: 1_000_000, output: 128_000 }, "lenient", 990_000, "roster, config"],
    [{ providerId: "anthropic", modelId: "claude-sonnet-5-5", context: 1_000_000, output: 128_000 }, "lenient", 990_000, "roster, catalog"],
    [{ providerId: "anthropic", modelId: "opus-4-8", apiModelId: "claude-opus-4-8", context: 1_000_000, output: 128_000 }, "lenient", 990_000, "config"],
    [{ providerId: "anthropic", modelId: "sonnet-5", apiModelId: "claude-sonnet-5", context: 1_000_000, output: 128_000 }, "lenient", 990_000, "config"],
    [GPT_CONFIG, "unknown", 500_000, "roster, config"],
    [{ providerId: "openai", modelId: "gpt-6-astra", context: 628_000, input: 500_000, output: 128_000 }, "unknown", 500_000, "roster, config"],
    [{ providerId: "openai", modelId: "gpt-5.6-sol", context: 400_000, input: 272_000, output: 128_000 }, "unknown", 272_000, "roster, config"],
    [DS_GO, "strict", 958_000, "roster, catalog"],
    [GLM, "unknown", 958_000, "roster, catalog"],
    // Antigravity makes no Q-AX claim until its premise is established (director option (a)): R-118's reserve stays.
    [{ providerId: "google", modelId: "antigravity-gemini-3.8-flash-high", context: 1_048_576, output: 65_536 }, "separate", 1_006_090, "roster, config"],
    [{ providerId: "google", modelId: "antigravity-gemini-4-argon-high", context: 1_048_576, output: 65_536 }, "lenient", 1_038_090, "roster, config"],
    [{ providerId: "opencode", modelId: "kimi-k3", context: 1_048_576, output: 131_072 }, "unknown", 1_006_090, "roster (disabled), config"],
    [{ providerId: "openai", modelId: "gpt-5.6-terra", context: 400_000, input: 272_000, output: 128_000 }, "unknown", 272_000, "registry, config"],
    [{ providerId: "opencode-go", modelId: "glm-5.3", context: 1_000_000, output: 131_072 }, "unknown", 958_000, "registry, catalog"],
    [{ providerId: "opencode-go", modelId: "deepseek-v4-pro", context: 1_000_000, output: 384_000 }, "strict", 958_000, "registry, catalog"],
    [{ providerId: "github-copilot", modelId: "claude-opus-5.5", context: 1_000_000, output: 128_000 }, "unknown", 958_000, "catalog"],
    [{ providerId: "github-copilot", modelId: "claude-opus-5", context: 1_000_000, input: 936_000, output: 64_000 }, "unknown", 936_000, "catalog"],
    [CLAUDE_GO, "unknown", 958_000, "catalog"],
    [{ providerId: "google", modelId: "gemini-3.8-flash", context: 1_048_576, output: 65_536 }, "separate", 1_048_576, "catalog"],
    [{ providerId: "google", modelId: "gemini-2.5-pro", context: 1_048_576, output: 65_536 }, "separate", 1_048_576, "catalog"],
    [{ providerId: "google", modelId: "gemini-4-argon", context: 1_048_576, output: 32_768 }, "lenient", 1_038_090, "catalog"],
    [{ providerId: "anthropic", modelId: "claude-sonnet-4-5", context: 200_000, output: 64_000 }, "lenient", 198_000, "catalog"],
    [GPT, "unknown", 922_000, "catalog"],
    // The config alias without the API ID that names its model: the family is not established, so conservative.
    [{ providerId: "anthropic", modelId: "opus-5-5", apiModelId: null, context: 1_000_000, output: 128_000 }, "unknown", 958_000, "constructed"],
    // A lenient route with an input limit: v1's room at its boundary was min(32,000, 1,000,000 − 960,000).
    [{ providerId: "anthropic", modelId: "claude-opus-5-5", context: 1_000_000, input: 960_000, output: 128_000 }, "lenient", 958_000, "constructed"],
    // The C0 fixture route: Core's 1% headroom alone takes 1,000 of v1's 10,000 at the 90,000 input limit.
    [{ providerId: "test", modelId: "model", context: 100_000, input: 90_000, output: 10_000 }, "unknown", 89_000, "C0 fixture"],
    [{ providerId: "standardcompute", modelId: "deepseek/deepseek-v4.1-flash", context: 1_000_000, input: 850_000, output: 50_000 }, "strict", 850_000, "catalog"],
    // Small catalog outputs (review C-3). Core asks for the whole output, at most 1,024, at every figure, so the fitted
    // reply never falls short: whole-window lenient Claude stays at 1,000,000. Above 1,024 Core's fit can fall to 1,024
    // at the boundary, so 1,025 binds at 990,000.
    [{ providerId: "anthropic", modelId: "claude-opus-5-5", context: 1_000_000, output: 512 }, "lenient", 1_000_000, "constructed (small output)"],
    [{ providerId: "anthropic", modelId: "claude-opus-5-5", context: 1_000_000, output: 1_024 }, "lenient", 1_000_000, "constructed (small output)"],
    [{ providerId: "anthropic", modelId: "claude-opus-5-5", context: 1_000_000, output: 1_025 }, "lenient", 990_000, "constructed (small output)"],
    // A strict (or unknown) provider also needs input plus the whole request to fit the context: no headroom, the reply alone.
    [{ providerId: "deepseek", modelId: "deepseek-small", context: 1_000_000, output: 512 }, "strict", 999_488, "constructed (small output)"],
    [{ providerId: "deepseek", modelId: "deepseek-small", context: 1_000_000, output: 1_024 }, "strict", 998_976, "constructed (small output)"],
    [{ providerId: "deepseek", modelId: "deepseek-small", context: 1_000_000, output: 1_025 }, "strict", 988_975, "constructed (small output)"],
    [{ providerId: "opencode-go", modelId: "glm-5.3-flash", context: 1_000_000, output: 512 }, "unknown", 999_488, "constructed (small output)"],
    [{ providerId: "google", modelId: "gemini-3.8-flash", context: 1_048_576, output: 512 }, "separate", 1_048_576, "constructed (small output)"],
]

describe("ICM 3.x reply room per route (CP-ctx-074 R-118)", () => {
    it("each route's line keeps the reference reply room at every distance below it under Q-AU2's clamped fit, and is the highest that does", (t) => {
        const cfg = config(false).contextAwareness.overflowProtection
        assert.deepEqual([cfg.safetyMargin, cfg.operationalRoom], [4_000, 12_000], "PREMISE: default floor margins")
        const rows: unknown[] = []
        for (const [route, family, expected, source] of TABLE) {
            const at = label(route)
            assert.equal(replyRoomFamily(identity(route)), family, `family ${at}`)
            const state = bound(route), line = getDisplayCeiling(state), base = coreInput(route)
            assert.equal(line, expected, `line ${at}`)
            // The search covers every offset, so the helper's line equals the highest safe line whatever the margins:
            // a route whose fitted reply never falls short at its unlowered lines stays unchanged, and a lowered line
            // is minimal (one token higher, some figure below it gets less than the reference).
            assert.equal(line, expectedLine(route, family), `line ${at} against the reference room, every offset`)
            if (line < base) assert.ok(!keeps(route, family, line + 1, EVERY_OFFSET), `minimal ${at}`)
            // With the default margins alone the safe line can be higher, where 1,024 < request < about safetyMargin +
            // (context − window) on a lenient route; the helper does not read the margins. It is never lower.
            const atDefaults = expectedLine(route, family, OFFSETS)
            assert.ok(atDefaults >= line, `the default-margin line is never below the helper's ${at}`)
            assert.equal(getEffectiveInputBoundary(state, config(false)), line, `boundary ${at}`)
            assert.equal(floorWindow(state), line, `late-floor window ${at}`)
            assert.equal(replyRoomCeiling(state), line < base ? line : null, `the ceiling binds only where it lowers ${at}`)
            for (const offset of OFFSETS)
                assert.ok(room3(route, family, line - offset) >= v1Room(route, family, v1Line(route) - offset),
                    `${at}: 3.x gets ${room3(route, family, line - offset)} at ${line - offset}, the reference is ${v1Room(route, family, v1Line(route) - offset)}`)
            rows.push({ route: at, family, source, context: route.context, input: route.input ?? null, output: route.output,
                v1: { boundary: v1Line(route), trigger: v1Line(route) - 4_000, recovery: v1Line(route) - 16_000,
                    roomBoundary: v1Room(route, family, v1Line(route)),
                    roomTrigger: v1Room(route, family, v1Line(route) - 4_000), roomRecovery: v1Room(route, family, v1Line(route) - 16_000) },
                unlowered: { roomBoundary: room3(route, family, base), roomTrigger: room3(route, family, base - 4_000),
                    roomRecovery: room3(route, family, base - 16_000) },
                icm3: { boundary: line, trigger: line - 4_000, recovery: line - 16_000, lowered: base - line,
                    roomBoundary: room3(route, family, line), roomTrigger: room3(route, family, line - 4_000),
                    roomRecovery: room3(route, family, line - 16_000) },
                defaultMarginLine: atDefaults })
        }
        t.diagnostic(`R-118 table ${JSON.stringify(rows)}`)
    })

    it("small outputs: Core's 1,024 minimum is part of the fit; the default-margin difference is where the helper is conservative", () => {
        const claude = (output: number): Route => ({ ...CLAUDE, output })
        // At or below 1,024 Core asks for the whole output at every figure: nothing to reserve on a lenient route.
        for (const output of [512, 1_024]) {
            assert.equal(getDisplayCeiling(bound(claude(output))), 1_000_000, `lenient ${output}`)
            assert.equal(replyRoomCeiling(bound(claude(output))), null)
            assert.equal(qau2(claude(output), 1_000_000), output, "Core's fit at the window itself")
        }
        // 1,025: Core's fit falls to its 1,024 minimum just below a line above 990,000, where the reference has 1,025.
        assert.equal(getDisplayCeiling(bound(claude(1_025))), 990_000)
        assert.deepEqual([qau2(claude(1_025), 990_000 - 1_025), qau2(claude(1_025), 990_001 - 1_025)], [1_025, 1_024])
        assert.equal(v1Room(claude(1_025), "lenient", 1_000_000 - 1_025), 1_025)
        // With only the default 4,000/12,000 margins, 992,975 would do; the helper's line holds whatever the margins.
        assert.equal(expectedLine(claude(1_025), "lenient", OFFSETS), 992_975)
        // Strict, at or below 1,024: the fit is the whole output, so only input plus it must fit the context.
        const ds = (output: number): Route => ({ ...DS_DIRECT, context: 1_000_000, output })
        assert.equal(getDisplayCeiling(bound(ds(512))), 999_488)
        assert.equal(qau2(ds(512), 999_488) + 999_488, 1_000_000)
        assert.equal(getDisplayCeiling(bound(ds(1_025))), 988_975)
    })

    it("Claude 4.5+ on anthropic: Core leaves v1's 4,000 and 16,000 at the 986,000/974,000 lines; the unlowered line left 1,024 and 6,000", () => {
        assert.equal(getDisplayCeiling(bound(CLAUDE)), 990_000)
        assert.deepEqual([qau2(CLAUDE, 986_000), qau2(CLAUDE, 974_000)], [4_000, 16_000])
        assert.deepEqual([v1Room(CLAUDE, "lenient", 996_000), v1Room(CLAUDE, "lenient", 984_000)], [4_000, 16_000])
        assert.equal(qau2(CLAUDE, 990_000), 1_024, "at the boundary, Core's minimum (v1 left nothing there)")
        assert.deepEqual([qau2(CLAUDE, 996_000), qau2(CLAUDE, 984_000)], [1_024, 6_000], "the unlowered 3.x lines")
    })

    it("DeepSeek (strict): the R-108 reserve is R-118's strict case, 32,000, 36,000 and 48,000 at its lines", () => {
        assert.deepEqual([qau2(DS_GO, 958_000), qau2(DS_GO, 954_000), qau2(DS_GO, 942_000)], [32_000, 36_000, 48_000])
        assert.deepEqual([qau2(DS_GO, 996_000), qau2(DS_GO, 984_000)], [1_024, 6_000], "the unlowered 3.x lines")
    })

    it("the reserve is the reference reply room plus Core's 1% headroom, as Core floors it", () => {
        for (const family of ["strict", "separate", "unknown"] as const) {
            assert.equal(replyRoomReserve(family, 1_000_000, 1_000_000, 384_000), 42_000)
            assert.equal(replyRoomReserve(family, 1_048_576, 1_048_576, 393_216), 42_486)
            assert.equal(replyRoomReserve(family, 200_000, 200_000, 32_000), 34_000)
            assert.equal(replyRoomReserve(family, 1_000_000, 1_000_000, 8_000), 18_000, "a catalog output below 32,000 is all Core requests")
            assert.equal(replyRoomReserve(family, 1_000_000, 1_000_000, undefined), 42_000, "unknown output takes Core's 32,000 fallback")
            assert.equal(replyRoomReserve(family, 1_000_000, 1_000_000, 0), 42_000)
        }
        // Q-AX: a separate budget ICM states needs no reserve at any output; Core fits the requested output without
        // subtracting input. Unclaimed (Antigravity) it keeps the reserve above; a claim on any other family changes nothing.
        for (const output of [undefined, 0, 512, 1_024, 1_025, 8_000, 32_000, 65_536, 393_216])
            for (const [context, window] of [[1_048_576, 1_048_576], [1_000_000, 1_000_000], [200_000, 200_000], [1_000_000, 960_000]]) {
                assert.equal(replyRoomReserve("separate", context, window, output, true), null, `separate claimed ${context}/${window}/${output}`)
                for (const family of ["strict", "unknown", "lenient"] as const)
                    assert.equal(replyRoomReserve(family, context, window, output, true), replyRoomReserve(family, context, window, output), `${family} ignores a claim`)
            }
        assert.equal(replyRoomReserve("lenient", 1_000_000, 1_000_000, 128_000), 10_000, "v1 left nothing at the window")
        assert.equal(replyRoomReserve("lenient", 1_000_000, 960_000, 128_000), 42_000, "v1 left min(32,000, 40,000)")
        assert.equal(replyRoomReserve("lenient", 1_000_000, 990_000, 128_000), 20_000, "v1 left 10,000")
        assert.equal(replyRoomReserve("lenient", 200_000, 200_000, 64_000), 2_000)
        // Core's 1,024 minimum: a request at or below it is never cut by the fit.
        for (const output of [512, 1_024]) {
            assert.equal(replyRoomReserve("lenient", 1_000_000, 1_000_000, output), null)
            assert.equal(replyRoomReserve("separate", 1_000_000, 1_000_000, output), null)
            assert.equal(replyRoomReserve("strict", 1_000_000, 1_000_000, output), output, "input plus the request must fit")
            assert.equal(replyRoomReserve("unknown", 1_000_000, 1_000_000, output), output)
        }
        assert.equal(replyRoomReserve("lenient", 1_000_000, 1_000_000, 1_025), 10_000)
        assert.equal(replyRoomReserve("strict", 1_000_000, 1_000_000, 1_025), 11_025)
    })

    it("families come from the established provider behaviours; anything else is unknown (conservative)", () => {
        const family = (providerId: string, modelId: string, apiModelId?: string | null) => replyRoomFamily({ providerId, modelId, apiModelId })
        assert.equal(family("anthropic", "claude-opus-5-5"), "lenient")
        assert.equal(family("anthropic", "opus-5-5", "claude-opus-5-5"), "lenient", "the API ID names the model")
        assert.equal(family("anthropic", "opus-5-5", null), "unknown")
        assert.equal(family("anthropic", "claude-sonnet-4-5-20250929"), "lenient")
        assert.equal(family("anthropic", "claude-haiku-4-5"), "lenient")
        assert.equal(family("Anthropic", "CLAUDE-OPUS-4-8"), "lenient")
        assert.equal(family("anthropic", "claude-opus-4-1"), "strict", "earlier Claude returns a validation error")
        assert.equal(family("anthropic", "claude-opus-4-20250514"), "strict", "a release date is not read as a minor")
        assert.equal(family("anthropic", "claude-3-7-sonnet-latest"), "strict")
        assert.equal(family("github-copilot", "claude-opus-5.5"), "unknown", "Claude through another provider's route")
        assert.equal(family("google", "gemini-4-argon"), "lenient")
        assert.equal(family("google", "antigravity-gemini-4-argon-high"), "lenient")
        assert.equal(family("google", "gemini-3.8-flash"), "separate")
        assert.equal(family("google", "antigravity-gemini-3.8-flash-high"), "separate")
        assert.equal(family("google", "gemini-2.5-pro"), "separate")
        assert.equal(family("google", "gemini-2.0-flash"), "unknown")
        assert.equal(family("google", "gemini-5-pro"), "unknown", "not established")
        assert.equal(family("opencode", "gemini-3.1-pro"), "unknown")
        assert.equal(family("opencode-go", "deepseek-v4.1-flash"), "strict")
        assert.equal(family("my-gateway", "fast", "deepseek-flash"), "strict")
        assert.equal(family("deepseek", "anything"), "strict")
        assert.equal(family("openai", "gpt-6.1-sol"), "unknown")
        assert.equal(replyRoomFamily(null), "unknown")
    })

    it("Q-AU alone left Core's estimate fit binding below ICM's figure; Q-AU2 fits the figure itself (frozen formula)", () => {
        // room_e = floor(0.99W) − M − ceil(1.15 E); with M + E = F at DeepSeek's boundary 958,000: 32,000 − ceil(0.15 E).
        const fit = (measured: number, estimated: number) => outputLimit({ context: 1_000_000, output: 384_000 }, { measured, estimated }, WINDOW_HEADROOM)
        assert.equal(fit(958_000 - 20_000, 20_000), 29_000)
        assert.equal(fit(958_000 - 100_000, 100_000), 17_000)
        assert.equal(fit(958_000 - 200_000, 200_000), 2_000)
        assert.equal(fit(0, 958_000), 1_024, "no measured anchor (first request after a provider switch, or after an errored turn)")
        // Q-AU2: the owner's figure replaces Core's default, whatever the estimate.
        assert.equal(qau2(DS_GO, 958_000), 32_000)
    })
})

describe("ICM 3.x reply room — the DeepSeek reserve (R-108), every DeepSeek-family route", () => {
    /** [route, expected line]: floor(0.99 × context) − min(output || 32_000, 32_000), or the input limit when lower. */
    const DEEPSEEK: Array<[Route, number]> = [
        [DS_GO, 958_000],
        [DS_DIRECT, 1_006_090],
        [{ providerId: "deepseek", modelId: "deepseek-v4-pro", context: 1_048_576, output: 393_216 }, 1_006_090],
        [{ providerId: "openrouter", modelId: "deepseek/deepseek-v4.1-flash", context: 1_048_576, output: 943_718 }, 1_006_090],
        [{ providerId: "nebius", modelId: "deepseek-ai/DeepSeek-V4.1-Flash", context: 1_048_000, output: 1_048_000 }, 1_005_520],
        [{ providerId: "moark", modelId: "DeepSeek-V4-Flash", context: 1_000_000, output: 384_000 }, 958_000],
        [{ providerId: "opencode", modelId: "deepseek-v4.1-flash-free", context: 200_000, output: 32_000 }, 166_000],
        // A custom provider alias recognized only through the request's API model ID.
        [{ providerId: "my-gateway", modelId: "fast", apiModelId: "deepseek-flash", context: 1_048_576, output: 393_216 }, 1_006_090],
        // The provider name alone, in any case.
        [{ providerId: "DEEPSEEK", modelId: "fast", context: 1_048_576, output: 393_216 }, 1_006_090],
        // Catalog output below 32K: Core requests only that, so only that is reserved.
        [{ providerId: "deepinfra", modelId: "deepseek-ai/DeepSeek-V4-Pro", context: 1_048_576, output: 16_384 }, 1_021_706],
        [{ providerId: "vercel", modelId: "deepseek/deepseek-v3.2", context: 128_000, output: 8_000 }, 118_720],
        // Unknown catalog output (0): Core's 32K fallback.
        [{ providerId: "poe", modelId: "novita/deepseek-v3.2", context: 128_000, output: 0 }, 94_720],
        // v2 departure from v1: an input limit equal to the context is narrowed, because Core fits output against the context.
        [{ providerId: "nano-gpt", modelId: "deepseek/deepseek-v4-flash", context: 1_048_576, input: 1_048_576, output: 384_000 }, 1_006_090],
        // An input limit below the reserved ceiling stays the boundary.
        [{ providerId: "standardcompute", modelId: "deepseek/deepseek-v4.1-flash", context: 1_000_000, input: 850_000, output: 50_000 }, 850_000],
    ]

    it("is floor(0.99 × context) − min(output, 32K) for display, the compaction-off boundary and the late-floor window", () => {
        for (const [route, expected] of DEEPSEEK) {
            const state = bound(route)
            assert.equal(isDeepSeekFamilyRoute(state.modelLimitsFor), true, `PREMISE: ${label(route)} is DeepSeek-family`)
            assert.equal(replyRoomFamily(identity(route)), "strict", label(route))
            assert.equal(getDisplayCeiling(state), expected, `ceiling ${label(route)}`)
            assert.equal(getEffectiveInputBoundary(state, config(false)), expected, `boundary ${label(route)}`)
            assert.equal(floorWindow(state), expected, `late-floor window ${label(route)}`)
            assert.equal(baseBoundary(state, config(false)), coreInput(route), `PREMISE: the base boundary was the host window for ${label(route)}`)
        }
    })
})

describe("ICM 3.x reply room — the serving model governs (CP-ctx-074 N-3)", () => {
    const OPUS55_ALIAS: Route = { providerId: "anthropic", modelId: "opus-5-5", apiModelId: "claude-opus-5-5", context: 1_000_000, output: 128_000 }
    const OPUS5_ALIAS: Route = { providerId: "anthropic", modelId: "opus-5", apiModelId: "claude-opus-5", context: 1_000_000, output: 128_000 }

    it("the serving request's family decides, never a stale modelLimitsFor", () => {
        // As the context hook or assembly fallback leaves it: serving set, modelLimitsFor still the other model's.
        const claude = bound(DS_GO, { serving: CLAUDE })
        assert.equal(getDisplayCeiling(claude), 990_000, "Claude serving: lenient, not DeepSeek's strict")
        assert.equal(getEffectiveInputBoundary(claude, config(false)), 990_000)
        assert.equal(floorWindow(claude), 990_000)
        assert.equal(floorNeed({ mode: "late", projected: 990_000 } as any, config(false), floorWindow(claude)), 16_000,
            "the Claude request's late floor recovers to its own target, 974,000")
        const deepSeek = bound(CLAUDE, { serving: DS_GO })
        assert.equal(getDisplayCeiling(deepSeek), 958_000, "DeepSeek serving: strict, not Claude's lenient")
        assert.equal(floorNeed({ mode: "late", projected: 990_000 } as any, config(false), floorWindow(deepSeek)), 48_000)
    })

    it("a stale non-DeepSeek modelLimitsFor does not hide a named DeepSeek serving request", () => {
        const state = bound(DS_GO, { limitsFor: CLAUDE_GO })
        assert.equal(getDisplayCeiling(state), 958_000)
        assert.equal(getEffectiveInputBoundary(state, config(false)), 958_000)
        assert.equal(floorNeed({ mode: "late", projected: 970_000 } as any, config(false), floorWindow(state)), 28_000,
            "the DeepSeek late floor recovers to its own recovery target, 942,000")
    })

    it("the helper trusts a cached API model ID only for its own tuple; producers bind the current one", () => {
        assert.equal(getDisplayCeiling(bound(OPUS55_ALIAS)), 990_000, "the alias is lenient through its API ID")
        // An API ID cached for another tuple belongs to that request, so the helper does not borrow it: the alias alone
        // establishes no family, which is the conservative line. Recognizing this request's API ID is each producer's
        // duty: `prepare`, cold selection and (review D-1) the survival clone bind modelLimitsFor from this attempt.
        assert.equal(getDisplayCeiling(bound(OPUS55_ALIAS, { limitsFor: OPUS5_ALIAS })), 958_000)
        // The safety direction: an unmatched API ID only ever costs room. A DeepSeek alias stays reserved either way.
        const alias: Route = { providerId: "my-gateway", modelId: "fast", apiModelId: "deepseek-flash", context: 1_048_576, output: 393_216 }
        const other: Route = { providerId: "my-gateway", modelId: "other", apiModelId: "claude-opus-5-5", context: 1_048_576, output: 393_216 }
        assert.equal(getDisplayCeiling(bound(alias)), 1_006_090)
        assert.equal(getDisplayCeiling(bound(alias, { limitsFor: other })), 1_006_090)
    })

    it("with no serving model nothing narrows: v2 binds the limits and the serving model together", () => {
        for (const route of [DS_GO, CLAUDE, GLM]) {
            const state = bound(route, { serving: null })
            assert.equal(replyRoomCeiling(state), null, label(route))
            assert.equal(getDisplayCeiling(state), coreInput(route), label(route))
        }
        assert.equal(getDisplayCeiling(bound(DS_GO, { serving: null, limitsFor: null })), 1_000_000)
    })

    it("an unknown, non-finite or exhausted context leaves the base ceiling", () => {
        const unknown = bound(DS_GO)
        unknown.modelContextLimit = undefined
        unknown.modelInputLimit = undefined
        assert.equal(replyRoomCeiling(unknown), null)
        assert.equal(getDisplayCeiling(unknown), 0)
        const infinite = bound(DS_GO)
        infinite.modelContextLimit = Number.POSITIVE_INFINITY
        assert.equal(replyRoomCeiling(infinite), null)
        // An OCR route whose output equals its context: no positive ceiling, so the base stands.
        const ocr = bound({ providerId: "regolo-ai", modelId: "deepseek-ocr-2", context: 4_000, output: 4_000 })
        assert.equal(replyRoomCeiling(ocr), null)
        assert.equal(getDisplayCeiling(ocr), 4_000)
    })

    it("compaction on or unset: the boundary never exceeds the route's reply-room line", () => {
        for (const compactionAuto of [true, undefined]) {
            for (const [route, line] of [[DS_GO, 958_000], [CLAUDE, 990_000]] as const) {
                assert.equal(getEffectiveInputBoundary(bound(route, { ceiling: 850_000 }), config(compactionAuto)), 850_000, "Core's ceiling is lower")
                assert.equal(getEffectiveInputBoundary(bound(route), config(compactionAuto)), line, "unknown Core ceiling (Infinity)")
                const noUsable = bound(route)
                noUsable.contextAwareness.usableCapacity = null
                assert.equal(getEffectiveInputBoundary(noUsable, config(compactionAuto)), line)
            }
        }
    })
})

describe("ICM 3.x reply room — the status line agrees with the floor", () => {
    const parse = (line: string) => {
        const match = /\[context: ~?([\d.]+)K\/([\d.]+)K tokens \(~?(\d+)%\) \| ~([\d.]+)K before model input limit/.exec(line)
        assert.ok(match, `status line: ${line}`)
        return match!.slice(1).map(Number)
    }

    it("each route shows the line a prompt can reach, and used + headroom = limit", () => {
        for (const [route, limit, pct] of [[DS_GO, 958, 94], [CLAUDE, 990, 91], [GLM, 958, 94], [GPT, 922, 98]] as const) {
            const [used, shown, shownPct, headroom] = parse(formatContextFigure(bound(route, { tokens: 900_000 }), config(false)))
            assert.deepEqual([shown, shownPct], [limit, pct], label(route))
            assert.equal(Math.round((used + headroom) * 10), Math.round(shown * 10), label(route))
        }
    })

    it("with the production config (v2 activation captures compaction off), used + headroom = the shown line whatever Core's ceiling", () => {
        // The real activation path is tested in host-v2-activation.test.ts (CP-ctx-074 §2.8), each family included.
        for (const [route, limit] of [[DS_GO, 958], [CLAUDE, 990]] as const) for (const ceiling of [850_000, Number.POSITIVE_INFINITY]) {
            const [used, shown, , headroom] = parse(formatContextFigure(bound(route, { tokens: 800_000, ceiling }), config(false)))
            assert.equal(shown, limit, `${label(route)} Core ceiling ${ceiling}`)
            assert.equal(Math.round((used + headroom) * 10), Math.round(shown * 10), `used + headroom = limit (${label(route)}, Core ceiling ${ceiling})`)
        }
    })
})

describe("ICM 3.x reply room — every unaffected route equals the frozen base", () => {
    /** Routes where Core's fit already leaves v1's reply room at ICM's lines: their input limit is low enough. */
    const unaffected: Route[] = [
        GPT, GPT_CONFIG,
        { providerId: "openai", modelId: "gpt-5.5", context: 1_050_000, input: 922_000, output: 128_000 },
        { providerId: "github-copilot", modelId: "gpt-6-astra", context: 1_050_000, input: 922_000, output: 128_000 },
        { providerId: "opencode-go", modelId: "gpt-6-luna", context: 1_050_000, input: 922_000, output: 128_000 },
        { providerId: "openai", modelId: "gpt-5.6-sol", context: 400_000, input: 272_000, output: 128_000 },
        { providerId: "openai", modelId: "gpt-5.5-mini", context: 400_000, input: 272_000, output: 128_000 },
        { providerId: "github-copilot", modelId: "claude-opus-5", context: 1_000_000, input: 936_000, output: 64_000 },
        { providerId: "anthropic", modelId: "claude-opus-5-5", context: 1_000_000, input: 950_000, output: 128_000 },
        { providerId: "standardcompute", modelId: "deepseek/deepseek-v4.1-flash", context: 1_000_000, input: 850_000, output: 50_000 },
        // Q-AX: separate-budget routes need no reserve, so their line is the frozen base in every serving state.
        { providerId: "google", modelId: "gemini-3.8-flash", context: 1_048_576, output: 65_536 },
        { providerId: "google", modelId: "gemini-2.5-pro", context: 1_048_576, output: 65_536 },
    ]
    /** Affected routes, compared only where no request is serving (nothing to reserve for). */
    const affected: Route[] = [CLAUDE, CLAUDE_GO, GLM, DS_GO, DS_DIRECT,
        { providerId: "google", modelId: "antigravity-gemini-3.8-flash-high", context: 1_048_576, output: 65_536 },
        { providerId: "opencode-go", modelId: "kimi-k3", context: 1_048_576, output: 131_072 },
        { providerId: "test", modelId: "model", context: 100_000, input: 90_000, output: 10_000 }]
    const usables = [850_000, Number.POSITIVE_INFINITY, null] as const
    const servings = ["same", "absent", "stale-deepseek-limits"] as const

    it("display ceiling, boundary (compaction off, on, unset), late-floor window and status, across Core ceilings and serving states", () => {
        let compared = 0
        const cases = [...unaffected.flatMap((route) => servings.map((serving) => [route, serving] as const)),
            ...affected.map((route) => [route, "absent"] as const)]
        for (const [route, serving] of cases) for (const usable of usables) {
            const state = serving === "same" ? bound(route)
                : serving === "absent" ? bound(route, { serving: null })
                : bound(route, { limitsFor: DS_GO }) // a stale DeepSeek tuple: the serving model governs
            if (usable === null) state.contextAwareness.usableCapacity = null
            else state.contextAwareness.usableCapacity = usable
            const at = `${label(route)} usable=${usable} serving=${serving}`
            assert.equal(replyRoomCeiling(state), null, `PREMISE: unaffected ${at}`)
            assert.equal(getDisplayCeiling(state), baseDisplayCeiling(state), `ceiling ${at}`)
            assert.equal(floorWindow(state), baseFloorWindow(state), `late-floor window ${at}`)
            for (const compactionAuto of [false, true, undefined]) {
                assert.equal(getEffectiveInputBoundary(state, config(compactionAuto)), baseBoundary(state, config(compactionAuto)),
                    `boundary ${at} compactionAuto=${compactionAuto}`)
                compared++
            }
            const tokens = Math.round(route.context * 0.6)
            state.contextAwareness.lastTokenCount = tokens
            state.contextAwareness.lastTokenCountProvenance = "measured"
            state.contextAwareness.lastUsagePct = Math.round(tokens / baseDisplayCeiling(state) * 100)
            // The whole figure under the production config (v2 activation captures compaction off), built from the
            // frozen helpers; used + headroom then equals the shown limit.
            const line = formatContextFigure(state, config(false))
            const pct = Math.round(tokens / baseDisplayCeiling(state) * 100)
            assert.equal(line.slice(line.indexOf("[context:")), `[context: ${formatTopologyTokens(tokens)}/${formatTopologyTokens(baseDisplayCeiling(state))} tokens (${pct}%)` +
                ` | ~${formatTopologyTokens(baseBoundary(state, config(false))! - tokens)} before model input limit]`, `status ${at}`)
        }
        assert.equal(compared, cases.length * usables.length * 3)
        assert.equal(getEffectiveInputBoundary(bound(GPT), config(false)), 922_000)
        assert.equal(getEffectiveInputBoundary(bound(GPT_CONFIG), config(false)), 500_000)
    })
})

describe("ICM 3.x reply room — through the real v2 owner (A3 fixture)", () => {
    const DS_MODEL = { providerID: "opencode-go", id: "deepseek-v4.1-flash" } as any
    /** Same provider, same token counter as DeepSeek: identical history gives an identical figure. */
    const GLM_MODEL = { providerID: "opencode-go", id: "glm-5.3-flash" } as any
    const CLAUDE_MODEL = { providerID: "anthropic", id: "claude-opus-5-5" } as any
    /** Recoverable read output of roughly `tokens` tokens under the fixture's legacy counter (~2 per repeat). */
    const text = (tokens: number) => "overflow output ".repeat(Math.ceil(tokens / 2))
    const lines = (projection: any) => [projection.effectiveBoundary, projection.triggerThreshold, projection.recoveryTarget]

    /** A reading at 938,000 plus one newer ~22K read: above the 954,000 trigger, below the old 996,000 one. */
    async function inGap(model: any) {
        const { createA3Fixture, tool } = await import("./host-v2-a3-phaseb-fixture")
        const h = await createA3Fixture({ carrier: "allow", initialTotal: 938_000, model })
        await h.complete("msg_ds_read", undefined, [tool("call_ds_read", text(22_000))])
        const step = await h.prepare("msg_ds_request", 0, { finish: false })
        return { h, step, projection: h.services.accounting.getFrame(h.sid)?.projection as any }
    }

    it("DeepSeek: the kernel projects to 958,000 and the prepare floor withholds inside the old gap", async () => {
        const { h, step, projection } = await inGap(DS_MODEL)
        try {
            assert.equal(h.state().modelOutputLimit, undefined, "PREMISE: the fixture's Core reports output 0 (unknown)")
            assert.deepEqual(lines(projection), [958_000, 954_000, 942_000])
            assert.ok(step.projection.figure > 954_000 && step.projection.figure < 996_000,
                `PREMISE: the figure ${step.projection.figure} sits between the new and old triggers`)
            assert.equal(step.projection.overTrigger, true)
            assert.equal((await h.floor(step)).floor.accepted, "commit")
            const after = await h.prepare("msg_ds_request", 0, { promote: false, finish: false })
            assert.equal(h.state().overflowWithheldCallIds.has("call_ds_read"), true)
            assert.ok(after.projection.figure <= 942_000, `recovered to ${after.projection.figure} <= 942,000`)
        } finally { await h.close() }
    })

    it("GLM (family unknown, the same counter and figure) gets DeepSeek's line; Claude (lenient) keeps 990,000 and is under its trigger", async () => {
        {
            const { h, step, projection } = await inGap(GLM_MODEL)
            try {
                assert.deepEqual(lines(projection), [958_000, 954_000, 942_000])
                assert.ok(step.projection.figure > 954_000 && step.projection.figure < 986_000, `PREMISE: GLM figure ${step.projection.figure}`)
                assert.equal(step.projection.overTrigger, true)
            } finally { await h.close() }
        }
        const { h, step, projection } = await inGap(CLAUDE_MODEL)
        try {
            assert.deepEqual(lines(projection), [990_000, 986_000, 974_000])
            assert.ok(step.projection.figure > 954_000 && step.projection.figure < 986_000, `PREMISE: Claude figure ${step.projection.figure}`)
            assert.equal(step.projection.overTrigger, false, "Core calls no floor: nothing is withheld")
            const after = await h.prepare("msg_ds_request", 0, { promote: false, finish: false })
            assert.equal(h.state().overflowWithheldCallIds.size, 0)
            assert.equal(after.projection.figure, step.projection.figure)
        } finally { await h.close() }
    })

    it("the status line from the real producer shows each route's line", async () => {
        const { createA3Fixture } = await import("./host-v2-a3-phaseb-fixture")
        for (const [model, limit] of [[DS_MODEL, "958.0K"], [GLM_MODEL, "958.0K"], [CLAUDE_MODEL, "990.0K"]] as const) {
            const h = await createA3Fixture({ carrier: "allow", initialTotal: 600_000, model })
            try {
                await h.prepare("msg_status_request", 0, { finish: false })
                const line = formatContextFigure(h.state(), h.config)
                const match = /\[context: ~?([\d.]+)K\/([\d.]+)K tokens \(~?(\d+)%\) \| ~([\d.]+)K before model input limit/.exec(line)
                assert.ok(match, `status line: ${line}`)
                const [used, shown, pct, headroom] = match!.slice(1).map(Number)
                assert.equal(`${shown.toFixed(1)}K`, limit, `${model.id}: ${line}`)
                assert.equal(Math.round((used + headroom) * 10), Math.round(shown * 10), `${model.id}: used + headroom = limit`)
                assert.ok(Math.abs(pct - used / shown * 100) <= 1, `${model.id}: percentage over the shown limit`)
            } finally { await h.close() }
        }
    })

    it("the late floor recovers each request to its own target: DeepSeek and GLM to 942,000, Claude to 974,000", async () => {
        const { createA3Fixture, tool } = await import("./host-v2-a3-phaseb-fixture")
        const result: Record<string, { figure: number; after: number; window: number | undefined }> = {}
        for (const model of [DS_MODEL, GLM_MODEL, CLAUDE_MODEL]) {
            const h = await createA3Fixture({ carrier: "allow", initialTotal: 930_000, model })
            try {
                // Five ~12K reads in separate rows, so withholding can stop at whatever its need requires.
                for (const n of [1, 2, 3, 4, 5]) await h.complete(`msg_late_${n}`, undefined, [tool(`call_late_${n}`, text(12_000))])
                const step = await h.prepare("msg_late_request", 0, { finish: false })
                const window = floorWindow(h.state())
                assert.equal((await h.floor(step, "late")).floor.accepted, "commit", model.id)
                const again = await h.prepare("msg_late_request", 1, { promote: false, finish: false })
                result[model.id] = { figure: step.projection.figure, after: again.projection.figure, window }
            } finally { await h.close() }
        }
        const ds = result[DS_MODEL.id], glm = result[GLM_MODEL.id], claude = result[CLAUDE_MODEL.id]
        assert.deepEqual([ds.window, glm.window, claude.window], [958_000, 958_000, 990_000])
        assert.ok(Math.abs(ds.figure - glm.figure) < 100 && ds.figure > 975_000, `PREMISE: one declined figure (${ds.figure}, ${glm.figure})`)
        assert.ok(claude.figure > 990_000, `PREMISE: Claude declined above its line (${claude.figure})`)
        assert.ok(ds.after <= 942_000 && glm.after <= 942_000, `DeepSeek ${ds.after} and GLM ${glm.after} recovered to 942,000`)
        assert.ok(claude.after <= 974_000 && claude.after > 942_000, `Claude recovered to its own target 974,000 (${claude.after}), keeping more`)
    })
})

describe("ICM 3.x reply room — producers bind this request's API identity (review D-1)", () => {
    const CAPACITY = { context: 1_000_000, input: 1_000_000, output: 384_000, auto: false, buffer: 0, ceiling: 850_000 }
    type Facts = { model: { providerID: string; id: string }; apiModelID: string }
    /** Lenient only through its API ID (Gemini 4); an unregistered Google model uses the legacy counter. */
    const GEMINI4_ALIAS: Facts = { model: { providerID: "google", id: "gem-b" }, apiModelID: "gemini-4-argon" }

    /**
     * The actual `project` path when Core stops waiting for this request's preparation (ordpath2 survival): the
     * preparation is held inside its population read for the switched model, before it binds anything, so `project`
     * past its waiting share counts the request whole on `accounting.ts` `unestablished`'s valuation clone.
     */
    async function unestablished(previous: Facts, next: Facts) {
        const { setup, logger, id, usage, request } = await import("./instruments/icm3-accounting-fixture")
        const { createIcmV2Accounting } = await import("../lib/host/v2/accounting")
        const { markIcmHookStart } = await import("../lib/host/v2/state-commit")
        const { SESSION } = await import("../.c0/packages/core/test/acf/context/suite")
        const t = await setup({ tokens: usage(20_000) }, "x".repeat(20_000))
        let armed = false, release!: () => void, entered!: () => void
        const gate = new Promise<void>((resolve) => { release = resolve })
        const inside = new Promise<void>((resolve) => { entered = resolve })
        const context = { ...t.fake.domain, view: async (...args: any[]) => {
            if (armed && args[1]?.boundary?.id === next.model.id) { armed = false; entered(); await gate }
            return (t.fake.domain.view as any)(...args)
        } }
        const accounting = createIcmV2Accounting({ context: context as any, getSlot: () => t.slot, config: t.config, logger })
        await accounting.preRender({ ...t.f, ...previous, capacity: CAPACITY } as any)
        armed = true
        const facts = { ...t.f, ...next, capacity: CAPACITY } as any
        const preparing = accounting.preRender(facts)
        try {
            await inside
            const live = structuredClone(t.slot.policy!.modelLimitsFor)
            const input = { ...facts, assistantMessageID: id("next"), attempt: 0, request: request([t.a, t.b, t.r]), sources: t.sources }
            markIcmHookStart(input, performance.now() - 60) // the owner hook already spent its waiting share
            await accounting.project(input)
            const projection = accounting.getFrame(SESSION)!.projection!
            return { live, boundary: [projection.effectiveBoundary, projection.triggerThreshold, projection.recoveryTarget] }
        } finally { release(); await preparing }
    }

    it("an unfinished preparation after a switch to an API-only lenient alias projects to its own line", async () => {
        const { live, boundary } = await unestablished(
            { model: { providerID: "google", id: "gem-a" }, apiModelID: "gemini-3.8-flash" }, GEMINI4_ALIAS)
        assert.deepEqual(live, { providerId: "google", modelId: "gem-a", apiModelId: "gemini-3.8-flash" },
            "PREMISE: the live cached identity is still the previous request's")
        assert.deepEqual(boundary, [990_000, 986_000, 974_000], "Gemini 4 through its API ID, not an unknown alias's 958,000")
    })

    it("CONTROL: a switch from a lenient alias to an unrecognized one takes the conservative line", async () => {
        const { live, boundary } = await unestablished(GEMINI4_ALIAS, { model: { providerID: "google", id: "gem-c" }, apiModelID: "custom-model" })
        assert.equal(live?.apiModelId, "gemini-4-argon", "PREMISE: the live cached API identity is lenient")
        assert.deepEqual(boundary, [958_000, 954_000, 942_000])
    })

    it("no preparation at all: project counts an alias request whole against its own family's trigger", async () => {
        // The review's reproduction (2026-11-09T02-05 review, D-1): a fresh accounting instance on a slot bound to Claude.
        const { createA3Fixture } = await import("./host-v2-a3-phaseb-fixture")
        const { createIcmV2Accounting } = await import("../lib/host/v2/accounting")
        const { logger } = await import("./instruments/icm3-accounting-fixture")
        const h = await createA3Fixture({ carrier: "refuse", model: { providerID: "anthropic", id: "claude-opus-5-5" } as any })
        try {
            const step = await h.prepare("msg_previous", 0, { finish: false })
            const accounting = createIcmV2Accounting({ context: h.context, getSlot: h.entry, config: h.config, logger, now: () => 0 })
            // Word text, on which each counter is linear. Since F-3 (a) the request is counted whole in the currency of its
            // own API identity (`accounting.ts` `wholeRequestCounter(valuation, ownModel(input))`): the Claude API ID's
            // qualified counter for the alias, the route's incumbent `claude2x1.35` for the unrecognized one. So the two
            // aliases no longer price one request alike, and each is sized in its own currency to sit between the triggers.
            let calls = 0
            const answer = async (facts: Facts, repeats: number) => accounting.project({ ...step.f, capacity: CAPACITY,
                assistantMessageID: `msg_survival_${++calls}` as any, attempt: 0, sources: step.sources,
                request: { ...step.request, system: [{ type: "text", text: "overflow output ".repeat(repeats) }] }, ...facts } as any)
            const between = async (facts: Facts) => {
                const [a, b] = [await answer(facts, 100_000), await answer(facts, 200_000)]
                const per = (b.figure - a.figure) / 100_000, base = a.figure - per * 100_000
                return { small: a, sized: await answer(facts, Math.round((970_000 - base) / per)) }
            }
            const ALIAS: Facts = { model: { providerID: "anthropic", id: "opus-5-5" }, apiModelID: "claude-opus-5-5" }
            const CUSTOM: Facts = { model: { providerID: "anthropic", id: "opus-5-5" }, apiModelID: "custom-model" }
            const [alias, custom] = [await between(ALIAS), await between(CUSTOM)]
            assert.notEqual(alias.small.figure, custom.small.figure, "PREMISE: each API identity counts in its own currency (F-3 (a))")
            for (const [name, row] of [["alias", alias.sized], ["custom", custom.sized]] as const)
                assert.ok(row.figure > 954_000 && row.figure < 986_000, `PREMISE: ${name} figure ${row.figure} between the two triggers`)
            assert.deepEqual([alias.sized.overTrigger, custom.sized.overTrigger], [false, true],
                "the alias's API ID makes it lenient (986,000); the unrecognized one is strict (954,000)")
            assert.deepEqual(h.state().modelLimitsFor, { providerId: "anthropic", modelId: "claude-opus-5-5", apiModelId: "claude-opus-5-5" },
                "the valuation clone publishes nothing to the live policy")
        } finally { await h.close() }
    })
})

describe("ICM 3.x reply room — Q-AX: the separate output budget is stated in the project answer (CP-ocp-097 §17.42)", () => {
    const GEMINI3 = { providerID: "google", id: "gemini-3.8-flash" } as any
    const ANTIGRAVITY = { providerID: "google", id: "antigravity-gemini-3.8-flash-high" } as any
    const GEMINI4 = { providerID: "google", id: "gemini-4-argon" } as any
    const DS_MODEL = { providerID: "opencode-go", id: "deepseek-v4.1-flash" } as any
    const CLAUDE_MODEL = { providerID: "anthropic", id: "claude-opus-5-5" } as any
    const GLM_MODEL = { providerID: "opencode-go", id: "glm-5.3-flash" } as any
    /** Q-AX's managed refit with the separate claim (frozen formula): the requested output, no input subtracted. */
    const qax = (route: Route, _figure: number) => requested(route)

    it("first-party Gemini 3/2.5 states it (not Antigravity, not an unrecognized API ID); strict, lenient and unknown routes never do", () => {
        const states = (providerId: string, modelId: string, apiModelId?: string | null) => separateOutputBudget({ providerId, modelId, apiModelId })
        for (const [providerId, modelId] of [["google", "gemini-3.8-flash"], ["google", "gemini-2.5-pro"], ["Google", "GEMINI-3-PRO"]])
            assert.equal(states(providerId, modelId), true, `${providerId}/${modelId}`)
        assert.equal(states("google", "gem-a", "gemini-3.8-flash"), true, "through the request's API ID")
        // Antigravity (director option (a)): the premise is assumed, so no claim, by model ID or API ID, in any case.
        for (const [modelId, apiModelId] of [["antigravity-gemini-3.8-flash-high", null], ["ANTIGRAVITY-GEMINI-3-PRO", null],
            ["gem-x", "antigravity-gemini-3.8-flash-high"], ["antigravity-gemini-3.8-flash-high", "gemini-3.8-flash"]] as const) {
            assert.equal(replyRoomFamily({ providerId: "google", modelId, apiModelId }), "separate", `PREMISE: ${modelId}/${apiModelId} is the separate family`)
            assert.equal(states("google", modelId, apiModelId), false, `antigravity ${modelId}/${apiModelId}`)
        }
        for (const [providerId, modelId] of [["google", "gemini-4-argon"], ["google", "antigravity-gemini-4-argon-high"], ["google", "gemini-2.0-flash"],
            ["opencode", "gemini-3.1-pro"], ["opencode-go", "deepseek-v4.1-flash"], ["deepseek", "deepseek-flash"], ["anthropic", "claude-opus-5-5"],
            ["anthropic", "claude-opus-4-1"], ["opencode-go", "glm-5.3-flash"], ["openai", "gpt-6.1-sol"], ["opencode", "kimi-k3"]])
            assert.equal(states(providerId, modelId), false, `${providerId}/${modelId}`)
        assert.equal(states("google", "gem-b", "gemini-4-argon"), false, "a lenient API ID behind a Google alias")
        // Review M-1: an explicit API ID names the backing model, so a configured Gemini name over an unrecognized backing
        // ID claims nothing, though the family read falls back to the model ID; an empty API ID is the model ID.
        for (const api of ["custom-model", "gemini-flash-latest", "gemini"]) {
            assert.equal(replyRoomFamily({ providerId: "google", modelId: "gemini-3.8-flash", apiModelId: api }), "separate", `PREMISE: ${api} falls back to the model ID`)
            assert.equal(states("google", "gemini-3.8-flash", api), false, `unrecognized API ID ${api}`)
        }
        assert.equal(states("google", "gemini-3.8-flash", ""), true, "an empty API ID is no backing identity")
        assert.equal(states("google", "custom", "gemini-2.5-pro"), true, "a Gemini 2.5 API ID behind a custom name")
        const custom: Route = { providerId: "google", modelId: "gemini-3.8-flash", apiModelId: "custom-model", context: 1_048_576, output: 65_536 }
        assert.equal(replyRoomCeiling(bound(custom)), 1_006_090, "an unclaimed separate route keeps R-118's reserve")
        assert.equal(separateOutputBudget(null), false)
        for (const [route, family] of TABLE)
            assert.equal(separateOutputBudget(identity(route)), family === "separate" && !route.modelId.startsWith("antigravity-"), label(route))
    })

    it("Core's Q-AX fit gives first-party Gemini 3.8 its whole 65,536 at any figure, and ICM's line stays at the window", () => {
        const route: Route = { providerId: "google", modelId: "gemini-3.8-flash", context: 1_048_576, output: 65_536 }
        for (const figure of [0, 500_000, 983_040, 1_000_000, 1_032_576, 1_044_576, 1_048_576]) assert.equal(qax(route, figure), 65_536, `figure ${figure}`)
        const state = bound(route)
        assert.deepEqual([getDisplayCeiling(state), getEffectiveInputBoundary(state, config(false)), floorWindow(state), replyRoomCeiling(state)],
            [1_048_576, 1_048_576, 1_048_576, null])
        // Without the claim (Q-AU2 alone) the unlowered line left Core's 1,024 minimum at the trigger: the reason R-118 reserved.
        assert.deepEqual([qau2(route, 1_044_576), qau2(route, 1_032_576)], [1_024, 5_514])
    })

    it("Antigravity Gemini 3.8 keeps R-118's reserve: line 1,006,090, Q-AU2 leaves 32,000, 36,000 and 48,000", () => {
        const route: Route = { providerId: "google", modelId: "antigravity-gemini-3.8-flash-high", context: 1_048_576, output: 65_536 }
        const state = bound(route)
        assert.deepEqual([getDisplayCeiling(state), getEffectiveInputBoundary(state, config(false)), floorWindow(state), replyRoomCeiling(state)],
            [1_006_090, 1_006_090, 1_006_090, 1_006_090])
        assert.deepEqual([qau2(route, 1_006_090), qau2(route, 1_002_090), qau2(route, 990_090)], [32_000, 36_000, 48_000])
        // And input plus that reply still fits the window, whatever the provider's budget rule turns out to be.
        for (const figure of [1_006_090, 1_002_090, 990_090]) assert.ok(figure + qau2(route, figure) <= 1_048_576)
    })

    it("through the real v2 owner: a prepared request's project answer carries outputBudget only on the separate route", async () => {
        const { createA3Fixture } = await import("./host-v2-a3-phaseb-fixture")
        const seen: Record<string, unknown> = {}
        for (const [model, apiModelID] of [[GEMINI3], [GEMINI3, "custom-model"], [ANTIGRAVITY], [GEMINI4], [DS_MODEL], [CLAUDE_MODEL], [GLM_MODEL]] as [any, string?][]) {
            const h = await createA3Fixture({ carrier: "allow", initialTotal: 600_000, model, ...(apiModelID ? { apiModelID } : {}) })
            try {
                const step = await h.prepare("msg_qax_request", 0, { finish: false })
                const projection = h.services.accounting.getFrame(h.sid)?.projection as any
                assert.ok(step.projection.figure > 0, `PREMISE: ${model.id} answered a figure`)
                const answer = step.projection as { outputBudget?: string }
                seen[apiModelID ? `${model.id} (api ${apiModelID})` : model.id] = { outputBudget: answer.outputBudget ?? null, has: "outputBudget" in answer,
                    boundary: projection.effectiveBoundary }
            } finally { await h.close() }
        }
        assert.deepEqual(seen, {
            "gemini-3.8-flash": { outputBudget: "separate", has: true, boundary: 1_000_000 },
            "gemini-3.8-flash (api custom-model)": { outputBudget: null, has: false, boundary: 958_000 },
            "antigravity-gemini-3.8-flash-high": { outputBudget: null, has: false, boundary: 958_000 },
            "gemini-4-argon": { outputBudget: null, has: false, boundary: 990_000 },
            "deepseek-v4.1-flash": { outputBudget: null, has: false, boundary: 958_000 },
            "claude-opus-5-5": { outputBudget: null, has: false, boundary: 990_000 },
            "glm-5.3-flash": { outputBudget: null, has: false, boundary: 958_000 },
        })
    })

    it("an answer counted whole without a preparation states it from that request's own facts, never the slot's", async () => {
        const { createA3Fixture } = await import("./host-v2-a3-phaseb-fixture")
        const { createIcmV2Accounting } = await import("../lib/host/v2/accounting")
        const { logger } = await import("./instruments/icm3-accounting-fixture")
        const h = await createA3Fixture({ carrier: "refuse", model: CLAUDE_MODEL })
        try {
            const step = await h.prepare("msg_previous", 0, { finish: false })
            const accounting = createIcmV2Accounting({ context: h.context, getSlot: h.entry, config: h.config, logger, now: () => 0 })
            let calls = 0
            const answer = (model: any, apiModelID: string) => accounting.project({ ...step.f, model, apiModelID,
                assistantMessageID: `msg_qax_whole_${++calls}` as any, attempt: 0, sources: step.sources, request: step.request } as any)
            const gemini = await answer({ providerID: "google", id: "gem-a" }, "gemini-3.8-flash")
            const antigravity = await answer({ providerID: "google", id: "gem-b" }, "antigravity-gemini-3.8-flash-high")
            const claude = await answer(CLAUDE_MODEL, "claude-opus-5-5")
            const custom = await answer(GEMINI3, "custom-model")
            assert.ok(gemini.figure > 0 && antigravity.figure > 0 && claude.figure > 0 && custom.figure > 0, "PREMISE: all counted whole")
            assert.deepEqual([(gemini as any).outputBudget, "outputBudget" in antigravity, "outputBudget" in claude, "outputBudget" in custom],
                ["separate", false, false, false])
        } finally { await h.close() }
    })
})

describe("ICM 3.x reply room — native-count late recovery (review D-3)", () => {
    /** Core d449f7bc `acf/context/overflow.ts:13`, verbatim: a generic grammar, not provider-gated. */
    const GENERIC = /`inputs` tokens \+ `max_new_tokens` must be <= (?<limit>\d+)\. Given: (?<input>\d+) `inputs` tokens/i
    const rejection = (input: number, limit = 1_000_000) =>
        `Input validation error: \`inputs\` tokens + \`max_new_tokens\` must be <= ${limit}. Given: ${input} \`inputs\` tokens and 384000 \`max_new_tokens\``
    /** What Core's `counts` (overflow.ts:22-34) returns for that grammar. */
    const counts = (message: string) => {
        const match = GENERIC.exec(message)
        assert.ok(match, message)
        return { input: Number(match!.groups!.input), limit: Number(match!.groups!.limit), unit: "tokens" as const }
    }
    /** The pre-change `floorNeed`, verbatim from 8b75c1d4 `lib/host/v2/floor.ts`. */
    const baseFloorNeed = (input: any, config: any, window?: number): number | null => {
        const cfg = config.contextAwareness.overflowProtection, h = cfg.safetyMargin + cfg.operationalRoom
        const p = input.projected, counts = input.mode === "late" ? input.counts : undefined
        const native = counts && positive(counts.input) && positive(counts.limit) ? counts : undefined
        if (!positive(p)) return native ? Math.ceil(native.input - Math.max(0, Math.min(native.input, native.limit) - h)) : null
        const target = native ? p * (Math.max(0, Math.min(native.input, native.limit) - h) / native.input) :
            Math.max(0, Math.min(p, positive(window) ? window : p) - h)
        return Math.ceil(Math.max(0, p - target))
    }
    /** `floorNeed` as the late floor calls it. */
    const need = (state: any, projected: number, message: string) =>
        floorNeed({ mode: "late", projected, counts: counts(message) } as any, config(false), floorWindow(state), replyRoomCeiling(state) ?? undefined)

    it("the source-matched generic rejection parses to native counts", () => {
        assert.deepEqual(counts(rejection(990_000)), { input: 990_000, limit: 1_000_000, unit: "tokens" })
    })

    it("DeepSeek: native counts recover to the reserved target, with a known and an unknown projection", () => {
        const state = bound(DS_GO)
        const base = baseFloorNeed({ mode: "late", projected: 990_000, counts: counts(rejection(990_000)) }, config(false), baseFloorWindow(state))
        assert.equal(base, 16_000, "PREMISE: before, the native target was 974,000, leaving Core 16,000 of output")
        assert.equal(need(state, 990_000, rejection(990_000)), 48_000, "target 942,000: Core leaves 48,000")
        assert.equal(qau2(DS_GO, 990_000 - 48_000), 48_000)
        assert.equal(need(state, 0, rejection(990_000)), 48_000, "unknown projection: the need in native tokens")
        // The native-to-local conversion stands: ICM counts 900,000 where the provider counts 990,000.
        assert.equal(need(state, 900_000, rejection(990_000)), Math.ceil(900_000 - 900_000 * 942_000 / 990_000))
        // A stricter provider limit stands.
        assert.equal(need(state, 990_000, rejection(990_000, 900_000)), 106_000)
        assert.equal(need(state, 990_000, rejection(990_000, 900_000)),
            baseFloorNeed({ mode: "late", projected: 990_000, counts: counts(rejection(990_000, 900_000)) }, config(false), baseFloorWindow(state)))
    })

    it("every affected route bounds native counts by its own line: Claude at 990,000, GLM at 958,000", () => {
        assert.equal(need(bound(CLAUDE), 995_000, rejection(995_000)), 21_000, "Claude's target 974,000")
        assert.equal(need(bound(CLAUDE), 0, rejection(995_000)), 21_000)
        assert.equal(need(bound(GLM), 995_000, rejection(995_000)), 53_000, "GLM's target 942,000")
        assert.equal(baseFloorNeed({ mode: "late", projected: 995_000, counts: counts(rejection(995_000)) }, config(false), 1_000_000), 16_000,
            "PREMISE: unbounded, both targets were 979,000")
    })

    it("every unaffected route keeps the frozen native arithmetic, including a host window below the native counts", () => {
        let compared = 0
        const routes: Array<[Route, number, number]> = [[GPT, 990_000, 1_050_000], [GPT_CONFIG, 600_000, 628_000],
            [{ providerId: "github-copilot", modelId: "claude-opus-5", context: 1_000_000, input: 936_000, output: 64_000 }, 990_000, 1_000_000]]
        for (const [route, input, limit] of routes) for (const stale of [false, true]) {
            const state = stale ? bound(route, { limitsFor: DS_GO }) : bound(route)
            assert.equal(replyRoomCeiling(state), null, `PREMISE: ${label(route)} unaffected`)
            for (const projected of [input, Math.round(input * 0.9), 0]) for (const message of [rejection(input, limit), rejection(input, Math.round(input * 0.9))]) {
                assert.equal(need(state, projected, message),
                    baseFloorNeed({ mode: "late", projected, counts: counts(message) }, config(false), baseFloorWindow(state)),
                    `${label(route)} stale=${stale} p=${projected} ${message}`)
                compared++
            }
        }
        assert.equal(compared, 3 * 2 * 3 * 2)
        assert.equal(need(bound(GPT), 990_000, rejection(990_000, 1_050_000)), 16_000, "GPT's 922,000 input window does not bound native counts")
        assert.equal(need(bound(GPT_CONFIG), 600_000, rejection(600_000, 628_000)), 16_000, "nor does the configured route's 500,000")
    })

    it("through the real late floor with source-matched counts: DeepSeek and GLM recover to 942,000, Claude to 974,000", async () => {
        const { createA3Fixture, tool } = await import("./host-v2-a3-phaseb-fixture")
        const { eligibleFloorTail } = await import("./host-v2-c0-sessions")
        const models = { ds: { providerID: "opencode-go", id: "deepseek-v4.1-flash" }, glm: { providerID: "opencode-go", id: "glm-5.3-flash" },
            claude: { providerID: "anthropic", id: "claude-opus-5-5" } } as any
        const text = (tokens: number) => "overflow output ".repeat(Math.ceil(tokens / 2))
        const result: Record<string, { figure: number; after: number }> = {}
        // The unknown-projection arm is the helper case above: at this size this fixture's late round with projected 0
        // proposes nothing on every route, because the token quote's budget lapses before its proposal is built
        // (floor.ts "quote expired before its proposal was built", fix4 review B2), whatever the need.
        for (const key of ["ds", "glm", "claude"]) {
            const h = await createA3Fixture({ carrier: "allow", initialTotal: 930_000, model: models[key] })
            try {
                for (const n of [1, 2, 3, 4, 5]) await h.complete(`msg_native_${n}`, undefined, [tool(`call_native_${n}`, text(12_000))])
                const step = await h.prepare("msg_native_request", 0, { finish: false })
                const message = rejection(Math.round(step.projection.figure))
                const late = await h.core.drive.floor({ sessionID: h.sid, revision: h.core.drive.snapshot().revision,
                    projected: step.projection.figure, tailSeq: eligibleFloorTail(h.core.drive.snapshot().rows),
                    mode: "late", target: step.projection.figure, rejected: { message }, counts: counts(message) } as any)
                assert.equal(late.floor.accepted, "commit", key)
                const again = await h.prepare("msg_native_request", 1, { promote: false, finish: false })
                result[key] = { figure: step.projection.figure, after: again.projection.figure }
            } finally { await h.close() }
        }
        assert.ok(Math.abs(result.glm.figure - result.ds.figure) < 100 && result.ds.figure > 975_000, `PREMISE: one declined figure (${result.ds.figure}, ${result.glm.figure})`)
        assert.ok(result.claude.figure > 990_000, `PREMISE: Claude declined above its line (${result.claude.figure})`)
        assert.ok(result.ds.after <= 942_000 && result.glm.after <= 942_000, `DeepSeek ${result.ds.after} and GLM ${result.glm.after} recovered to 942,000`)
        assert.ok(result.claude.after <= 974_000 && result.claude.after > 942_000, `Claude recovered to its own target 974,000 (${result.claude.after})`)
    })
})
