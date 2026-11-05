import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { hostSessionClient } from "./host-session-fixture.js"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts } from "../.c0/packages/core/test/acf/context/suite"
import type { A3Fixture } from "./host-v2-a3-phaseb-fixture"

const TEST_ROOT = mkdtempSync(join(tmpdir(), "icm-agent-overrides-"))
const TEST_CONFIG_HOME = join(TEST_ROOT, "xdg-config")
const TEST_DATA_HOME = join(TEST_ROOT, "xdg-data")
const TEST_CONFIG_DIR = join(TEST_ROOT, "config-dir")
const originalConfigHome = process.env.XDG_CONFIG_HOME
const originalDataHome = process.env.XDG_DATA_HOME
const originalConfigDir = process.env.OPENCODE_CONFIG_DIR

let configApi: typeof import("../lib/config.js")
let stateApi: typeof import("../lib/state/state.js")
let stateUtilsApi: typeof import("../lib/state/utils.js")
let persistenceApi: typeof import("../lib/state/persistence.js")
let hooksApi: typeof import("../lib/hooks.js")
let injectApi: typeof import("../lib/messages/inject.js")
let initManagementApi: typeof import("../lib/commands/init-management.js")
let enrollmentApi: typeof import("../lib/enrollment.js")
let harness: typeof import("./host-v2-services-fixture")["harness"]
let createA3Fixture: typeof import("./host-v2-a3-phaseb-fixture")["createA3Fixture"]
let tool: typeof import("./host-v2-a3-phaseb-fixture")["tool"]
let createIcmV2Owner: typeof import("../lib/host/v2/owner")["createIcmV2Owner"]
let createIcmV2DriverServices: typeof import("../lib/host/v2/driver-services")["createIcmV2DriverServices"]
let decodeIcmV2State: typeof import("../lib/host/v2/state")["decodeIcmV2State"]
const model = facts().model

const noopLogger: any = {
    forSession() {
        return this
    },
    info() {},
    debug() {},
    warn() {},
    error() {},
}

type SystemPromptModelInput = Parameters<
    ReturnType<typeof hooksApi.createSystemPromptHandler>
>[0]["model"]

/**
 * Legacy host model payload: `modelID` + `limit` only, carrying neither SDK `Model` identity
 * field. `createSystemPromptHandler` is written for exactly this shape — it reads
 * `input.model.modelID ?? input.model.id` for the observed model and treats an absent
 * `providerID` as "no catalog identity" (`state.modelLimitsFor = null`) — while
 * `SystemObservedModel` declares `id`/`providerID` required. Supplying them here would
 * change behaviour (a non-null `modelLimitsFor`) and stop these fixtures exercising the
 * legacy path, so the omission is deliberate and asserted through this helper rather than
 * widening each fixture's runtime shape.
 */
function legacyObservedModel(model: {
    modelID: string
    limit: { context: number; input?: number; output: number }
}): SystemPromptModelInput {
    return model as unknown as SystemPromptModelInput
}

before(async () => {
    process.env.XDG_CONFIG_HOME = TEST_CONFIG_HOME
    process.env.XDG_DATA_HOME = TEST_DATA_HOME
    process.env.OPENCODE_CONFIG_DIR = TEST_CONFIG_DIR
    mkdirSync(TEST_CONFIG_DIR, { recursive: true })

    configApi = await import("../lib/config.js")
    stateApi = await import("../lib/state/state.js")
    stateUtilsApi = await import("../lib/state/utils.js")
    persistenceApi = await import("../lib/state/persistence.js")
    hooksApi = await import("../lib/hooks.js")
    injectApi = await import("../lib/messages/inject.js")
    initManagementApi = await import("../lib/commands/init-management.js")
    enrollmentApi = await import("../lib/enrollment.js")
    // config.ts captures GLOBAL_CONFIG_DIR at evaluation. Native fixtures transitively
    // import it too, so load them only AFTER this suite's isolated config home is set.
    ;({ harness } = await import("./host-v2-services-fixture"))
    ;({ createA3Fixture, tool } = await import("./host-v2-a3-phaseb-fixture"))
    ;({ createIcmV2Owner } = await import("../lib/host/v2/owner"))
    ;({ createIcmV2DriverServices } = await import("../lib/host/v2/driver-services"))
    ;({ decodeIcmV2State } = await import("../lib/host/v2/state"))
})

after(() => {
    if (originalConfigHome === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = originalConfigHome
    if (originalDataHome === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = originalDataHome
    if (originalConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
    else process.env.OPENCODE_CONFIG_DIR = originalConfigDir
    rmSync(TEST_ROOT, { recursive: true, force: true })
})

function freshConfig(): any {
    return configApi.deepCloneConfig(configApi.defaultConfig)
}

function makeManagedState(agentName = "cp039-agent"): any {
    const state = stateApi.createSessionState()
    state.agentName = agentName
    return state
}

function assistantUsage(id: string, total: number): any[] {
    return [
        {
            info: {
                id,
                role: "assistant",
                time: { created: Date.now() },
                tokens: {
                    input: Math.max(0, total - 10),
                    output: Math.min(10, total),
                    reasoning: 0,
                    cache: { read: 0, write: 0 },
                },
            },
            parts: [],
        },
    ]
}

/** Drive the real C0 floor and its receipt consumer; never supply N, a transaction or a delta.
 * Input/usage and scheduling are fixtures, not provider or Native-runner qualification. */
async function recoverAgentOverflow(h: A3Fixture, name: string) {
    h.append({ id: `${name}_read`, type: "assistant", agent: "build",
        model: { providerID: "openai", id: "gpt-6.1-sol" }, finish: "tool-calls",
        time: { created: 10000, completed: 10001 },
        content: [tool(`${name}_call`, "overflow output ".repeat(8000))] })
    const before = await h.prepare(name, 0, { finish: false })
    assert.equal(before.projection.overTrigger, true, "actual final request crosses the transport trigger")
    const outcome = await h.floor(before)
    assert.equal(outcome.floor.accepted, "commit", JSON.stringify(outcome))
    await h.prepare(name, 0, { promote: false })
    assert.ok(h.services.floorFacts(h.sid)?.acceptedReceipts.length, "the actual Core receipt was consumed")
    assert.equal(h.state().overflowWithheldOutputs.has(`${name}_call`), true)
    assert.equal(h.state().lastManagementSucceeded, false, "autonomous recovery is not agent-tool success")
    return h.state().nextRequestEstimate!.count
}

/** Observations only: both amounts come from the actual current accounting frame/state. */
function criticalFacts(h: A3Fixture) {
    const state = h.state(), ca = state.contextAwareness, frame = h.services.accounting.getFrame(h.sid)
    const usable = ca.usableCapacity!
    const percent = (count: number | null | undefined) => count == null ? null : Math.round(100 * count / usable)
    return { D: ca.lastTokenCount, N: state.nextRequestEstimate?.count ?? null,
        transport: frame?.figure ?? null, P: frame?.counter.kind ?? null, usable,
        reading: frame?.reading?.assistantMessageID ?? null,
        ordinaryPct: percent(ca.lastTokenCount), currentPct: percent(state.nextRequestEstimate?.count),
        critical: ca.criticalActive, phaseReason: state.phaseReason }
}

function configText(value: string | Record<string, unknown>): string {
    return typeof value === "string" ? value : JSON.stringify(value, null, 2)
}

let projectCounter = 0
function loadLayeredConfig(
    lower: string | Record<string, unknown>,
    upper: string | Record<string, unknown>,
    capturedToasts: any[] = [],
): any {
    rmSync(join(TEST_CONFIG_HOME, "opencode", "icm.jsonc"), { force: true })
    mkdirSync(TEST_CONFIG_DIR, { recursive: true })
    writeFileSync(join(TEST_CONFIG_DIR, "icm.jsonc"), configText(lower), "utf8")

    const project = join(TEST_ROOT, `project-${++projectCounter}`)
    const projectConfigDir = join(project, ".opencode")
    mkdirSync(projectConfigDir, { recursive: true })
    writeFileSync(join(projectConfigDir, "icm.jsonc"), configText(upper), "utf8")

    const realSetTimeout = globalThis.setTimeout
    ;(globalThis as any).setTimeout = (callback: () => void) => {
        callback()
        return 0
    }
    try {
        return configApi.getConfig({
            directory: project,
            client: {
                tui: {
                    showToast(args: any) {
                        capturedToasts.push(args)
                        return Promise.resolve()
                    },
                },
            },
        } as any)
    } finally {
        globalThis.setTimeout = realSetTimeout
    }
}

function loadThreeLayerConfig(
    globalConfig: string | Record<string, unknown>,
    configDirConfig: string | Record<string, unknown>,
    projectConfig: string | Record<string, unknown>,
): any {
    const globalDir = join(TEST_CONFIG_HOME, "opencode")
    mkdirSync(globalDir, { recursive: true })
    writeFileSync(join(globalDir, "icm.jsonc"), configText(globalConfig), "utf8")
    mkdirSync(TEST_CONFIG_DIR, { recursive: true })
    writeFileSync(join(TEST_CONFIG_DIR, "icm.jsonc"), configText(configDirConfig), "utf8")

    const project = join(TEST_ROOT, `project-${++projectCounter}`)
    const projectConfigDir = join(project, ".opencode")
    mkdirSync(projectConfigDir, { recursive: true })
    writeFileSync(join(projectConfigDir, "icm.jsonc"), configText(projectConfig), "utf8")

    return configApi.getConfig({
        directory: project,
        client: { tui: { showToast: () => Promise.resolve() } },
    } as any)
}

describe("CP-039 config schema and dynamic-map security", () => {
    it("adds an empty cloned default and a strict sparse schema", () => {
        const first = freshConfig()
        const second = freshConfig()
        assert.deepEqual(configApi.defaultConfig.contextAwareness.agentOverrides, {})
        assert.deepEqual(Object.keys(first.contextAwareness.agentOverrides), [])
        assert.equal(Object.getPrototypeOf(first.contextAwareness.agentOverrides), null)
        assert.notStrictEqual(
            first.contextAwareness.agentOverrides,
            second.contextAwareness.agentOverrides,
        )

        const schemaPath = fileURLToPath(new URL("../icm.schema.json", import.meta.url))
        const schema = JSON.parse(readFileSync(schemaPath, "utf8"))
        const node = schema.properties.contextAwareness.properties.agentOverrides
        assert.equal(node.type, "object")
        assert.equal(node.default !== undefined, true)
        assert.equal(node.additionalProperties.additionalProperties, false)
        assert.deepEqual(node.additionalProperties.properties.mode.enum, [
            "cyclic",
            "optimize",
            "compact",
            "auto",
        ])
        assert.equal(node.additionalProperties.properties.thresholds.default, undefined)
        assert.equal(node.additionalProperties.properties.accumulationInterval.default, undefined)
    })

    it("treats dotted dynamic names as opaque while reporting bad nested leaves", () => {
        const valid = {
            contextAwareness: {
                agentOverrides: {
                    "team.foo": {
                        mode: "optimize",
                        thresholds: { advisory: 20 },
                    },
                },
            },
        }
        assert.deepEqual(configApi.getInvalidConfigKeys(valid), [])

        const invalid = configApi.getInvalidConfigKeys({
            contextAwareness: {
                agentOverrides: {
                    "team.foo": { thresholds: { mystery: 10 } },
                },
            },
        })
        assert.deepEqual(invalid, [
            'contextAwareness.agentOverrides["team.foo"].thresholds.mystery',
        ])
    })

    it("keeps legacy dynamic-map names opaque to unknown-key validation", () => {
        assert.deepEqual(
            configApi.getInvalidConfigKeys({
                contextAwareness: {
                    agentModes: { "team.foo": "cyclic" },
                    modelModes: { "provider/model.version": "optimize" },
                },
            }),
            [],
        )
    })

    it("rejects malformed containers, entries, nested objects, and noncanonical modes", () => {
        const rows = [
            { agentOverrides: null },
            { agentOverrides: [] },
            { agentOverrides: "invalid" },
            { agentOverrides: { agent: null } },
            { agentOverrides: { agent: { thresholds: [] } } },
            { agentOverrides: { agent: { accumulationInterval: null } } },
            { agentOverrides: { agent: { mode: "active" } } },
        ]
        for (const contextAwareness of rows) {
            assert.ok(
                configApi.validateConfigTypes({ contextAwareness }).length > 0,
                JSON.stringify(contextAwareness),
            )
        }
    })

    it("enforces finite ranges and the existing pairwise nonzero ordering only", () => {
        const rows: Array<{ thresholds: any; invalid: boolean; label: string }> = [
            {
                label: "critical below management is invalid",
                thresholds: { managementPhase: 60, critical: 50 },
                invalid: true,
            },
            {
                label: "management below advisory is invalid",
                thresholds: { advisory: 60, managementPhase: 50 },
                invalid: true,
            },
            {
                label: "zero management breaks both pairwise chains",
                thresholds: { advisory: 90, managementPhase: 0, critical: 50 },
                invalid: false,
            },
            {
                label: "critical/advisory have no direct ordering rule",
                thresholds: { advisory: 90, critical: 50 },
                invalid: false,
            },
            {
                label: "non-finite threshold is invalid",
                thresholds: { critical: Number.POSITIVE_INFINITY },
                invalid: true,
            },
        ]

        for (const row of rows) {
            const errors = configApi.validateConfigTypes({
                contextAwareness: {
                    agentOverrides: { agent: { thresholds: row.thresholds } },
                },
            })
            assert.equal(errors.length > 0, row.invalid, row.label)
        }

        const intervalErrors = configApi.validateConfigTypes({
            contextAwareness: {
                agentOverrides: {
                    agent: { accumulationInterval: { cyclic: Number.NaN, optimize: -1 } },
                },
            },
        })
        assert.equal(intervalErrors.length, 2)
    })

    it("rejects forbidden raw container keys through the real JSONC parser path", () => {
        for (const key of ["__proto__", "constructor", "prototype"]) {
            const result = configApi.parseConfigContent(`{
                // Real JSONC path: comments are intentional.
                "contextAwareness": {
                    "agentOverrides": {
                        "${key}": { "mode": "optimize" },
                        "safe": { "mode": "cyclic" }
                    }
                }
            }`)
            assert.ok(result.data)
            assert.equal(Object.hasOwn(result.data!.contextAwareness, "agentOverrides"), false, key)
            assert.equal(result.normalizationWarnings?.length, 1, key)
        }
    })

    it("rejects a forbidden key in any duplicate container ordering", () => {
        const rows = [
            `
                "agentOverrides": { "safe-first": { "mode": "cyclic" } },
                "agentOverrides": {
                    "constructor": { "mode": "optimize" },
                    "must-not-survive": { "mode": "auto" }
                }
            `,
            `
                "agentOverrides": {
                    "constructor": { "mode": "optimize" },
                    "must-not-survive": { "mode": "auto" }
                },
                "agentOverrides": { "safe-last": { "mode": "cyclic" } }
            `,
        ]
        for (const row of rows) {
            const result = configApi.parseConfigContent(`{
                "contextAwareness": {${row}}
            }`)
            assert.equal(Object.hasOwn(result.data!.contextAwareness, "agentOverrides"), false)
            assert.equal(result.normalizationWarnings?.length, 1)
        }
    })

    it("drops only the polluted entry or nested object and retains valid siblings", () => {
        const result = configApi.parseConfigContent(`{
            "contextAwareness": {
                "agentOverrides": {
                    "bad-entry": { "__proto__": {}, "mode": "optimize" },
                    "bad-nested": {
                        "thresholds": { "constructor": 1, "critical": 95 }
                    },
                    "good": {
                        "mode": "auto",
                        "thresholds": { "managementPhase": 80 },
                        "accumulationInterval": { "optimize": 12345 }
                    }
                }
            }
        }`)
        const overrides = result.data!.contextAwareness.agentOverrides
        assert.equal(Object.getPrototypeOf(overrides), null)
        assert.deepEqual(Object.keys(overrides), ["good"])
        assert.equal(result.normalizationWarnings?.length, 2)
    })

    it("accepts own toString/valueOf and never resolves inherited built-ins", () => {
        const result = configApi.parseConfigContent(`{
            "contextAwareness": {
                "agentOverrides": {
                    "toString": { "mode": "optimize" },
                    "valueOf": { "mode": "cyclic" },
                    "team.foo": { "mode": "auto" }
                }
            }
        }`)
        const overrides = result.data!.contextAwareness.agentOverrides
        assert.equal(Object.getPrototypeOf(overrides), null)
        assert.equal(Object.hasOwn(overrides, "toString"), true)
        assert.equal(Object.hasOwn(overrides, "valueOf"), true)
        assert.equal(Object.hasOwn(overrides, "hasOwnProperty"), false)

        const config = freshConfig()
        config.contextAwareness.agentOverrides = overrides
        const inherited = configApi.resolveEnrolledContextAwarenessPolicy(
            config.contextAwareness,
            "hasOwnProperty",
        )
        assert.equal(inherited.modeSource, "global")
    })

    it("rejects constructed nonstandard prototypes without reading inherited values", () => {
        const inheritedEntry = Object.create({ mode: "optimize" })
        const errors = configApi.validateConfigTypes({
            contextAwareness: { agentOverrides: { agent: inheritedEntry } },
        })
        assert.equal(errors.length, 1)
        assert.match(errors[0].expected, /plain object/)
    })
})

describe("CP-039 sparse layer merge and final tuple validation", () => {
    it("merges each agent leaf sparsely across real config layers", () => {
        const agent = "cp039-layer-agent"
        const config = loadLayeredConfig(
            {
                contextAwareness: {
                    mode: "cyclic",
                    thresholds: { advisory: 0, managementPhase: 80, critical: 90 },
                    accumulationInterval: { cyclic: 10, optimize: 20 },
                    agentOverrides: {
                        [agent]: {
                            mode: "optimize",
                            thresholds: { advisory: 20 },
                            accumulationInterval: { cyclic: 111 },
                        },
                    },
                },
            },
            {
                contextAwareness: {
                    agentOverrides: {
                        [agent]: {
                            mode: "cyclic",
                            thresholds: { critical: 95 },
                            accumulationInterval: { optimize: 222 },
                        },
                    },
                },
            },
        )
        const policy = configApi.resolveEnrolledContextAwarenessPolicy(
            config.contextAwareness,
            agent,
        )
        assert.equal(policy.configuredMode, "cyclic")
        assert.deepEqual(policy.thresholds, {
            advisory: 20,
            managementPhase: 80,
            critical: 95,
        })
        assert.deepEqual(policy.accumulationInterval, {
            cyclic: 111,
            optimize: 222,
            compact: 250_000,
        })
    })

    it("merges sparse leaves across global, config-dir, and project layers", () => {
        const agent = "cp039-three-layer-agent"
        const config = loadThreeLayerConfig(
            {
                contextAwareness: {
                    thresholds: { advisory: 0, managementPhase: 80, critical: 90 },
                    agentOverrides: {
                        [agent]: {
                            mode: "optimize",
                            thresholds: { advisory: 10 },
                            accumulationInterval: { cyclic: 111 },
                        },
                    },
                },
            },
            {
                contextAwareness: {
                    agentOverrides: {
                        [agent]: {
                            thresholds: { critical: 95 },
                            accumulationInterval: { optimize: 222 },
                        },
                    },
                },
            },
            {
                contextAwareness: {
                    agentOverrides: {
                        [agent]: {
                            mode: "cyclic",
                            thresholds: { managementPhase: 80 },
                        },
                    },
                },
            },
        )
        const policy = configApi.resolveEnrolledContextAwarenessPolicy(
            config.contextAwareness,
            agent,
        )
        assert.equal(policy.configuredMode, "cyclic")
        assert.deepEqual(policy.thresholds, {
            advisory: 10,
            managementPhase: 80,
            critical: 95,
        })
        assert.deepEqual(policy.accumulationInterval, {
            cyclic: 111,
            optimize: 222,
            compact: 250_000,
        })
    })

    it("an invalid higher-layer entry preserves the complete lower contribution", () => {
        const agent = "cp039-preserve-lower"
        const config = loadLayeredConfig(
            {
                contextAwareness: {
                    thresholds: { advisory: 0, managementPhase: 80, critical: 90 },
                    agentOverrides: {
                        [agent]: {
                            mode: "optimize",
                            thresholds: { advisory: 10 },
                            accumulationInterval: { optimize: 333 },
                        },
                    },
                },
            },
            `{
                "contextAwareness": {
                    "agentOverrides": {
                        "${agent}": {
                            "thresholds": { "constructor": 1, "critical": 95 }
                        }
                    }
                }
            }`,
        )
        const policy = configApi.resolveEnrolledContextAwarenessPolicy(
            config.contextAwareness,
            agent,
        )
        assert.equal(policy.configuredMode, "optimize")
        assert.equal(policy.thresholds.advisory, 10)
        assert.equal(policy.thresholds.critical, 90)
        assert.equal(policy.accumulationInterval.optimize, 333)
    })

    it("an invalid higher-layer container preserves every lower map contribution", () => {
        const agent = "cp039-preserve-container"
        const config = loadLayeredConfig(
            {
                contextAwareness: {
                    agentOverrides: {
                        [agent]: { mode: "optimize", thresholds: { critical: 91 } },
                    },
                },
            },
            `{
                "contextAwareness": {
                    "agentOverrides": {
                        "constructor": { "mode": "cyclic" },
                        "${agent}": { "mode": "cyclic" }
                    }
                }
            }`,
        )
        const policy = configApi.resolveEnrolledContextAwarenessPolicy(
            config.contextAwareness,
            agent,
        )
        assert.equal(policy.configuredMode, "optimize")
        assert.equal(policy.thresholds.critical, 91)
    })

    it("ignores inherited dynamic maps from a polluted context-awareness parent", () => {
        const agent = "cp039-parent-pollution"
        const config = loadLayeredConfig(
            {
                contextAwareness: {
                    modelModes: { model: "optimize" },
                    agentModes: { [agent]: "optimize" },
                    agentOverrides: { [agent]: { thresholds: { critical: 91 } } },
                },
            },
            `{
                "contextAwareness": {
                    "__proto__": {
                        "modelModes": { "model": "cyclic" },
                        "agentModes": { "${agent}": "cyclic" },
                        "agentOverrides": {
                            "${agent}": { "mode": "cyclic", "thresholds": { "critical": 99 } }
                        }
                    }
                }
            }`,
        )
        const policy = configApi.resolveEnrolledContextAwarenessPolicy(
            config.contextAwareness,
            agent,
            "model",
        )
        assert.equal(policy.configuredMode, "optimize")
        assert.equal(policy.thresholds.critical, 91)
    })

    it("discards the entire merged new-style override when its effective tuple is invalid", () => {
        const agent = "cp039-invalid-final"
        const toasts: any[] = []
        const config = loadLayeredConfig(
            {
                contextAwareness: {
                    mode: "auto",
                    thresholds: { advisory: 0, managementPhase: 80, critical: 90 },
                    accumulationInterval: { cyclic: 10, optimize: 20 },
                    agentModes: { [agent]: "cyclic" },
                    agentOverrides: {
                        [agent]: {
                            mode: "optimize",
                            thresholds: { advisory: 85 },
                            accumulationInterval: { optimize: 999 },
                        },
                    },
                },
            },
            {},
            toasts,
        )
        assert.equal(Object.hasOwn(config.contextAwareness.agentOverrides, agent), false)
        const policy = configApi.resolveEnrolledContextAwarenessPolicy(
            config.contextAwareness,
            agent,
        )
        assert.equal(policy.configuredMode, "cyclic")
        assert.equal(policy.modeSource, "legacyAgentMode")
        assert.deepEqual(policy.thresholds, { advisory: 0, managementPhase: 80, critical: 90 })
        assert.deepEqual(policy.accumulationInterval, {
            cyclic: 10,
            optimize: 20,
            compact: 250_000,
        })
        assert.equal(toasts.length, 1)
        assert.match(toasts[0].body.message, /^merged ICM config\n/)
    })

    it("retains a mode/interval-only override even when inherited global ordering is invalid", () => {
        const agent = "cp039-no-threshold-leaf"
        const config = loadLayeredConfig(
            {
                contextAwareness: {
                    thresholds: { advisory: 90, managementPhase: 80, critical: 95 },
                    agentOverrides: {
                        [agent]: {
                            mode: "optimize",
                            accumulationInterval: { optimize: 777 },
                        },
                    },
                },
            },
            {},
        )
        assert.equal(Object.hasOwn(config.contextAwareness.agentOverrides, agent), true)
        const policy = configApi.resolveEnrolledContextAwarenessPolicy(
            config.contextAwareness,
            agent,
        )
        assert.equal(policy.configuredMode, "optimize")
        assert.equal(policy.accumulationInterval.optimize, 777)
    })
})

describe("CP-039 policy resolution and lifecycle", () => {
    it("runs chat enrollment as restore -> current identity -> policy -> Map insertion", async () => {
        const sessionID = `ses_cp039_chat_${Date.now()}`
        const config = freshConfig()
        config.contextAwareness.agentOverrides = {
            "current-agent": { mode: "optimize", thresholds: { critical: 88 } },
            "later-agent": { mode: "cyclic" },
        }
        const seed = makeManagedState("stale-agent")
        seed.sessionId = sessionID
        seed.isSubAgent = true
        assert.equal(await persistenceApi.saveSessionState(seed, noopLogger, []), true)

        let insertionObserved = false
        class InspectingMap extends Map<string, any> {
            override set(key: string, value: any): this {
                if (key === sessionID) {
                    assert.equal(value.agentName, "current-agent")
                    assert.equal(value.modelId, "current-model")
                    assert.equal(value.isSubAgent, false)
                    assert.equal(value.variant, "current-variant")
                    assert.equal(value.enrolledContextAwareness?.configuredMode, "optimize")
                    insertionObserved = true
                }
                return super.set(key, value)
            }
        }
        const sessions = new InspectingMap()
        const handler = enrollmentApi.createChatMessageEnrollmentHandler(
            hostSessionClient([]),
            sessions,
            noopLogger,
            config.contextAwareness,
            [],
        )
        await handler(
            {
                sessionID,
                agent: "input-agent",
                model: { modelID: "input-model" },
                variant: "current-variant",
            },
            { message: { agent: "current-agent", model: { modelID: "current-model" } } },
        )

        assert.equal(insertionObserved, true)
        const state = sessions.get(sessionID)
        assert.ok(state)
        const enrolled = state.enrolledContextAwareness
        assert.equal(state.sessionId, sessionID)
        assert.equal(state.isSubAgent, false)
        assert.equal(state.agentName, "current-agent")
        assert.equal(state.modelId, "current-model")
        assert.equal(state.variant, "current-variant")
        assert.equal(enrolled.configuredMode, "optimize")
        assert.equal(enrolled.thresholds.critical, 88)

        await handler(
            {
                sessionID,
                agent: "later-agent",
                model: { modelID: "later-model" },
                variant: "later-variant",
            },
            { message: { agent: "later-agent", model: { modelID: "later-model" } } },
        )
        assert.equal(state.agentName, "current-agent")
        assert.equal(state.modelId, "current-model")
        assert.equal(state.variant, "later-variant")
        assert.strictEqual(state.enrolledContextAwareness, enrolled)
    })

    it("keeps a same-name primary managed while the matching child is hard-off", async () => {
        const config = freshConfig()
        config.contextAwareness.agentOverrides = { same: { mode: "optimize" } }
        const sessions = new Map<string, any>()
        const handler = enrollmentApi.createChatMessageEnrollmentHandler(
            hostSessionClient([], (id) => id === "same-child" ? "parent" : undefined),
            sessions,
            noopLogger,
            config.contextAwareness,
            ["same"],
        )

        await handler(
            { sessionID: "same-primary", agent: "same", model: { modelID: "model" } },
            { message: { agent: "same", model: { modelID: "model" } } },
        )
        await handler(
            { sessionID: "same-child", agent: "same", model: { modelID: "model" } },
            { message: { agent: "same", model: { modelID: "model" } } },
        )

        assert.equal(sessions.get("same-primary")?.agentName, "same")
        assert.equal(
            sessions.get("same-primary")?.enrolledContextAwareness.configuredMode,
            "optimize",
        )
        assert.equal(sessions.has("same-child"), false)
    })

    it("leaves an unidentified child unenrolled, preserves hard-off, then permits authoritative enrollment", async () => {
        const config = freshConfig()
        config.contextAwareness.modelModes = { "model-only": "optimize" }
        config.contextAwareness.agentOverrides = {
            blocked: { mode: "cyclic" },
            permitted: { mode: "optimize" },
        }
        const warnings: string[] = []
        const logger = {
            ...noopLogger,
            forSession() {
                return this
            },
            warn(message: string) {
                warnings.push(message)
            },
        }
        const sessions = new Map<string, any>()
        const handler = enrollmentApi.createChatMessageEnrollmentHandler(
            hostSessionClient([], () => "parent"),
            sessions,
            logger as any,
            config.contextAwareness,
            ["blocked"],
        )

        await handler(
            { sessionID: "late-identity-child", model: { modelID: "model-only" } },
            { message: { model: { modelID: "model-only" } } },
        )
        assert.equal(sessions.has("late-identity-child"), false)
        assert.equal(warnings.length, 1)
        assert.match(warnings[0], /outside managed enrollment/)

        await handler(
            {
                sessionID: "late-identity-child",
                agent: "blocked",
                model: { modelID: "blocked-model" },
            },
            { message: { agent: "blocked", model: { modelID: "blocked-model" } } },
        )
        assert.equal(sessions.has("late-identity-child"), false)
        assert.equal(warnings.length, 1)

        await handler(
            {
                sessionID: "late-identity-child",
                agent: "permitted",
                model: { modelID: "permitted-model" },
            },
            { message: { agent: "permitted", model: { modelID: "permitted-model" } } },
        )
        const state = sessions.get("late-identity-child")
        assert.ok(state)
        assert.equal(state.isSubAgent, true)
        assert.equal(state.agentName, "permitted")
        assert.equal(state.modelId, "permitted-model")
        assert.equal(state.enrolledContextAwareness.configuredMode, "optimize")
        assert.equal(warnings.length, 1)
    })

    it("uses new > legacy-agent > enrollment-model > global mode precedence", () => {
        const config = freshConfig()
        config.contextAwareness.mode = "auto"
        config.contextAwareness.modelModes = { model: "cyclic" }
        config.contextAwareness.agentModes = { agent: "optimize", legacyAuto: "auto" }
        config.contextAwareness.agentOverrides = {
            agent: { mode: "auto" },
        }

        const rows = [
            { agent: "agent", model: "model", mode: "auto", source: "agentOverride" },
            { agent: "legacy", model: "model", mode: "optimize", source: "legacyAgentMode" },
            { agent: "model-only", model: "model", mode: "cyclic", source: "modelMode" },
            { agent: "legacyAuto", model: "model", mode: "cyclic", source: "modelMode" },
            { agent: "other", model: undefined, mode: "auto", source: "global" },
        ]
        config.contextAwareness.agentModes.legacy = "optimize"

        for (const row of rows) {
            const policy = configApi.resolveEnrolledContextAwarenessPolicy(
                config.contextAwareness,
                row.agent,
                row.model,
            )
            assert.equal(policy.configuredMode, row.mode, row.agent)
            assert.equal(policy.modeSource, row.source, row.agent)
        }
    })

    it("returns fresh frozen policy values isolated from later config mutation", () => {
        const config = freshConfig()
        config.contextAwareness.agentOverrides = {
            agent: {
                thresholds: { critical: 88 },
                accumulationInterval: { cyclic: 123 },
            },
        }
        const first = configApi.resolveEnrolledContextAwarenessPolicy(
            config.contextAwareness,
            "agent",
        )
        const second = configApi.resolveEnrolledContextAwarenessPolicy(
            config.contextAwareness,
            "agent",
        )
        assert.notStrictEqual(first, second)
        assert.notStrictEqual(first.thresholds, second.thresholds)
        assert.equal(Object.isFrozen(first), true)
        assert.equal(Object.isFrozen(first.thresholds), true)
        assert.equal(Object.isFrozen(first.accumulationInterval), true)
        assert.throws(() => ((first.thresholds as any).critical = 1), TypeError)
        config.contextAwareness.agentOverrides.agent.thresholds!.critical = 99
        assert.equal(first.thresholds.critical, 88)
    })

    it("lazily reconstructs a known agent once and fails safely when agent identity is absent", () => {
        const config = freshConfig()
        config.contextAwareness.agentOverrides = { known: { mode: "optimize" } }
        config.contextAwareness.modelModes = { "model-only": "optimize" }
        const warnings: string[] = []
        const known = makeManagedState("known")
        const first = configApi.ensureEnrolledContextAwarenessPolicy(
            known,
            config.contextAwareness,
            (message: string) => warnings.push(message),
        )
        const second = configApi.ensureEnrolledContextAwarenessPolicy(
            known,
            config.contextAwareness,
            (message: string) => warnings.push(message),
        )
        assert.strictEqual(first, second)
        assert.equal(first?.configuredMode, "optimize")
        assert.equal(warnings.length, 1)

        const absent = stateApi.createSessionState()
        absent.modelId = "model-only"
        const missing = configApi.ensureEnrolledContextAwarenessPolicy(
            absent,
            config.contextAwareness,
            (message: string) => warnings.push(message),
        )
        assert.equal(missing, undefined)
        assert.equal(absent.enrolledContextAwareness, undefined)
        assert.equal(warnings.length, 2)
        assert.match(warnings[1], /policy is absent/)
    })

    it("keeps the transient policy through compaction, clears it on full reset, and omits it from persistence", () => {
        const config = freshConfig()
        const state = makeManagedState("agent")
        state.enrolledContextAwareness = configApi.resolveEnrolledContextAwarenessPolicy(
            config.contextAwareness,
            "agent",
        )
        const enrolled = state.enrolledContextAwareness
        const snapshot = persistenceApi.snapshotPersistedSessionState(state)
        assert.equal(Object.hasOwn(snapshot.session, "enrolledContextAwareness"), false)

        stateUtilsApi.resetOnCompaction(state)
        assert.strictEqual(state.enrolledContextAwareness, enrolled)
        stateApi.resetSessionState(state)
        assert.equal(state.enrolledContextAwareness, undefined)
    })

    it("lets a fork target derive its own authoritative policy on current native enrollment", async () => {
        // PORT_M: current target identity chooses policy. RETIRE_H: v1 source-snapshot,
        // sidecar publication and chat.message custody are not the v2 fork producer.
        const h = await harness((config) => {
            config.contextAwareness.agentOverrides = { build: { mode: "cyclic" } }
        })
        try {
            await h.prepare()
            const source = h.owner.sessions.get(SESSION)!.policy!
            assert.equal(source.enrolledContextAwareness?.configuredMode, "cyclic")
            const parent = structuredClone(await h.core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" }))
            const sessionID = "ses_cp039_fork_target" as typeof SESSION
            const fork = h.core.drive.fork({ sessionID, eventID: "evt_cp039_policy", through: 3 })
            assert.equal(Object.hasOwn(decodeIcmV2State(fork.snapshot.state), "enrolledContextAwareness"), false)
            const targetConfig = configApi.deepCloneConfig(h.config)
            targetConfig.contextAwareness.agentOverrides = {
                "target-agent": { mode: "optimize", thresholds: { critical: 87 } },
            }
            // Each load has genuinely empty owner/reader/accounting stores, not restored v1 memory.
            for (const delivered of [true, false]) {
                const core = createFake([], { sessionID, snapshot: structuredClone(fork.snapshot) })
                let owner!: ReturnType<typeof createIcmV2Owner>
                const services = createIcmV2DriverServices({ context: core.domain, config: targetConfig,
                    logger: h.logger, ordinaryCounters: h.ordinaryCounters,
                    getSlot: (sid) => owner.sessions.get(sid), applied() {}, queueDropped() {} })
                owner = createIcmV2Owner({ context: core.domain }, { config: targetConfig, reader: services.reader,
                    isSubagent: async () => false, enrollmentReady: () => true,
                    hooks: { preRender: services.preRender, project: services.accounting.project,
                        floor: services.floor.floor, prepared: services.accounting.prepared },
                    invalidatePlaceholders: services.invalidateSelection, queueDropped: services.queueDropped, log() {}, warn() {} })
                const registration = await owner.register()
                try {
                    if (delivered) await core.drive.lifecycle(fork.event)
                    const view = await core.domain.view(sessionID, { presented: false, boundary: "latest" })
                    await core.drive.preRender({ ...facts(view.revision, sessionID), agent: "target-agent" as any,
                        model, apiModelID: model.id })
                    assert.equal(core.drive.status().status, "active")
                    const target = owner.sessions.get(sessionID)!.policy!
                    assert.equal(target.agentName, "target-agent")
                    assert.equal(target.modelId, model.id)
                    assert.equal(target.enrolledContextAwareness?.configuredMode, "optimize")
                    assert.equal(target.enrolledContextAwareness?.thresholds.critical, 87)
                    assert.notStrictEqual(target.enrolledContextAwareness, source.enrolledContextAwareness)
                } finally { await registration.dispose(); services.dispose() }
            }
            assert.deepEqual(await h.core.domain.view(SESSION, { presented: false, bodies: true, boundary: "latest" }), parent)
            assert.equal(source.enrolledContextAwareness?.configuredMode, "cyclic")
        } finally { await h.close() }
    })

    it("cold recovery pins the first model for precedence and stores policy before use", async () => {
        const sessionID = `ses_cp039_cold_${Date.now()}`
        const seed = makeManagedState("cold-agent")
        seed.sessionId = sessionID
        assert.equal(await persistenceApi.saveSessionState(seed, noopLogger, []), true)

        const config = freshConfig()
        config.contextAwareness.modelModes = {
            "first-model": "optimize",
            "later-model": "cyclic",
        }
        const sessions = new Map<string, any>()
        const policyLogs: Array<{ message: string; details: any }> = []
        const logger = {
            ...noopLogger,
            forSession() {
                return this
            },
            info(message: string, details: any) {
                if (message === "Enrolled context-awareness policy") {
                    policyLogs.push({ message, details })
                }
            },
        }
        const handler = hooksApi.createSystemPromptHandler(sessions, logger, config, hostSessionClient([]))
        const output = { system: ["base system"] }
        await handler(
            {
                sessionID,
                model: legacyObservedModel({
                    modelID: "first-model",
                    limit: { context: 400_000, output: 32_000 },
                }),
            },
            output,
        )
        const recovered = sessions.get(sessionID)
        assert.ok(recovered)
        assert.equal(recovered.modelId, "first-model")
        assert.equal(recovered.enrolledContextAwareness.configuredMode, "optimize")
        assert.equal(recovered.enrolledContextAwareness.modeSource, "modelMode")
        assert.equal(policyLogs.length, 1)
        assert.deepEqual(
            policyLogs[0].details.thresholds,
            recovered.enrolledContextAwareness.thresholds,
        )
        assert.deepEqual(
            policyLogs[0].details.accumulationInterval,
            recovered.enrolledContextAwareness.accumulationInterval,
        )
        const enrolled = recovered.enrolledContextAwareness

        await handler(
            {
                sessionID,
                model: legacyObservedModel({
                    modelID: "later-model",
                    limit: { context: 100_000, output: 16_000 },
                }),
            },
            output,
        )
        assert.equal(recovered.modelId, "first-model")
        assert.strictEqual(recovered.enrolledContextAwareness, enrolled)
        assert.equal(recovered.resolvedMode, "optimize")
        assert.equal(policyLogs.length, 1)
    })

    it("leaves cold legacy recovery without persisted agent identity outside managed recovery", async () => {
        const sessionID = `ses_cp039_cold_absent_${Date.now()}`
        const seed = stateApi.createSessionState()
        seed.sessionId = sessionID
        assert.equal(await persistenceApi.saveSessionState(seed, noopLogger, []), true)

        const config = freshConfig()
        config.contextAwareness.modelModes = { "cold-model": "optimize" }
        config.contextAwareness.agentOverrides = { known: { mode: "cyclic" } }
        const warnings: string[] = []
        const logger = {
            ...noopLogger,
            forSession() {
                return this
            },
            warn(message: string) {
                warnings.push(message)
            },
        }
        const sessions = new Map<string, any>()
        const handler = hooksApi.createSystemPromptHandler(sessions, logger, config, hostSessionClient([]))
        await handler(
            {
                sessionID,
                model: legacyObservedModel({
                    modelID: "cold-model",
                    limit: { context: 400_000, output: 32_000 },
                }),
            },
            { system: ["base"] },
        )

        assert.equal(sessions.has(sessionID), false)
        assert.equal(warnings.length, 1)
        assert.match(warnings[0], /outside managed recovery/)
    })

    it("re-resolves enrolled auto against each system limit without reselecting policy", async () => {
        const config = freshConfig()
        config.contextAwareness.modeAutoThreshold = 300_000
        config.contextAwareness.agentOverrides = { autoAgent: { mode: "auto" } }
        const state = makeManagedState("autoAgent")
        state.enrolledContextAwareness = configApi.resolveEnrolledContextAwarenessPolicy(
            config.contextAwareness,
            "autoAgent",
            "enrollment-model",
        )
        const enrolled = state.enrolledContextAwareness
        const sessions = new Map([["ses-auto", state]])
        const handler = hooksApi.createSystemPromptHandler(sessions, noopLogger, config, hostSessionClient([]))

        await handler(
            {
                sessionID: "ses-auto",
                model: legacyObservedModel({
                    modelID: "later-one",
                    limit: { context: 200_000, output: 16_000 },
                }),
            },
            { system: ["base"] },
        )
        assert.equal(state.resolvedMode, "cyclic")
        await handler(
            {
                sessionID: "ses-auto",
                model: legacyObservedModel({
                    modelID: "later-two",
                    limit: { context: 300_000, output: 32_000 },
                }),
            },
            { system: ["base"] },
        )
        assert.equal(state.resolvedMode, "optimize")
        await handler(
            {
                sessionID: "ses-auto",
                model: legacyObservedModel({
                    modelID: "later-three",
                    limit: { context: 500_000, output: 32_000 },
                }),
            },
            { system: ["base"] },
        )
        assert.equal(state.resolvedMode, "optimize")
        assert.strictEqual(state.enrolledContextAwareness, enrolled)
    })
})

describe("CP-039 true consumers and diagnostics", () => {
    it("keeps one distinctive enrolled policy across all five true consumers", async () => {
        // PORT_M: policy identity across prompt, accumulation, capacity presentation,
        // autonomous recovery and CLI. RETIRE_H: applyOverflowProtection's v1 writer and
        // its hand-edited transaction base; actual Core usage/projection supplies all amounts.
        const h = await createA3Fixture({ carrier: "allow", initialTotal: 100,
            model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
            change(config) {
                config.contextAwareness.mode = "cyclic"
                config.contextAwareness.thresholds = { advisory: 0, managementPhase: 90, critical: 96 }
                config.contextAwareness.agentOverrides = { build: { mode: "optimize",
                    thresholds: { advisory: 5, managementPhase: 50, critical: 70 },
                    accumulationInterval: { cyclic: 7, optimize: 10000 } } }
                config.contextAwareness.accumulationInterval.compact = 250000
                config.contextAwareness.overflowProtection.safetyMargin = 2000
                config.contextAwareness.overflowProtection.operationalRoom = 4000
            } })
        try {
            const state = h.state(), enrolled = state.enrolledContextAwareness!
            assert.deepEqual(enrolled.thresholds, { advisory: 5, managementPhase: 50, critical: 70 })
            assert.deepEqual(enrolled.accumulationInterval, { cyclic: 7, optimize: 10000, compact: 250000 })
            const first = await h.prepare("msg_five_below")
            assert.equal(state.resolvedMode, "optimize")
            assert.ok(first.event.system.some((part) => part.type === "text" && part.text.includes("Assessment-Checkpoint Protocol")))
            await h.complete("msg_five_below", 5100)
            await h.prepare("msg_five_count")
            assert.equal(state.assessmentCheckpointActive, false, "5K work is below the enrolled 10K interval, not the fixture's global 3K")
            await h.complete("msg_five_count", 10100)
            await h.prepare("msg_five_capacity")
            assert.equal(state.assessmentCheckpointActive, true)
            assert.strictEqual(state.enrolledContextAwareness, enrolled)

            h.window(50000)
            await h.complete("msg_five_capacity", 30000)
            const capacity = await h.prepare("msg_five_reading")
            assert.equal(state.phaseReason, "capacity-threshold")
            assert.equal(state.contextAwareness.managementPhaseShown, true)
            assert.ok(capacity.tail.some((text) => text.includes("MANAGEMENT PHASE")))
            assert.strictEqual(state.enrolledContextAwareness, enrolled)

            await h.complete("msg_five_reading", 40000)
            const figure = await recoverAgentOverflow(h, "msg_five_floor")
            const pct = Math.round(100 * figure / state.contextAwareness.usableCapacity!)
            assert.ok(pct >= enrolled.thresholds.critical && pct < h.config.contextAwareness.thresholds.critical,
                `rounded ${pct}% must reach the enrolled critical threshold, not the global one`)
            assert.equal(state.contextAwareness.criticalActive, true)
            assert.equal(state.phaseReason, "capacity-threshold", "a nested floor does not rename capacity ownership")
            assert.strictEqual(state.enrolledContextAwareness, enrolled)

            // CLI refusal-kernel preconditions, not a claimed phase-close or persisted command.
            state.contextAwareness.managementPhaseActive = false
            state.phaseReason = null
            state.initManagementUsedThisEpoch = true
            state.accumulationCounter = 0
            const init = await initManagementApi.handleInitManagement({ state, config: h.config,
                logger: h.toolContext.logger, sessionId: h.sid, client: {}, messages: [] })
            assert.match(init.message, /~10\.0K additional tokens/)
            assert.strictEqual(state.enrolledContextAwareness, enrolled)
        } finally { await h.close() }
    })

    it("uses the enrolled accumulation interval in updateContextUsage", () => {
        const config = freshConfig()
        config.contextAwareness.agentOverrides = {
            worker: {
                mode: "optimize",
                thresholds: { managementPhase: 50, critical: 80 },
                accumulationInterval: { optimize: 10 },
            },
        }
        const state = makeManagedState("worker")
        state.modelContextLimit = 1_000
        state.contextAwareness.usableCapacity = 1_000

        hooksApi.updateContextUsage(
            state,
            config,
            noopLogger,
            assistantUsage("a1", 100),
            new Set<string>(),
            false,
        )
        hooksApi.updateContextUsage(
            state,
            config,
            noopLogger,
            assistantUsage("a2", 120),
            new Set<string>(),
            false,
        )
        assert.equal(state.assessmentCheckpointActive, true)
        assert.equal(state.contextAwareness.activated, true)
        assert.equal(state.enrolledContextAwareness?.accumulationInterval.optimize, 10)
    })

    it("uses enrolled thresholds for injection instead of the global tuple", () => {
        const config = freshConfig()
        config.contextAwareness.thresholds = { advisory: 0, managementPhase: 90, critical: 96 }
        config.contextAwareness.agentOverrides = {
            worker: { thresholds: { managementPhase: 50, critical: 80 } },
        }
        const state = makeManagedState("worker")
        state.contextAwareness.activated = true
        state.contextAwareness.lastTokenCount = 600
        state.contextAwareness.lastTokenCountProvenance = "measured"
        state.contextAwareness.lastUsagePct = 60
        state.modelContextLimit = 1_000
        state.contextAwareness.usableCapacity = 1_000
        const messages: any[] = [
            {
                info: { id: "u1", sessionID: "s", role: "user", time: { created: Date.now() } },
                parts: [{ type: "text", text: "go" }],
            },
        ]
        injectApi.insertManagementContext(state, config, noopLogger, messages)
        assert.equal(state.contextAwareness.managementPhaseShown, true)
        assert.equal(state.enrolledContextAwareness?.thresholds.managementPhase, 50)
    })

    it("retains the enrolled critical threshold through actual recovery (no transition claim)", async () => {
        const h = await createA3Fixture({ carrier: "allow", initialTotal: 40000,
            model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
            change(config) {
                config.contextAwareness.thresholds = { advisory: 0, managementPhase: 90, critical: 96 }
                config.contextAwareness.agentOverrides = { build: { thresholds: { managementPhase: 60, critical: 70 } } }
                config.contextAwareness.overflowProtection.safetyMargin = 2000
                config.contextAwareness.overflowProtection.operationalRoom = 4000
            } })
        try {
            h.window(50000)
            const figure = await recoverAgentOverflow(h, "msg_override_floor")
            const pct = Math.round(100 * figure / h.state().contextAwareness.usableCapacity!)
            assert.ok(pct >= 70 && pct < h.config.contextAwareness.thresholds.critical,
                `rounded ${pct}% must distinguish the enrolled 70% threshold from the global 96%`)
            assert.equal(h.state().contextAwareness.criticalActive, true)
            assert.equal(h.state().enrolledContextAwareness?.thresholds.critical, 70)
            assert.equal(h.state().phaseReason, "capacity-threshold")
        } finally { await h.close() }
    })

    it("actual withholding clears critical after recovery below the enrolled threshold", async (t) => {
        const h = await createA3Fixture({ carrier: "allow",
            model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
            change(config) {
                config.contextAwareness.thresholds = { advisory: 0, managementPhase: 90, critical: 96 }
                config.contextAwareness.agentOverrides = { build: { thresholds: { managementPhase: 60, critical: 70 } } }
                config.contextAwareness.accumulationInterval.optimize = 10000000
                config.contextAwareness.overflowProtection.safetyMargin = 14000
                config.contextAwareness.overflowProtection.operationalRoom = 4000
            } })
        try {
            // This completed output precedes a genuinely prepared/recorded usage reading.
            // The isolated safety margin moves the real transport trigger below the 40K
            // reading; no extra unremovable growth obscures the below-critical contrast.
            const output = "capacity evidence ".repeat(10000)
            h.append({ id: "msg_critical_evidence", type: "assistant", agent: "build",
                model: { providerID: "openai", id: "gpt-6.1-sol" }, finish: "tool-calls",
                time: { created: 1000, completed: 1001 }, content: [tool("call_critical_evidence", output)] })
            await h.prepare("msg_critical_count")
            await h.complete("msg_critical_count", 40000)
            h.window(50000)
            const step = await h.prepare("msg_critical_recovery", 0, { finish: false })
            const before = criticalFacts(h)
            assert.equal(before.D, 40000, "actual bound provider usage, not a supplied current figure")
            assert.equal(before.usable, 50000)
            assert.equal(before.ordinaryPct, 80)
            assert.ok(before.currentPct !== null && before.currentPct >= 70 && before.currentPct < 96,
                "the actual rounded figure also reaches enrolled critical, not global critical")
            assert.equal(before.critical, true, "the ordinary phase consumer really entered critical before withholding")
            assert.equal(before.phaseReason, "capacity-threshold")
            assert.equal(step.projection.overTrigger, true)
            assert.equal(h.state().stagedOps.length, 0, "this is actual output recovery, not a fabricated queue application")
            const outcome = await h.floor(step)
            assert.equal(outcome.floor.accepted, "commit", JSON.stringify(outcome))
            await h.prepare("msg_critical_recovery", 0, { promote: false })
            const after = criticalFacts(h), receipts = h.services.floorFacts(h.sid)!.acceptedReceipts
            t.diagnostic(JSON.stringify({ before, after, receipts: receipts.map((receipt) => ({ revision: receipt.revision, recordIDs: receipt.recordIDs })) }))
            assert.ok(receipts.length > 0, "the actual accepted floor was consumed")
            assert.equal(h.state().overflowWithheldOutputs.has("call_critical_evidence"), true)
            assert.equal(after.P, before.P)
            assert.equal(after.reading, before.reading, "no later provider usage can explain the changed figure")
            assert.equal(after.N, after.transport)
            assert.ok(after.ordinaryPct !== null && after.ordinaryPct < 70 && after.currentPct !== null && after.currentPct < 70,
                `both actual governing candidates must be below critical: ${JSON.stringify({ before, after })}`)
            assert.equal(h.state().lastManagementSucceeded, false)
            // Normal owed gate: v1 recomputes the flag after withholding. No flag, count,
            // transaction, N or expected outcome is changed to accommodate the current source.
            assert.equal(after.critical, false, `accepted recovery must change true -> false: ${JSON.stringify({ before, after })}`)
        } finally { await h.close() }
    })

    it("uses exact interval-zero truth wording and preserves the nonzero wording", async () => {
        const config = freshConfig()
        config.contextAwareness.agentOverrides = {
            worker: { mode: "cyclic", accumulationInterval: { cyclic: 0 } },
        }
        const state = makeManagedState("worker")
        state.contextAwareness.activated = true
        state.initManagementUsedThisEpoch = true
        const zero = await initManagementApi.handleInitManagement({
            state,
            config,
            logger: noopLogger,
            sessionId: "s",
            client: {},
            messages: [],
        })
        assert.equal(
            zero.message,
            "No accumulation checkpoint is scheduled for the effective cyclic mode.\nICM · WORK PHASE\nNo usable token reading is available since OpenCode last started. The conversation itself is unchanged; this implies nothing about how full the context is.",
        )
        assert.doesNotMatch(zero.message, /~0K/)

        state.enrolledContextAwareness = undefined
        config.contextAwareness.agentOverrides.worker.accumulationInterval!.cyclic = 250_000
        state.accumulationCounter = 50_000
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.contextAwareness.lastTokenCount = 100_000
        state.contextAwareness.lastUsagePct = 10
        state.contextAwareness.lastTokenCountProvenance = "measured"
        const nonzero = await initManagementApi.handleInitManagement({
            state,
            config,
            logger: noopLogger,
            sessionId: "s",
            client: {},
            messages: [],
        })
        assert.equal(
            nonzero.message,
            "init-management unavailable: the management opportunity for this interval has been used. Next assessment checkpoint after ~200.0K additional tokens of accumulated work.\nICM · WORK PHASE\nICM · [context: 100.0K/1000.0K tokens (10%) | ~900.0K before model input limit]",
        )
    })

    it("handles untrusted disabledAgents and latches only after a real false-state emission", async () => {
        const validation = configApi.validateConfigTypes({
            contextAwareness: { disabledAgents: "not-an-array" },
        })
        assert.equal(
            validation.some((error) => error.key === "contextAwareness.disabledAgents"),
            true,
        )

        const configToasts: any[] = []
        const malformedConfig = loadLayeredConfig(
            { contextAwareness: { disabledAgents: "not-an-array" } },
            {},
            configToasts,
        )
        assert.equal(configToasts.length, 1, "malformed config must retain its warning")
        assert.match(configToasts[0].body.message, /contextAwareness\.disabledAgents/)

        const nonArrayErrors: any[] = []
        const nonArray = enrollmentApi.createDisabledAgentCompactionDiagnostic(
            { tui: { showToast: () => Promise.resolve() } },
            { error: (...args: any[]) => nonArrayErrors.push(args) } as any,
            malformedConfig.contextAwareness.disabledAgents,
        )
        await nonArray(false)
        assert.equal(nonArrayErrors.length, 0)

        const errors: any[] = []
        const toasts: any[] = []
        const diagnose = enrollmentApi.createDisabledAgentCompactionDiagnostic(
            {
                tui: {
                    showToast(args: any) {
                        toasts.push(args)
                        return Promise.resolve()
                    },
                },
            },
            { error: (...args: any[]) => errors.push(args) } as any,
            ["zeta", 42, null, "alpha", { unsafe: true }, "zeta"],
        )
        await diagnose(undefined)
        assert.equal(errors.length, 0, "undefined must not emit or latch")
        assert.equal(toasts.length, 0)
        await diagnose(true)
        assert.equal(errors.length, 0, "true must not emit or latch")
        assert.equal(toasts.length, 0)
        await diagnose(false)
        assert.equal(errors.length, 1)
        assert.equal(toasts.length, 1)
        await diagnose(false)
        assert.equal(errors.length, 1, "a real emission latches the closure")
        assert.equal(toasts.length, 1)

        const expected =
            "ICM is disabled for the configured subagents [alpha, zeta], while OpenCode automatic compaction is explicitly disabled. Those sessions have neither ICM context management nor native automatic continuation and may fail at the model input limit. This diagnostic does not provide protection."
        assert.equal(errors[0][0], expected)
        assert.deepEqual(errors[0][1].disabledAgents, ["alpha", "zeta"])
        assert.equal(toasts[0].body.message, expected)
        assert.equal(toasts[0].body.variant, "error")

        for (const compactionAuto of [true, undefined] as const) {
            const freshErrors: any[] = []
            const fresh = enrollmentApi.createDisabledAgentCompactionDiagnostic(
                { tui: { showToast: () => Promise.resolve() } },
                { error: (...args: any[]) => freshErrors.push(args) } as any,
                ["worker"],
            )
            await fresh(compactionAuto)
            assert.equal(freshErrors.length, 0)
        }
    })

    it("contains a rejected diagnostic toast without changing the one-shot log", async () => {
        const errors: any[] = []
        const diagnose = enrollmentApi.createDisabledAgentCompactionDiagnostic(
            { tui: { showToast: () => Promise.reject(new Error("TUI unavailable")) } },
            { error: (...args: any[]) => errors.push(args) } as any,
            ["worker"],
        )
        await assert.doesNotReject(diagnose(false))
        await diagnose(false)
        assert.equal(errors.length, 1)
    })
})
