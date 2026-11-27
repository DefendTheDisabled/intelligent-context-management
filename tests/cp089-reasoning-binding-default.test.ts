// Author: Partner-Opus 2026-11-24T22:30-06:00 - CP-ctx-089: ICM 3.0.4 gives compact by default to routes whose
// provider documents dropping reasoning after a prefix edit (Claude 5.1+ on anthropic/amazon-bedrock, GPT-6.2+ on
// openai), where the mode is unset or auto. Each covered case is paired with a near miss that must not be covered.
// The driver and cold-failure assembly cases live with their harnesses (host-v2-request-driver, host-v2-assembly).
// Needs no C0 export.
import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { reasoningBindingFamily } from "../lib/reasoning-binding"

const TEST_ROOT = mkdtempSync(join(tmpdir(), "icm-cp089-"))
const TEST_CONFIG_HOME = join(TEST_ROOT, "xdg-config")
const TEST_CONFIG_DIR = join(TEST_ROOT, "config-dir")
const originalConfigHome = process.env.XDG_CONFIG_HOME
const originalConfigDir = process.env.OPENCODE_CONFIG_DIR

let configApi: typeof import("../lib/config.js")
let modeApi: typeof import("../lib/request-mode.js")
let stateApi: typeof import("../lib/state/state.js")

before(async () => {
    process.env.XDG_CONFIG_HOME = TEST_CONFIG_HOME
    process.env.OPENCODE_CONFIG_DIR = TEST_CONFIG_DIR
    mkdirSync(join(TEST_CONFIG_HOME, "opencode"), { recursive: true })
    mkdirSync(TEST_CONFIG_DIR, { recursive: true })
    // config.ts captures its global config folder when it loads, so import it after the folders are set.
    configApi = await import("../lib/config.js")
    modeApi = await import("../lib/request-mode.js")
    stateApi = await import("../lib/state/state.js")
})

after(() => {
    if (originalConfigHome === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = originalConfigHome
    if (originalConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
    else process.env.OPENCODE_CONFIG_DIR = originalConfigDir
    rmSync(TEST_ROOT, { recursive: true, force: true })
})

const route = (providerId: string, modelId: string, apiModelId?: string | null) => ({
    providerId,
    modelId,
    apiModelId,
})

describe("CP-ctx-089 selector: documented reasoning binding by provider and backing model", () => {
    it("covers Claude 5.1 and later on anthropic and amazon-bedrock, read from the API model ID", () => {
        for (const [provider, model, api] of [
            ["anthropic", "opus-5-5", "claude-opus-5-5"],
            ["anthropic", "fable-5-2", "claude-fable-5-2"],
            ["anthropic", "claude-sonnet-5-5", "claude-sonnet-5-5"],
            ["anthropic", "claude-haiku-5-5", null],
            ["anthropic", "claude-fable-5-1", undefined],
            ["anthropic", "claude-opus-6", "claude-opus-6"],
            ["anthropic", "opus-5-5", "claude-opus-5-5-20261101"],
            ["Anthropic", "opus-5-5", "claude-opus-5-5"],
            ["amazon-bedrock", "opus", "us.anthropic.claude-opus-5-5-v1:0"],
            ["amazon-bedrock", "anthropic.claude-sonnet-5-5-v1:0", undefined],
        ] as const)
            assert.equal(reasoningBindingFamily(route(provider, model, api)), "claude", `${provider}/${model} ${api}`)
    })
    it("does not cover older Claude, an alias without its API ID, a present unrelated API ID or another provider", () => {
        for (const [provider, model, api] of [
            ["anthropic", "opus-5", "claude-opus-5"], // Opus 5.0
            ["anthropic", "claude-sonnet-4-6", undefined],
            ["anthropic", "claude-3-5-sonnet", undefined],
            ["anthropic", "claude-opus-5-20261001", undefined], // a snapshot date is not a minor version
            ["anthropic", "opus-5-5", undefined], // an alias alone is not coverage
            ["anthropic", "claude-opus-5-5", "claude-opus-5"], // the API ID names the backing model
            ["anthropic", "claude-opus-5-5", "my-gateway-model-7"], // a present API ID is not overridden
            ["anthropic", "claude-opus-5-5", ""], // a supplied API ID decides even when empty
            ["openrouter", "anthropic/claude-opus-5-5", "anthropic/claude-opus-5-5"],
            ["google-vertex", "claude-opus-5-5@20261101", undefined],
            ["", "claude-opus-5-5", "claude-opus-5-5"],
        ] as const)
            assert.equal(reasoningBindingFamily(route(provider, model, api)), undefined, `${provider}/${model} ${api}`)
    })
    it("covers GPT-6.2 and later on openai only", () => {
        for (const model of ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.2-codex", "gpt-6.2", "gpt-7", "gpt-6.10-x", "gpt-6.2-2026-11-25"])
            assert.equal(reasoningBindingFamily(route("openai", model, model)), "gpt", model)
        for (const [provider, model] of [
            ["openai", "gpt-6.1-sol"],
            ["openai", "gpt-6.1-terra"],
            ["openai", "gpt-6-sol"],
            ["openai", "gpt-5.6-sol"],
            ["openai", "gpt-oss-120b"],
            ["openai", "o4-mini"],
            ["openai", "gpt-7b-local"],
            ["openai", "gpt-6.2sol"],
            ["openai", "gpt-6.20261125"],
            ["openai", "chatgpt-6.2"],
            ["azure", "gpt-6.2-sol"],
            ["openrouter", "openai/gpt-6.2-sol"],
        ] as const)
            assert.equal(reasoningBindingFamily(route(provider, model, model)), undefined, `${provider}/${model}`)
    })
    it("covers none of the open-weight or Gemini models our home serves", () => {
        for (const [provider, model] of [
            ["opencode-go", "deepseek-v4.1-flash"],
            ["opencode-go", "glm-5.3-flash"],
            ["google", "antigravity-gemini-3.8-flash-high"],
            ["google-antigravity", "antigravity-gemini-4-argon-high"],
        ] as const)
            assert.equal(reasoningBindingFamily(route(provider, model, model)), undefined, `${provider}/${model}`)
        assert.equal(reasoningBindingFamily(undefined), undefined)
    })
})

const AGENT = "partner"
const fresh = () => configApi.deepCloneConfig(configApi.defaultConfig).contextAwareness
const resolve = (
    ca: ReturnType<typeof fresh>,
    agent: string,
    provider: string | undefined,
    model: string,
    api?: string,
) => configApi.resolveEnrolledContextAwarenessPolicy(ca, agent, model, provider, { apiModelId: api })
const pick = (policy: { configuredMode: string; modeSource: string }) => [policy.configuredMode, policy.modeSource]

describe("CP-ctx-089 precedence: the built-in choice fills in only what the user left to ICM", () => {
    it("an unset global mode behaves as auto (3.1.0): covered routes compact, others auto for the window rule", () => {
        const ca = fresh()
        assert.equal(ca.mode, undefined, "the default config leaves mode unset")
        assert.deepEqual(pick(resolve(ca, AGENT, "anthropic", "opus-5-5", "claude-opus-5-5")), ["compact", "reasoningBinding"])
        assert.deepEqual(pick(resolve(ca, AGENT, "openai", "gpt-6.2-sol", "gpt-6.2-sol")), ["compact", "reasoningBinding"])
        assert.deepEqual(pick(resolve(ca, AGENT, "openai", "gpt-6.1-sol", "gpt-6.1-sol")), ["auto", "global"])
        assert.deepEqual(pick(resolve(ca, AGENT, "anthropic", "opus-5", "claude-opus-5")), ["auto", "global"])
    })
    it("global auto: covered routes compact, others stay auto for the window rule", () => {
        const ca = fresh()
        ca.mode = "auto"
        assert.deepEqual(pick(resolve(ca, AGENT, "anthropic", "opus-5-5", "claude-opus-5-5")), ["compact", "reasoningBinding"])
        assert.deepEqual(pick(resolve(ca, AGENT, "openai", "gpt-6.1-sol", "gpt-6.1-sol")), ["auto", "global"])
    })
    it("an explicit global cyclic, optimize or compact wins for every model", () => {
        for (const mode of ["cyclic", "optimize", "compact"] as const) {
            const ca = fresh()
            ca.mode = mode
            assert.deepEqual(pick(resolve(ca, AGENT, "anthropic", "opus-5-5", "claude-opus-5-5")), [mode, "global"])
            assert.deepEqual(pick(resolve(ca, AGENT, "openai", "gpt-6.1-sol", "gpt-6.1-sol")), [mode, "global"])
        }
        const legacy = fresh()
        legacy.mode = "active"
        assert.deepEqual(pick(resolve(legacy, AGENT, "openai", "gpt-6.2-sol", "gpt-6.2-sol")), ["cyclic", "global"])
    })
    it("modelModes rules, provider-qualified or bare, win over the built-in choice", () => {
        const ca = fresh()
        ca.mode = "auto"
        ca.modelModes = { "openai/gpt-6.2-sol": "optimize", "gpt-6.2-astra": "cyclic" }
        assert.deepEqual(pick(resolve(ca, AGENT, "openai", "gpt-6.2-sol", "gpt-6.2-sol")), ["optimize", "modelMode"])
        assert.deepEqual(pick(resolve(ca, AGENT, "openai", "gpt-6.2-astra", "gpt-6.2-astra")), ["cyclic", "modelMode"])
    })
    it("an explicit agent mode wins: state-manager stays cyclic with interval 0 on a covered route", () => {
        const ca = fresh()
        ca.mode = "auto"
        ca.agentOverrides = { "state-manager": { mode: "cyclic", accumulationInterval: { cyclic: 0 } } }
        const policy = resolve(ca, "state-manager", "openai", "gpt-6.2-sol", "gpt-6.2-sol")
        assert.deepEqual(pick(policy), ["cyclic", "agentOverride"])
        assert.equal(policy.accumulationInterval.cyclic, 0)
        const legacy = fresh()
        legacy.agentModes = { [AGENT]: "optimize" }
        assert.deepEqual(pick(resolve(legacy, AGENT, "openai", "gpt-6.2-sol", "gpt-6.2-sol")), ["optimize", "legacyAgentMode"])
    })
    it("a winning agent auto is interpreted as auto: it shadows legacy and global settings and takes the built-in choice", () => {
        const ca = fresh()
        ca.mode = "optimize"
        ca.agentModes = { [AGENT]: "cyclic" }
        ca.agentOverrides = { [AGENT]: { mode: "auto" } }
        assert.deepEqual(pick(resolve(ca, AGENT, "openai", "gpt-6.2-sol", "gpt-6.2-sol")), ["compact", "reasoningBinding"])
        assert.deepEqual(pick(resolve(ca, AGENT, "openai", "gpt-6.1-sol", "gpt-6.1-sol")), ["auto", "agentOverride"])
    })
    it("enrollment without a route keeps the 3.0.3 order and no built-in choice; with a route it applies", () => {
        const ca = fresh()
        ca.modelModes = { "opus-5-5": "optimize" }
        ca.agentOverrides = { [AGENT]: { mode: "cyclic" } }
        // No provider: the agent's mode still outranks a bare model rule, as in 3.0.3.
        assert.deepEqual(pick(configApi.resolveEnrolledContextAwarenessPolicy(ca, AGENT, "opus-5-5")), ["cyclic", "agentOverride"])
        const bare = fresh()
        assert.deepEqual(pick(configApi.resolveEnrolledContextAwarenessPolicy(bare, AGENT, "claude-opus-5-5")), ["auto", "global"])
        assert.deepEqual(
            pick(configApi.resolveEnrolledContextAwarenessPolicy(bare, AGENT, "opus-5-5", undefined, {
                providerId: "anthropic",
                apiModelId: "claude-opus-5-5",
            })),
            ["compact", "reasoningBinding"],
        )
        // The route does not reorder explicit rules: the agent still outranks a bare model rule.
        assert.deepEqual(
            pick(configApi.resolveEnrolledContextAwarenessPolicy(ca, AGENT, "opus-5-5", undefined, {
                providerId: "anthropic",
                apiModelId: "claude-opus-5-5",
            })),
            ["cyclic", "agentOverride"],
        )
    })
    it("our daily-shaped config: GPT-6.2 compact, state-manager cyclic, mapped Claude by its rule, GPT-6.1 by window", () => {
        const ca = fresh()
        ca.mode = "auto"
        ca.modelModes = {
            "anthropic/opus-5-5": "compact",
            "anthropic/claude-opus-5-5": "compact",
            "anthropic/fable-5-2": "compact",
            "anthropic/claude-sonnet-5-5": "compact",
        }
        ca.agentOverrides = { "state-manager": { mode: "cyclic", accumulationInterval: { cyclic: 0 } } }
        assert.deepEqual(pick(resolve(ca, AGENT, "openai", "gpt-6.2-sol", "gpt-6.2-sol")), ["compact", "reasoningBinding"])
        assert.deepEqual(pick(resolve(ca, "state-manager", "openai", "gpt-6.2-sol", "gpt-6.2-sol")), ["cyclic", "agentOverride"])
        assert.deepEqual(pick(resolve(ca, AGENT, "anthropic", "opus-5-5", "claude-opus-5-5")), ["compact", "modelMode"])
        assert.deepEqual(pick(resolve(ca, AGENT, "openai", "gpt-6.1-sol", "gpt-6.1-sol")), ["auto", "global"])
    })
})

describe("CP-ctx-089 request refresh: the request's own API model ID", () => {
    const stateFor = (provider: string, model: string) => {
        const state = stateApi.createSessionState() as any
        state.sessionId = "ses_cp089"
        state.agentName = AGENT
        state.modelContextLimit = 1_000_000
        state.requestContext = { servingModel: { providerID: provider, modelID: model }, requestOnly: "refuse" }
        return state
    }
    it("uses the supplied API model ID and ignores a cached one bound for the same tuple", () => {
        const config = configApi.deepCloneConfig(configApi.defaultConfig)
        const state = stateFor("anthropic", "opus-5-5")
        state.modelLimitsFor = { providerId: "anthropic", modelId: "opus-5-5", apiModelId: "claude-opus-5-5" }
        // Opus 5.0 is not covered: the unset default, auto, gives optimize at this 1M window.
        assert.equal(modeApi.resolveRequestMode(state, config, undefined, () => {}, { apiModelId: "claude-opus-5" }), "optimize")
        assert.equal(state.enrolledContextAwareness.modeSource, "global")
        assert.equal(modeApi.resolveRequestMode(state, config, undefined, () => {}, { apiModelId: "claude-opus-5-5" }), "compact")
        assert.equal(state.enrolledContextAwareness.modeSource, "reasoningBinding")
        // Numeric policy is enrollment-scoped and unchanged by the mode refresh.
        assert.equal(state.enrolledContextAwareness.accumulationInterval.compact, 250_000)
    })
    it("auto: a covered route is compact at any window; an uncovered one follows the window rule", () => {
        const config = configApi.deepCloneConfig(configApi.defaultConfig)
        config.contextAwareness.mode = "auto"
        const covered = stateFor("openai", "gpt-6.2-sol")
        assert.equal(modeApi.resolveRequestMode(covered, config, undefined, () => {}, { apiModelId: "gpt-6.2-sol" }), "compact")
        const large = stateFor("openai", "gpt-6.1-sol")
        assert.equal(modeApi.resolveRequestMode(large, config, undefined, () => {}, { apiModelId: "gpt-6.1-sol" }), "optimize")
        const small = stateFor("openai", "gpt-6.1-sol")
        small.modelContextLimit = 200_000
        assert.equal(modeApi.resolveRequestMode(small, config, undefined, () => {}, { apiModelId: "gpt-6.1-sol" }), "cyclic")
    })
    it("unset (3.1.0): the same choices as auto, and auto while the window is unknown", () => {
        const config = configApi.deepCloneConfig(configApi.defaultConfig)
        assert.equal(config.contextAwareness.mode, undefined)
        const covered = stateFor("openai", "gpt-6.2-sol")
        assert.equal(modeApi.resolveRequestMode(covered, config, undefined, () => {}, { apiModelId: "gpt-6.2-sol" }), "compact")
        const large = stateFor("openai", "gpt-6.1-sol")
        assert.equal(modeApi.resolveRequestMode(large, config, undefined, () => {}, { apiModelId: "gpt-6.1-sol" }), "optimize")
        const small = stateFor("openai", "gpt-6.1-sol")
        small.modelContextLimit = 200_000
        assert.equal(modeApi.resolveRequestMode(small, config, undefined, () => {}, { apiModelId: "gpt-6.1-sol" }), "cyclic")
        // No window yet: the mode stays auto, which every consumer runs as cyclic until one is known.
        const unknown = stateFor("openai", "gpt-6.1-sol")
        unknown.modelContextLimit = undefined
        assert.equal(modeApi.resolveRequestMode(unknown, config, undefined, () => {}, { apiModelId: "gpt-6.1-sol" }), "auto")
    })
    it("request-only delivery turns built-in compact into optimize, as for an explicit compact", () => {
        const config = configApi.deepCloneConfig(configApi.defaultConfig)
        const state = stateFor("anthropic", "opus-5-5")
        state.requestContext.requestOnly = "allow"
        assert.equal(modeApi.resolveRequestMode(state, config, undefined, () => {}, { apiModelId: "claude-opus-5-5" }), "optimize")
        assert.equal(state.enrolledContextAwareness.configuredMode, "compact")
    })
    it("uses the request's own agent for the mode, keeping the enrolled numeric policy", () => {
        const config = configApi.deepCloneConfig(configApi.defaultConfig)
        config.contextAwareness.agentOverrides = { "state-manager": { mode: "cyclic" } }
        const state = stateFor("openai", "gpt-6.2-sol")
        state.agentName = "partner"
        const select = (agentName?: string) =>
            modeApi.resolveRequestMode(state, config, undefined, () => {}, { apiModelId: "gpt-6.2-sol", agentName })
        assert.equal(select(), "compact", "the cached agent has no mode of its own")
        const interval = state.enrolledContextAwareness.accumulationInterval
        assert.equal(select("state-manager"), "cyclic")
        assert.equal(state.enrolledContextAwareness.modeSource, "agentOverride")
        assert.equal(state.enrolledContextAwareness.accumulationInterval, interval)
    })
    it("writes one debug witness at first selection and on change only", () => {
        const config = configApi.deepCloneConfig(configApi.defaultConfig)
        const state = stateFor("openai", "gpt-6.2-sol")
        const seen: Array<Record<string, unknown> | undefined> = []
        const debug = (_message: string, details?: Record<string, unknown>) => seen.push(details)
        modeApi.resolveRequestMode(state, config, undefined, () => {}, { apiModelId: "gpt-6.2-sol", debug })
        modeApi.resolveRequestMode(state, config, undefined, () => {}, { apiModelId: "gpt-6.2-sol", debug })
        state.requestContext.servingModel = { providerID: "openai", modelID: "gpt-6.1-sol" }
        modeApi.resolveRequestMode(state, config, undefined, () => {}, { apiModelId: "gpt-6.1-sol", debug })
        assert.deepEqual(
            seen.map((details) => [details?.mode, details?.modeSource, details?.apiModelId]),
            [
                ["compact", "reasoningBinding", "gpt-6.2-sol"],
                ["optimize", "global", "gpt-6.1-sol"],
            ],
        )
        // Scalars, because the logger drops long object fields.
        assert.equal(seen[0]?.servingModel, "openai/gpt-6.2-sol")
    })
})

let projectCounter = 0
/** The real layered load: a lower $OPENCODE_CONFIG_DIR file and a project file. */
function load(lower: unknown, project: unknown) {
    rmSync(join(TEST_CONFIG_HOME, "opencode", "icm.jsonc"), { force: true })
    writeFileSync(join(TEST_CONFIG_DIR, "icm.jsonc"), JSON.stringify(lower), "utf8")
    const directory = join(TEST_ROOT, `project-${++projectCounter}`)
    mkdirSync(join(directory, ".opencode"), { recursive: true })
    writeFileSync(join(directory, ".opencode", "icm.jsonc"), JSON.stringify(project), "utf8")
    return configApi.getConfig({
        directory,
        client: { tui: { showToast: () => Promise.resolve() } },
        defer: (callback: () => void) => callback(),
    })
}

describe("CP-ctx-089 config loading: an unset mode stays distinct from an explicit cyclic", () => {
    it("no mode in any layer stays unset; the clone does not invent one", () => {
        const loaded = load({ contextAwareness: {} }, { contextAwareness: {} })
        assert.equal(loaded.contextAwareness.mode, undefined)
        assert.equal(Object.hasOwn(configApi.deepCloneConfig(loaded).contextAwareness, "mode"), false)
        assert.equal(Object.hasOwn(configApi.deepCloneConfig(configApi.defaultConfig).contextAwareness, "mode"), false)
    })
    it("an explicit cyclic, an invalid value and a legacy name count as set; null counts as unset", () => {
        assert.equal(load({ contextAwareness: { mode: "cyclic" } }, { contextAwareness: {} }).contextAwareness.mode, "cyclic")
        assert.equal(load({ contextAwareness: {} }, { contextAwareness: { mode: "bogus" } }).contextAwareness.mode, "cyclic")
        assert.equal(load({ contextAwareness: {} }, { contextAwareness: { mode: "active" } }).contextAwareness.mode, "cyclic")
        assert.equal(load({ contextAwareness: { mode: null } }, { contextAwareness: {} }).contextAwareness.mode, undefined)
    })
    it("a later layer without a mode keeps an earlier layer's mode and thresholds; one that sets a mode resets omitted thresholds", () => {
        const kept = load(
            { contextAwareness: { mode: "optimize", thresholds: { advisory: 0, managementPhase: 80, critical: 90 } } },
            { contextAwareness: { sunsetSteps: 5 } },
        )
        assert.equal(kept.contextAwareness.mode, "optimize")
        assert.deepEqual(kept.contextAwareness.thresholds, { advisory: 0, managementPhase: 80, critical: 90 })
        const reset = load(
            { contextAwareness: { thresholds: { advisory: 0, managementPhase: 80, critical: 90 } } },
            { contextAwareness: { mode: "auto" } },
        )
        assert.equal(reset.contextAwareness.mode, "auto")
        assert.deepEqual(reset.contextAwareness.thresholds, { advisory: 0, managementPhase: 90, critical: 94 })
        const unsetKept = load(
            { contextAwareness: { thresholds: { advisory: 0, managementPhase: 80, critical: 90 } } },
            { contextAwareness: {} },
        )
        assert.equal(unsetKept.contextAwareness.mode, undefined)
        assert.deepEqual(unsetKept.contextAwareness.thresholds, { advisory: 0, managementPhase: 80, critical: 90 })
    })
    // Unset behaves as auto, but an explicit mode in a later layer resets omitted thresholds (above),
    // so the schema still offers no default an editor could write.
    it("the schema declares no default mode, so an editor's completion does not write an explicit mode", () => {
        const schema = JSON.parse(readFileSync(new URL("../icm.schema.json", import.meta.url), "utf8"))
        const mode = schema.properties.contextAwareness.properties.mode
        assert.ok(Array.isArray(mode.enum) && mode.enum.includes("auto"))
        assert.equal(Object.hasOwn(mode, "default"), false)
    })
})
