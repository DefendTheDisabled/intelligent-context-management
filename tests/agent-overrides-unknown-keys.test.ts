// Author: Partner-Opus 2026-11-22T22:45-06:00 — ICM 3.0.3: an unknown agentOverrides key is left out of its entry and
// reported once; the entry's recognized settings still apply. Each kept case is paired with an invalid one that is still
// refused. Needs no C0 export, so `npm run test:public` runs it.
import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const TEST_ROOT = mkdtempSync(join(tmpdir(), "icm-agent-override-unknown-"))
const TEST_CONFIG_HOME = join(TEST_ROOT, "xdg-config")
const TEST_CONFIG_DIR = join(TEST_ROOT, "config-dir")
const originalConfigHome = process.env.XDG_CONFIG_HOME
const originalConfigDir = process.env.OPENCODE_CONFIG_DIR

let configApi: typeof import("../lib/config.js")

before(async () => {
    process.env.XDG_CONFIG_HOME = TEST_CONFIG_HOME
    process.env.OPENCODE_CONFIG_DIR = TEST_CONFIG_DIR
    mkdirSync(join(TEST_CONFIG_HOME, "opencode"), { recursive: true })
    mkdirSync(TEST_CONFIG_DIR, { recursive: true })
    // config.ts captures its global config folder when it loads, so import it only after the folders above are set.
    configApi = await import("../lib/config.js")
})

after(() => {
    if (originalConfigHome === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = originalConfigHome
    if (originalConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
    else process.env.OPENCODE_CONFIG_DIR = originalConfigDir
    rmSync(TEST_ROOT, { recursive: true, force: true })
})

const AGENT = "review-agent"
const ENTRY = `contextAwareness.agentOverrides[${JSON.stringify(AGENT)}]`

function layer(entry: unknown): string {
    return JSON.stringify({ contextAwareness: { agentOverrides: { [AGENT]: entry } } }, null, 2)
}

let projectCounter = 0
/** The real layered load: a lower $OPENCODE_CONFIG_DIR file and a project file; toast messages are captured. */
function load(lower: string, project: string): { config: any; messages: string[] } {
    rmSync(join(TEST_CONFIG_HOME, "opencode", "icm.jsonc"), { force: true })
    writeFileSync(join(TEST_CONFIG_DIR, "icm.jsonc"), lower, "utf8")
    const directory = join(TEST_ROOT, `project-${++projectCounter}`)
    mkdirSync(join(directory, ".opencode"), { recursive: true })
    writeFileSync(join(directory, ".opencode", "icm.jsonc"), project, "utf8")
    const messages: string[] = []
    const config = configApi.getConfig({
        directory,
        client: {
            tui: {
                showToast: (toast: any) => {
                    messages.push(String(toast?.body?.message ?? ""))
                    return Promise.resolve()
                },
            },
        },
        defer: (callback: () => void) => callback(),
    })
    return { config, messages }
}

const policy = (config: any) =>
    configApi.resolveEnrolledContextAwarenessPolicy(config.contextAwareness, AGENT)
const mentions = (messages: string[], text: string) => messages.join("\n").split(text).length - 1

/** The lower layer every layered case sits on: what an ignored project entry falls back to. */
const LOWER = JSON.stringify({
    contextAwareness: {
        thresholds: { advisory: 0, managementPhase: 80, critical: 90 },
        agentOverrides: { [AGENT]: { mode: "cyclic", accumulationInterval: { cyclic: 111 } } },
    },
})

describe("ICM 3.0.3: an unknown agentOverrides key does not discard the entry", () => {
    it("an entry with an unknown key keeps its mode and thresholds and warns once, naming the key", () => {
        const parsed = configApi.parseConfigContent(
            layer({
                mode: "optimize",
                thresholds: { managementPhase: 70, critical: 95 },
                futureKey: true,
            }),
        )
        assert.deepEqual(
            { ...parsed.data!.contextAwareness.agentOverrides[AGENT] },
            {
                mode: "optimize",
                thresholds: { managementPhase: 70, critical: 95 },
            },
            "the recognized settings are copied; the unknown key is not",
        )
        assert.deepEqual(parsed.normalizationWarnings, [], "the entry is not ignored")
        assert.deepEqual(parsed.ignoredUnknownKeys, [`${ENTRY}.futureKey`])

        const { config, messages } = load(
            LOWER,
            layer({
                mode: "optimize",
                thresholds: { managementPhase: 70, critical: 95 },
                futureKey: true,
            }),
        )
        assert.equal(policy(config).configuredMode, "optimize")
        assert.deepEqual(policy(config).thresholds, {
            advisory: 0,
            managementPhase: 70,
            critical: 95,
        })
        assert.equal(
            policy(config).accumulationInterval.cyclic,
            111,
            "the lower layer's leaf still merges",
        )
        assert.equal(
            mentions(messages, "futureKey"),
            1,
            `one warning names the key: ${JSON.stringify(messages)}`,
        )
        assert.match(
            messages.join("\n"),
            /Unknown keys: contextAwareness\.agentOverrides\["review-agent"\]\.futureKey/,
        )
        assert.doesNotMatch(messages.join("\n"), /ignored/, "no warning says the entry was ignored")
    })

    it("CONTROL: an entry with an invalid mode is still ignored, and the lower layer applies", () => {
        const parsed = configApi.parseConfigContent(
            layer({ mode: "active", thresholds: { managementPhase: 70 } }),
        )
        assert.equal(Object.hasOwn(parsed.data!.contextAwareness.agentOverrides, AGENT), false)
        assert.equal(parsed.normalizationWarnings?.length, 1)
        assert.match(parsed.normalizationWarnings![0], /ignored: mode must be/)

        const { config } = load(
            LOWER,
            layer({ mode: "active", thresholds: { managementPhase: 70 } }),
        )
        assert.equal(policy(config).configuredMode, "cyclic")
        assert.equal(policy(config).thresholds.managementPhase, 80)
    })

    it("an unknown thresholds key keeps the entry's known thresholds and is reported by its path", () => {
        const parsed = configApi.parseConfigContent(
            layer({ mode: "optimize", thresholds: { managementPhase: 70, futureLimit: 5 } }),
        )
        assert.deepEqual(
            { ...parsed.data!.contextAwareness.agentOverrides[AGENT] },
            {
                mode: "optimize",
                thresholds: { managementPhase: 70 },
            },
        )
        assert.deepEqual(parsed.ignoredUnknownKeys, [`${ENTRY}.thresholds.futureLimit`])

        const { config, messages } = load(
            LOWER,
            layer({ mode: "optimize", thresholds: { managementPhase: 70, futureLimit: 5 } }),
        )
        assert.equal(policy(config).configuredMode, "optimize")
        assert.equal(policy(config).thresholds.managementPhase, 70)
        assert.equal(mentions(messages, "futureLimit"), 1)
    })

    it("CONTROL: an out-of-range threshold, or thresholds out of order, still reject the entry beside an unknown key", () => {
        for (const thresholds of [
            { managementPhase: 170, futureLimit: 5 },
            { managementPhase: 60, critical: 50, futureLimit: 5 },
        ]) {
            const parsed = configApi.parseConfigContent(layer({ mode: "optimize", thresholds }))
            assert.equal(
                Object.hasOwn(parsed.data!.contextAwareness.agentOverrides, AGENT),
                false,
                JSON.stringify(thresholds),
            )
            assert.equal(parsed.normalizationWarnings?.length, 1, JSON.stringify(thresholds))
            assert.deepEqual(
                parsed.ignoredUnknownKeys,
                [`${ENTRY}.thresholds.futureLimit`],
                "the unknown key is still named",
            )
        }
    })

    it("an unknown accumulationInterval key keeps the entry's known intervals", () => {
        const parsed = configApi.parseConfigContent(
            layer({ mode: "optimize", accumulationInterval: { optimize: 200000, futureMode: 1 } }),
        )
        assert.deepEqual(
            { ...parsed.data!.contextAwareness.agentOverrides[AGENT] },
            {
                mode: "optimize",
                accumulationInterval: { optimize: 200000 },
            },
        )
        assert.deepEqual(parsed.ignoredUnknownKeys, [`${ENTRY}.accumulationInterval.futureMode`])

        const { config, messages } = load(
            LOWER,
            layer({ accumulationInterval: { optimize: 200000, futureMode: 1 } }),
        )
        assert.equal(policy(config).accumulationInterval.optimize, 200000)
        assert.equal(policy(config).accumulationInterval.cyclic, 111)
        assert.equal(mentions(messages, "futureMode"), 1)
    })

    it("CONTROL: a negative interval still rejects the entry", () => {
        const parsed = configApi.parseConfigContent(
            layer({ mode: "optimize", accumulationInterval: { optimize: -1 } }),
        )
        assert.equal(Object.hasOwn(parsed.data!.contextAwareness.agentOverrides, AGENT), false)
        assert.match(
            parsed.normalizationWarnings![0],
            /accumulation interval must be a finite number >= 0/,
        )
    })

    it("a plain extra leaf keeps its entry; a forbidden key beside it still rejects that entry, through the real parser", () => {
        const parsed = configApi.parseConfigContent(`{
            // Real JSONC: comments are intentional.
            "contextAwareness": {
                "agentOverrides": {
                    "plain": { "mode": "optimize", "futureKey": 1 },
                    "forbidden": { "mode": "optimize", "constructor": 1 },
                    "forbidden-nested": { "mode": "optimize", "thresholds": { "managementPhase": 70, "prototype": 1 } }
                }
            }
        }`)
        const overrides = parsed.data!.contextAwareness.agentOverrides
        assert.deepEqual(Object.keys(overrides), ["plain"])
        assert.deepEqual({ ...overrides.plain }, { mode: "optimize" })
        assert.equal(Object.getPrototypeOf(overrides.plain), Object.prototype)
        assert.deepEqual(parsed.ignoredUnknownKeys, [
            'contextAwareness.agentOverrides["plain"].futureKey',
        ])
        assert.equal(parsed.normalizationWarnings?.length, 2)
        for (const warning of parsed.normalizationWarnings!)
            assert.match(warning, /ignored: contains a forbidden raw dynamic key/)
    })

    it("a forbidden key in either duplicate of thresholds or accumulationInterval rejects the entry, even when a clean one wins", () => {
        const entry = (field: string, first: string, second: string) =>
            configApi.parseConfigContent(`{
                "contextAwareness": {
                    "agentOverrides": {
                        "${AGENT}": { "mode": "optimize", "${field}": ${first}, "${field}": ${second} }
                    }
                }
            }`)
        for (const [field, clean] of [
            ["thresholds", `{ "managementPhase": 70 }`],
            ["accumulationInterval", `{ "optimize": 200000 }`],
        ]) {
            for (const [first, second, label] of [
                [`{ "constructor": 1 }`, clean, "forbidden first, the clean object wins"],
                [clean, `{ "prototype": 1 }`, "clean first, the forbidden object wins"],
            ]) {
                const parsed = entry(field, first, second)
                const overrides = parsed.data!.contextAwareness.agentOverrides
                assert.equal(Object.hasOwn(overrides, AGENT), false, `${field}: ${label}`)
                assert.equal(parsed.normalizationWarnings?.length, 1, `${field}: ${label}`)
                assert.match(
                    parsed.normalizationWarnings![0],
                    /ignored: contains a forbidden raw dynamic key/,
                )
            }
            // CONTROL: the same duplicate with a plain unknown key in place of the forbidden one keeps the entry.
            const parsed = entry(field, `{ "futureKey": 1 }`, clean)
            const kept = parsed.data!.contextAwareness.agentOverrides[AGENT]
            assert.deepEqual(
                { ...kept },
                { mode: "optimize", [field]: JSON.parse(clean) },
                `${field}: control`,
            )
            assert.deepEqual(parsed.normalizationWarnings, [])
        }
    })
})
