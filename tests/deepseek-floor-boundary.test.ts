/**
 * ICM 3.x DeepSeek output reserve, carrying v1 655efe00/5bc8eb33 (DeepSeek audit F2) onto OpenCode v2.
 *
 * DeepSeek rejects input plus `max_tokens` past the context window. On v2, Core picks `max_tokens`
 * (`outputLimit`, frozen below verbatim from d449f7bc `packages/core/src/session/model-request.ts:120-128`),
 * and Q-AU (CP-ocp-097 v0.77 §17.36) refits a managed primary request to ICM's projected figure with
 * nothing estimated. ICM's boundary on a DeepSeek-family SERVING request is therefore
 * floor(0.99 × context) − min(output, 32_000), so the refit leaves at least that output at the line.
 *
 * Route limits are the host catalog's (`models.json`, read 2026-11-09). Expected ceilings are literals.
 * Every non-DeepSeek route is compared with the pre-change helpers, frozen below verbatim from
 * 8b75c1d4 `lib/shared-utils.ts` and `lib/host/v2/floor.ts:382`, so "unchanged" is an equality with the
 * code that shipped, not a restatement of the new code. v1's hydration cases (`hydrateCurrentModelLimits`)
 * have no v2 counterpart: v2 binds limits from Core's preRender facts (`bindCapacity`), and the
 * stale-identity paths it can leave are rebuilt here as the states those paths leave.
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
    deepSeekOutputReserve,
    deepSeekRequestCeiling,
    getDisplayCeiling,
    getEffectiveInputBoundary,
    isDeepSeekFamilyRoute,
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

// ---------------------------------------------------------------- Core d449 `outputLimit`, frozen

const OUTPUT_TOKEN_FALLBACK = 32_000
const OUTPUT_TOKEN_MAX = 256_000
const ESTIMATE_ERROR = 0.15
const WINDOW_HEADROOM = 0.01
const OUTPUT_TOKEN_MIN = 1_024
/** Verbatim from d449f7bc `session/model-request.ts:120-128` but for its types. */
const outputLimit = (limit: { context: number; output: number }, inputTokens?: { measured: number; estimated: number }, headroom = 0) => {
    const requested = Math.min(limit.output > 0 ? limit.output : OUTPUT_TOKEN_FALLBACK, OUTPUT_TOKEN_MAX)
    if (inputTokens === undefined || limit.context <= 0) return requested
    const room =
        Math.floor(limit.context * (1 - headroom)) -
        inputTokens.measured -
        Math.ceil(inputTokens.estimated * (1 + ESTIMATE_ERROR))
    return Math.min(requested, Math.max(OUTPUT_TOKEN_MIN, room))
}
/** Q-AU's refit (§17.36): the owner's figure as measured, nothing estimated, Core's 1% headroom. */
const qau = (route: Route, figure: number) => outputLimit({ context: route.context, output: route.output }, { measured: figure, estimated: 0 }, WINDOW_HEADROOM)

// ---------------------------------------------------------------- states as v2 binds them

type Route = { providerId: string; modelId: string; apiModelId?: string | null; context: number; input?: number; output: number }

/** Core's `inputWindow` (d449 `session/compaction.ts`): the capacity.input preRender reports. */
const coreInput = (route: Route) => route.input && route.context ? Math.min(route.input, route.context) : (route.input || route.context)

const identity = (route: Route) => ({ providerId: route.providerId, modelId: route.modelId, apiModelId: route.apiModelId ?? route.modelId })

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
const CLAUDE_GO: Route = { providerId: "opencode-go", modelId: "claude-haiku-5-5", context: 1_000_000, output: 128_000 }
const CLAUDE: Route = { providerId: "anthropic", modelId: "claude-opus-5-5", context: 1_000_000, output: 128_000 }

/** [route, expected ceiling]: floor(0.99 × context) − min(output || 32_000, 32_000), or the input limit when lower. */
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

const label = (route: Route) => `${route.providerId}/${route.modelId}`

describe("ICM 3.x DeepSeek reserve — the ceiling on a DeepSeek-family serving request", () => {
    it("is floor(0.99 × context) − min(output, 32K) for display, the compaction-off boundary and the late-floor window", () => {
        for (const [route, expected] of DEEPSEEK) {
            const state = bound(route)
            assert.equal(isDeepSeekFamilyRoute(state.modelLimitsFor), true, `PREMISE: ${label(route)} is DeepSeek-family`)
            assert.equal(getDisplayCeiling(state), expected, `ceiling ${label(route)}`)
            assert.equal(getEffectiveInputBoundary(state, config(false)), expected, `boundary ${label(route)}`)
            assert.equal(floorWindow(state), expected, `late-floor window ${label(route)}`)
            assert.equal(baseBoundary(state, config(false)), coreInput(route), `PREMISE: the base boundary was the host window for ${label(route)}`)
        }
    })

    it("the reserve is min(output, 32K) plus Core's 1% headroom, as Core floors it", () => {
        assert.equal(deepSeekOutputReserve(1_000_000, 384_000), 42_000)
        assert.equal(deepSeekOutputReserve(1_048_576, 393_216), 42_486)
        assert.equal(deepSeekOutputReserve(200_000, 32_000), 34_000)
        assert.equal(deepSeekOutputReserve(1_000_000, 8_000), 18_000)
        assert.equal(deepSeekOutputReserve(1_000_000, undefined), 42_000, "unknown output takes Core's 32K fallback")
        assert.equal(deepSeekOutputReserve(1_000_000, 0), 42_000)
    })

    it("Q-AU's refit leaves at least min(output, 32K) at ICM's boundary, trigger and recovery target; the old line did not", () => {
        const cfg = config(false).contextAwareness.overflowProtection
        assert.deepEqual([cfg.safetyMargin, cfg.operationalRoom], [4_000, 12_000], "PREMISE: default floor margins")
        for (const [route, ceiling] of DEEPSEEK) {
            if (ceiling !== Math.floor(route.context * 0.99) - Math.min(route.output > 0 ? route.output : 32_000, 32_000)) continue
            const owed = Math.min(route.output > 0 ? route.output : 32_000, 32_000)
            assert.equal(qau(route, ceiling), owed, `boundary ${label(route)}`)
            assert.equal(qau(route, ceiling - cfg.safetyMargin), Math.min(owed + 4_000, route.output > 0 ? route.output : 32_000), `trigger ${label(route)}`)
            assert.ok(qau(route, ceiling - cfg.safetyMargin - cfg.operationalRoom) >= owed, `recovery target ${label(route)}`)
        }
        assert.equal(qau(DS_GO, 958_000), 32_000)
        assert.equal(qau(DS_GO, 954_000), 36_000)
        assert.equal(qau(DS_GO, 942_000), 48_000)
        // The old line on the same route: boundary 1,000,000, trigger 996,000, recovery target 984,000.
        assert.equal(qau(DS_GO, 984_000), 6_000)
        assert.equal(qau(DS_GO, 996_000), 1_024)
    })

    it("DOCUMENTED RESIDUAL: Core's own estimate fit (+15% on growth since its measured anchor) can leave less at the line", () => {
        // room_e = floor(0.99W) − M − ceil(1.15 E); with M + E = F at ICM's boundary B: 32,000 − ceil(0.15 E).
        const fit = (measured: number, estimated: number) => outputLimit({ context: 1_000_000, output: 384_000 }, { measured, estimated }, WINDOW_HEADROOM)
        assert.equal(fit(958_000 - 20_000, 20_000), 29_000)
        assert.equal(fit(958_000 - 100_000, 100_000), 17_000)
        assert.equal(fit(954_000 - 100_000, 100_000), 21_000, "at the trigger")
        assert.equal(fit(942_000 - 100_000, 100_000), 33_000, "at the recovery target")
        assert.equal(fit(958_000 - 200_000, 200_000), 2_000)
        assert.equal(fit(0, 958_000), 1_024, "no measured anchor (first request after a provider switch, or after an errored turn)")
        // The same estimates on the old line were 26,000 lower, down to Core's minimum.
        assert.equal(fit(1_000_000 - 20_000, 20_000), 1_024)
    })
})

describe("ICM 3.x DeepSeek reserve — the serving model governs (CP-ctx-074 N-3)", () => {
    it("a stale DeepSeek modelLimitsFor never narrows a Claude serving request on the same provider", () => {
        // As the context hook or assembly fallback leaves it: serving set, capacity and modelLimitsFor still DeepSeek's.
        const state = bound(DS_GO, { serving: CLAUDE_GO })
        assert.equal(deepSeekRequestCeiling(state), null)
        assert.equal(getDisplayCeiling(state), 1_000_000)
        assert.equal(getEffectiveInputBoundary(state, config(false)), 1_000_000)
        assert.equal(floorWindow(state), 1_000_000)
        state.contextAwareness.lastTokenCount = 970_000
        assert.equal(floorNeed({ mode: "late", projected: 970_000 } as any, config(false), floorWindow(state)), 16_000,
            "the Claude request's late floor recovers only its margins")
    })

    it("a stale non-DeepSeek modelLimitsFor does not hide a named DeepSeek serving request", () => {
        // Capacity and serving model rebound from this request, modelLimitsFor not (as the survival clone left it before
        // review D-1; every producer now binds all three, tested below): the serving model's own name still counts.
        const state = bound(DS_GO, { limitsFor: CLAUDE_GO })
        assert.equal(getDisplayCeiling(state), 958_000)
        assert.equal(getEffectiveInputBoundary(state, config(false)), 958_000)
        assert.equal(floorNeed({ mode: "late", projected: 970_000 } as any, config(false), floorWindow(state)), 28_000,
            "the DeepSeek late floor recovers to its own recovery target, 942,000")
    })

    it("the helper trusts a cached API model ID only for its own tuple; producers bind the current one", () => {
        const alias: Route = { providerId: "my-gateway", modelId: "fast", apiModelId: "deepseek-flash", context: 1_048_576, output: 393_216 }
        assert.equal(getDisplayCeiling(bound(alias)), 1_006_090)
        // An API ID cached for another tuple belongs to that request, so the helper does not borrow it. Recognizing this
        // request's alias is therefore each producer's duty: `prepare`, cold selection and (review D-1) the survival
        // clone bind modelLimitsFor from this attempt's facts, as the producer-path tests below establish.
        const other: Route = { providerId: "my-gateway", modelId: "other", apiModelId: "deepseek-flash", context: 1_048_576, output: 393_216 }
        assert.equal(getDisplayCeiling(bound(alias, { limitsFor: other })), 1_048_576)
        // The safety direction: a stale DeepSeek alias tuple never narrows another model on the same gateway.
        const claudeOnGateway: Route = { providerId: "my-gateway", modelId: "claude-x", context: 1_000_000, output: 128_000 }
        assert.equal(getDisplayCeiling(bound(claudeOnGateway, { limitsFor: alias })), 1_000_000)
        assert.equal(floorWindow(bound(claudeOnGateway, { limitsFor: alias })), 1_000_000)
    })

    it("with no serving model, modelLimitsFor is the identity, as on v1; with neither, nothing narrows", () => {
        assert.equal(getDisplayCeiling(bound(DS_GO, { serving: null })), 958_000)
        assert.equal(getDisplayCeiling(bound(DS_GO, { serving: null, limitsFor: null })), 1_000_000)
        assert.equal(getDisplayCeiling(bound(CLAUDE, { serving: null })), 1_000_000)
    })

    it("an unknown, non-finite or exhausted context leaves the base ceiling", () => {
        const unknown = bound(DS_GO)
        unknown.modelContextLimit = undefined
        unknown.modelInputLimit = undefined
        assert.equal(deepSeekRequestCeiling(unknown), null)
        assert.equal(getDisplayCeiling(unknown), 0)
        const infinite = bound(DS_GO)
        infinite.modelContextLimit = Number.POSITIVE_INFINITY
        assert.equal(deepSeekRequestCeiling(infinite), null)
        // An OCR route whose output equals its context: no positive ceiling, so the base stands.
        const ocr = bound({ providerId: "regolo-ai", modelId: "deepseek-ocr-2", context: 4_000, output: 4_000 })
        assert.equal(deepSeekRequestCeiling(ocr), null)
        assert.equal(getDisplayCeiling(ocr), 4_000)
    })

    it("compaction on or unset: the boundary never exceeds the DeepSeek ceiling", () => {
        for (const compactionAuto of [true, undefined]) {
            assert.equal(getEffectiveInputBoundary(bound(DS_GO, { ceiling: 850_000 }), config(compactionAuto)), 850_000, "Core's ceiling is lower")
            assert.equal(getEffectiveInputBoundary(bound(DS_GO), config(compactionAuto)), 958_000, "unknown Core ceiling (Infinity)")
            const noUsable = bound(DS_GO)
            noUsable.contextAwareness.usableCapacity = null
            assert.equal(getEffectiveInputBoundary(noUsable, config(compactionAuto)), 958_000)
        }
    })
})

describe("ICM 3.x DeepSeek reserve — the status line agrees with the floor", () => {
    const parse = (line: string) => {
        const match = /\[context: ~?([\d.]+)K\/([\d.]+)K tokens \(~?(\d+)%\) \| ~([\d.]+)K before model input limit/.exec(line)
        assert.ok(match, `status line: ${line}`)
        return match!.slice(1).map(Number)
    }

    it("DeepSeek shows the ceiling a prompt can reach; used + headroom = limit; Claude is unchanged", () => {
        const [used, limit, pct, headroom] = parse(formatContextFigure(bound(DS_GO, { tokens: 900_000 }), config(false)))
        assert.equal(limit, 958)
        assert.equal(pct, 94)
        assert.equal(Math.round((used + headroom) * 10), Math.round(limit * 10))
        const [cUsed, cLimit, cPct, cHeadroom] = parse(formatContextFigure(bound(CLAUDE, { tokens: 900_000 }), config(false)))
        assert.deepEqual([cLimit, cPct], [1000, 90])
        assert.equal(Math.round((cUsed + cHeadroom) * 10), Math.round(cLimit * 10))
    })

    it("with the production config (v2 activation captures compaction off), used + headroom = the shown 958K whatever Core's ceiling", () => {
        // The real activation path is tested in host-v2-activation.test.ts (CP-ctx-074 §2.8), DeepSeek included.
        for (const ceiling of [850_000, Number.POSITIVE_INFINITY]) {
            const [used, limit, , headroom] = parse(formatContextFigure(bound(DS_GO, { tokens: 800_000, ceiling }), config(false)))
            assert.equal(limit, 958, `Core ceiling ${ceiling}`)
            assert.equal(Math.round((used + headroom) * 10), Math.round(limit * 10), `used + headroom = limit (Core ceiling ${ceiling})`)
        }
    })
})

describe("ICM 3.x DeepSeek reserve — every other route equals the frozen base", () => {
    const routes: Route[] = [
        // Claude: no input ceiling on Anthropic and most Copilot rows; one Copilot row has one.
        CLAUDE,
        { providerId: "anthropic", modelId: "claude-fable-5-1", context: 1_000_000, output: 128_000 },
        { providerId: "anthropic", modelId: "claude-sonnet-5-5", context: 1_000_000, output: 128_000 },
        { providerId: "github-copilot", modelId: "claude-opus-5.5", context: 1_000_000, output: 128_000 },
        { providerId: "github-copilot", modelId: "claude-opus-5", context: 1_000_000, input: 936_000, output: 64_000 },
        CLAUDE_GO,
        // GPT: every route carries an input ceiling.
        { providerId: "openai", modelId: "gpt-6.1-sol", context: 1_050_000, input: 922_000, output: 128_000 },
        { providerId: "openai", modelId: "gpt-5.5", context: 1_050_000, input: 922_000, output: 128_000 },
        { providerId: "github-copilot", modelId: "gpt-6-astra", context: 1_050_000, input: 922_000, output: 128_000 },
        { providerId: "opencode-go", modelId: "gpt-6-luna", context: 1_050_000, input: 922_000, output: 128_000 },
        // Other families, with and without input ceilings, small and large windows.
        { providerId: "google", modelId: "gemini-3.8-flash", context: 1_048_576, output: 65_536 },
        { providerId: "opencode-go", modelId: "glm-5.3-flash", context: 1_000_000, output: 131_072 },
        { providerId: "opencode-go", modelId: "kimi-k3", context: 1_048_576, output: 131_072 },
        { providerId: "opencode-go", modelId: "qwen3.8-max", context: 1_000_000, output: 131_072 },
        { providerId: "openai", modelId: "gpt-5.5-mini", context: 400_000, input: 272_000, output: 128_000 },
        { providerId: "test", modelId: "model", context: 100_000, input: 90_000, output: 10_000 },
    ]
    const usables = [850_000, Number.POSITIVE_INFINITY, null] as const
    const servings = ["same", "absent", "stale-deepseek-limits"] as const

    it("display ceiling, boundary (compaction off, on, unset) and late-floor window, across Core ceilings and serving states", () => {
        let compared = 0
        for (const route of routes) for (const usable of usables) for (const serving of servings) {
            const state = serving === "same" ? bound(route)
                : serving === "absent" ? bound(route, { serving: null })
                : bound(route, { limitsFor: DS_GO }) // a stale DeepSeek tuple: the serving model governs
            if (usable === null) state.contextAwareness.usableCapacity = null
            else state.contextAwareness.usableCapacity = usable
            const at = `${label(route)} usable=${usable} serving=${serving}`
            if (serving !== "stale-deepseek-limits") assert.equal(isDeepSeekFamilyRoute(state.modelLimitsFor), false, `PREMISE: ${at}`)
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
            assert.equal(baseBoundary(state, config(false)), baseDisplayCeiling(state), `PREMISE: headroom runs to the shown limit ${at}`)
        }
        assert.equal(compared, routes.length * usables.length * servings.length * 3)
        // The two the brief names, as literals: Claude keeps the whole window, GPT its input ceiling.
        assert.equal(getEffectiveInputBoundary(bound(CLAUDE), config(false)), 1_000_000)
        assert.equal(getEffectiveInputBoundary(bound(routes[6]), config(false)), 922_000)
    })
})

describe("ICM 3.x DeepSeek reserve — through the real v2 owner (A3 fixture)", () => {
    const DS_MODEL = { providerID: "opencode-go", id: "deepseek-v4.1-flash" } as any
    /** Same provider, same token counter as DeepSeek: identical history gives an identical figure. */
    const GLM_MODEL = { providerID: "opencode-go", id: "glm-5.3-flash" } as any
    const CLAUDE_MODEL = { providerID: "anthropic", id: "claude-opus-5-5" } as any
    /** Recoverable read output of roughly `tokens` tokens under the fixture's legacy counter (~2 per repeat). */
    const text = (tokens: number) => "overflow output ".repeat(Math.ceil(tokens / 2))

    /** A reading at 938,000 plus one newer ~22K read: a figure between DeepSeek's trigger (954,000) and the old one (996,000). */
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
            assert.deepEqual([projection.effectiveBoundary, projection.triggerThreshold, projection.recoveryTarget], [958_000, 954_000, 942_000])
            assert.ok(step.projection.figure > 954_000 && step.projection.figure < 996_000,
                `PREMISE: the figure ${step.projection.figure} sits between the new and old triggers`)
            assert.equal(step.projection.overTrigger, true)
            assert.equal((await h.floor(step)).floor.accepted, "commit")
            const after = await h.prepare("msg_ds_request", 0, { promote: false, finish: false })
            assert.equal(h.state().overflowWithheldCallIds.has("call_ds_read"), true)
            assert.ok(after.projection.figure <= 942_000, `recovered to ${after.projection.figure} <= 942,000`)
        } finally { await h.close() }
    })

    it("CONTROLS: GLM (same counter, same figure) and Claude keep the whole window and do not withhold", async () => {
        for (const model of [GLM_MODEL, CLAUDE_MODEL]) {
            const { h, step, projection } = await inGap(model)
            try {
                assert.deepEqual([projection.effectiveBoundary, projection.triggerThreshold], [1_000_000, 996_000], model.id)
                assert.ok(step.projection.figure > 954_000 && step.projection.figure < 996_000, `PREMISE: ${model.id} figure ${step.projection.figure}`)
                assert.equal(step.projection.overTrigger, false, model.id)
                assert.equal((await h.floor(step)).floor.accepted, "none", model.id)
                const after = await h.prepare("msg_ds_request", 0, { promote: false, finish: false })
                assert.equal(h.state().overflowWithheldCallIds.size, 0, model.id)
                assert.equal(after.projection.figure, step.projection.figure, model.id)
            } finally { await h.close() }
        }
    })

    it("the status line from the real producer shows DeepSeek's ceiling; GLM's and Claude's are unchanged", async () => {
        const { createA3Fixture } = await import("./host-v2-a3-phaseb-fixture")
        for (const [model, limit] of [[DS_MODEL, "958.0K"], [GLM_MODEL, "1000.0K"], [CLAUDE_MODEL, "1000.0K"]] as const) {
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

    it("the late floor recovers a DeepSeek request to its own target; GLM's recovers only its margins", async () => {
        const { createA3Fixture, tool } = await import("./host-v2-a3-phaseb-fixture")
        const result: Record<string, { figure: number; after: number }> = {}
        for (const model of [DS_MODEL, GLM_MODEL]) {
            const h = await createA3Fixture({ carrier: "allow", initialTotal: 930_000, model })
            try {
                // Five ~12K reads in separate rows, so withholding can stop at whatever its need requires.
                for (const n of [1, 2, 3, 4, 5]) await h.complete(`msg_late_${n}`, undefined, [tool(`call_late_${n}`, text(12_000))])
                const step = await h.prepare("msg_late_request", 0, { finish: false })
                assert.equal(floorWindow(h.state()), model === DS_MODEL ? 958_000 : 1_000_000, model.id)
                assert.equal((await h.floor(step, "late")).floor.accepted, "commit", model.id)
                const again = await h.prepare("msg_late_request", 1, { promote: false, finish: false })
                result[model.id] = { figure: step.projection.figure, after: again.projection.figure }
            } finally { await h.close() }
        }
        const ds = result[DS_MODEL.id], glm = result[GLM_MODEL.id]
        assert.ok(Math.abs(ds.figure - glm.figure) < 100 && ds.figure > 975_000 && ds.figure < 1_000_000,
            `PREMISE: the same declined figure on both routes, well above 958,000 (${ds.figure}, ${glm.figure})`)
        assert.ok(ds.after <= 942_000, `DeepSeek recovered to ${ds.after} (its target 942,000)`)
        assert.ok(glm.after > 958_000, `GLM recovered only its 16,000 margins, to ${glm.after}`)
    })
})

describe("ICM 3.x DeepSeek reserve — producers bind this request's API identity (review D-1)", () => {
    const CAPACITY = { context: 1_000_000, input: 1_000_000, output: 384_000, auto: false, buffer: 0, ceiling: 850_000 }
    type Facts = { model: { providerID: string; id: string }; apiModelID: string }
    const ALIAS: Facts = { model: { providerID: "my-gateway", id: "fast" }, apiModelID: "deepseek-flash" }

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

    it("an unfinished preparation after a switch to a DeepSeek API alias projects to the reserved boundary", async () => {
        const { live, boundary } = await unestablished(
            { model: { providerID: "my-gateway", id: "claude-x" }, apiModelID: "claude-haiku-5-5" }, ALIAS)
        assert.deepEqual(live, { providerId: "my-gateway", modelId: "claude-x", apiModelId: "claude-haiku-5-5" },
            "PREMISE: the live cached identity is still the previous request's")
        assert.deepEqual(boundary, [958_000, 954_000, 942_000])
    })

    it("CONTROL: a switch from a DeepSeek alias to a non-DeepSeek alias keeps the whole window", async () => {
        const { live, boundary } = await unestablished(ALIAS, { model: { providerID: "my-gateway", id: "fast-2" }, apiModelID: "fast-v2" })
        assert.equal(live?.apiModelId, "deepseek-flash", "PREMISE: the live cached API identity is DeepSeek's")
        assert.deepEqual(boundary, [1_000_000, 996_000, 984_000])
    })

    it("no preparation at all: project counts an alias request whole against DeepSeek's trigger; a non-DeepSeek alias is not narrowed", async () => {
        // The review's reproduction (2026-11-09T02-05 review, D-1): a fresh accounting instance on a slot bound to Claude.
        const { createA3Fixture } = await import("./host-v2-a3-phaseb-fixture")
        const { createIcmV2Accounting } = await import("../lib/host/v2/accounting")
        const { logger } = await import("./instruments/icm3-accounting-fixture")
        const h = await createA3Fixture({ carrier: "refuse", model: { providerID: "anthropic", id: "claude-opus-5-5" } as any })
        try {
            const step = await h.prepare("msg_previous", 0, { finish: false })
            const accounting = createIcmV2Accounting({ context: h.context, getSlot: h.entry, config: h.config, logger, now: () => 0 })
            const input = { ...step.f, capacity: CAPACITY, assistantMessageID: "msg_survival" as any, attempt: 0,
                request: { ...step.request, system: [{ type: "text", text: "x".repeat(960_000) }] } as any, sources: step.sources }
            const answer = async (facts: Facts) => accounting.project({ ...input, ...facts } as any)
            const alias = await answer(ALIAS)
            const named = await answer({ model: { providerID: "my-gateway", id: "deepseek-fast" }, apiModelID: "deepseek-fast" })
            const other = await answer({ model: { providerID: "my-gateway", id: "fast" }, apiModelID: "fast-v2" })
            assert.ok(alias.figure > 954_000 && alias.figure < 996_000, `PREMISE: figure ${alias.figure} between the new and old triggers`)
            assert.deepEqual([named.figure, other.figure], [alias.figure, alias.figure], "PREMISE: one request, one figure")
            assert.deepEqual([alias.overTrigger, named.overTrigger, other.overTrigger], [true, true, false])
            assert.deepEqual(h.state().modelLimitsFor, { providerId: "anthropic", modelId: "claude-opus-5-5", apiModelId: "claude-opus-5-5" },
                "the valuation clone publishes nothing to the live policy")
        } finally { await h.close() }
    })
})

describe("ICM 3.x DeepSeek reserve — native-count late recovery (review D-3)", () => {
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
        floorNeed({ mode: "late", projected, counts: counts(message) } as any, config(false), floorWindow(state), deepSeekRequestCeiling(state) ?? undefined)
    const GPT: Route = { providerId: "openai", modelId: "gpt-6.1-sol", context: 1_050_000, input: 922_000, output: 128_000 }
    const GLM: Route = { providerId: "opencode-go", modelId: "glm-5.3-flash", context: 1_000_000, output: 131_072 }

    it("the source-matched generic rejection parses to native counts", () => {
        assert.deepEqual(counts(rejection(990_000)), { input: 990_000, limit: 1_000_000, unit: "tokens" })
    })

    it("DeepSeek: native counts recover to the reserved target, with a known and an unknown projection", () => {
        const state = bound(DS_GO)
        const base = baseFloorNeed({ mode: "late", projected: 990_000, counts: counts(rejection(990_000)) }, config(false), baseFloorWindow(state))
        assert.equal(base, 16_000, "PREMISE: before, the native target was 974,000, leaving Q-AU 16,000 of output")
        assert.equal(need(state, 990_000, rejection(990_000)), 48_000, "target 942,000: Q-AU leaves 48,000")
        assert.equal(qau(DS_GO, 990_000 - 48_000), 48_000)
        assert.equal(need(state, 0, rejection(990_000)), 48_000, "unknown projection: the need in native tokens")
        // The native-to-local conversion stands: ICM counts 900,000 where the provider counts 990,000.
        assert.equal(need(state, 900_000, rejection(990_000)), Math.ceil(900_000 - 900_000 * 942_000 / 990_000))
        // A stricter provider limit stands.
        assert.equal(need(state, 990_000, rejection(990_000, 900_000)), 106_000)
        assert.equal(need(state, 990_000, rejection(990_000, 900_000)),
            baseFloorNeed({ mode: "late", projected: 990_000, counts: counts(rejection(990_000, 900_000)) }, config(false), baseFloorWindow(state)))
    })

    it("every other route keeps the frozen native arithmetic, including a host window below the native counts", () => {
        let compared = 0
        for (const route of [CLAUDE, CLAUDE_GO, GPT, GLM]) for (const stale of [false, true]) {
            const state = stale ? bound(route, { limitsFor: DS_GO }) : bound(route)
            for (const projected of [990_000, 900_000, 0]) for (const message of [rejection(990_000), rejection(990_000, 1_050_000), rejection(990_000, 900_000)]) {
                assert.equal(need(state, projected, message),
                    baseFloorNeed({ mode: "late", projected, counts: counts(message) }, config(false), baseFloorWindow(state)),
                    `${label(route)} stale=${stale} p=${projected} ${message}`)
                compared++
            }
        }
        assert.equal(compared, 4 * 2 * 3 * 3)
        assert.equal(need(bound(GPT), 990_000, rejection(990_000, 1_050_000)), 16_000, "GPT's 922,000 input window does not bound native counts")
    })

    it("through the real late floor with source-matched counts: DeepSeek recovers to 942,000; GLM's recovery is unchanged", async () => {
        const { createA3Fixture, tool } = await import("./host-v2-a3-phaseb-fixture")
        const { eligibleFloorTail } = await import("./host-v2-c0-sessions")
        const DS_MODEL = { providerID: "opencode-go", id: "deepseek-v4.1-flash" } as any
        const GLM_MODEL = { providerID: "opencode-go", id: "glm-5.3-flash" } as any
        const text = (tokens: number) => "overflow output ".repeat(Math.ceil(tokens / 2))
        const result: Record<string, { figure: number; after: number }> = {}
        // GLM twice: on the whole window and on a 960,000 input window, below the native counts the floor receives.
        // The unknown-projection arm is the helper case above: at this size this fixture's late round with projected 0
        // proposes nothing on every route, DeepSeek or GLM, because the token quote's budget lapses before its proposal is
        // built (floor.ts "quote expired before its proposal was built", fix4 review B2), whatever the need.
        for (const [key, model, window] of [["ds", DS_MODEL, 1_000_000],
            ["glm", GLM_MODEL, 1_000_000], ["glm-960", GLM_MODEL, 960_000]] as const) {
            const h = await createA3Fixture({ carrier: "allow", initialTotal: 930_000, model })
            try {
                if (window !== 1_000_000) h.window(window, window)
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
        for (const key of ["glm", "glm-960"])
            assert.ok(Math.abs(result[key].figure - result.ds.figure) < 100, `PREMISE: one declined figure (${key} ${result[key].figure}, ds ${result.ds.figure})`)
        assert.ok(result.ds.figure > 975_000 && result.ds.figure < 1_000_000, `PREMISE: declined at ${result.ds.figure}`)
        assert.ok(result.ds.after <= 942_000, `DeepSeek recovered to ${result.ds.after} (target 942,000)`)
        for (const key of ["glm", "glm-960"])
            assert.ok(result[key].after > 958_000 && result[key].after <= result[key].figure - 16_000,
                `${key} recovered its 16,000 margins only, to ${result[key].after}`)
    })
})