import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const TEST_ROOT = mkdtempSync(join(tmpdir(), "icm-protection-config-"))
const TEST_CONFIG_HOME = join(TEST_ROOT, "xdg-config")
const TEST_CONFIG_DIR = join(TEST_ROOT, "config-dir")
const GLOBAL_CONFIG_PATH = join(TEST_CONFIG_HOME, "opencode", "icm.jsonc")

const originalConfigHome = process.env.XDG_CONFIG_HOME
const originalConfigDir = process.env.OPENCODE_CONFIG_DIR

// CP-ctx-067 Part A — the shipped tool-name default is empty (only user messages are protected by
// default). This file's subject IS the defaults, so it asserts the new value directly.
const DEFAULT_PROTECTED_TOOLS: string[] = []

let configApi: typeof import("../lib/config.js")
let projectCounter = 0

before(async () => {
    process.env.XDG_CONFIG_HOME = TEST_CONFIG_HOME
    process.env.OPENCODE_CONFIG_DIR = TEST_CONFIG_DIR
    mkdirSync(join(TEST_CONFIG_HOME, "opencode"), { recursive: true })
    mkdirSync(TEST_CONFIG_DIR, { recursive: true })
    configApi = await import("../lib/config.js")
})

after(() => {
    if (originalConfigHome === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = originalConfigHome
    if (originalConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
    else process.env.OPENCODE_CONFIG_DIR = originalConfigDir
    rmSync(TEST_ROOT, { recursive: true, force: true })
})

type ConfigLayer = Record<string, unknown>

function writeLayer(path: string, value: ConfigLayer): void {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(value, null, 2), "utf8")
}

function loadThreeLayers(
    globalConfig: ConfigLayer,
    configDirConfig: ConfigLayer,
    projectConfig: ConfigLayer,
    toasts: any[] = [],
): ReturnType<typeof configApi.getConfig> {
    writeLayer(GLOBAL_CONFIG_PATH, globalConfig)
    writeLayer(join(TEST_CONFIG_DIR, "icm.jsonc"), configDirConfig)

    const project = join(TEST_ROOT, `project-${++projectCounter}`)
    writeLayer(join(project, ".opencode", "icm.jsonc"), projectConfig)

    return configApi.getConfig({
        directory: project,
        client: { tui: { showToast: (toast: any) => { toasts.push(toast); return Promise.resolve() } } },
    } as any)
}

function allProtectionLists(value: string[]): ConfigLayer {
    return {
        commands: { protectedTools: value },
        tools: {
            settings: { protectedTools: value },
            compress: { protectedTools: value },
        },
    }
}

function assertProtectionLists(
    config: ReturnType<typeof configApi.getConfig>,
    value: string[],
): void {
    assert.deepEqual(config.tools.settings.protectedTools, value)
    assert.deepEqual(config.tools.compress.protectedTools, value)
    assert.deepEqual(config.commands.protectedTools, value)
}

describe("CP-ctx-054 tool-name protection list layering", () => {
    it("CP-ctx-073: retired floor blocks warn and are ignored in all three real loader layers", (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] })
        const blocks = [
            { enabled: true, retentionPct: 0.5 },
            { enabled: false, retentionPct: 1 },
            { enabled: "malformed", retentionPct: "obsolete" },
        ]
        // Rotate each obsolete form through global, configDir and project, preserving independent
        // neighboring leaves and precedence. This is the real loader, not a default-only check.
        for (let rotation = 0; rotation < blocks.length; rotation++) {
            const toasts: any[] = []
            const config = loadThreeLayers(
                { contextAwareness: { hardFloor: blocks[rotation],
                    thresholds: { advisory: 11, managementPhase: 81, critical: 97 } } },
                { contextAwareness: { hardFloor: blocks[(rotation + 1) % 3],
                    thresholds: { managementPhase: 87 }, sunsetSteps: 9 } },
                { contextAwareness: { hardFloor: blocks[(rotation + 2) % 3],
                    thresholds: { critical: 96 }, assessmentStepLimit: 8 } },
                toasts,
            )
            assert.equal(Object.hasOwn(config.contextAwareness, "hardFloor"), false)
            assert.deepEqual(config.contextAwareness.thresholds,
                { advisory: 11, managementPhase: 87, critical: 96 })
            assert.equal(config.contextAwareness.sunsetSteps, 9)
            assert.equal(config.contextAwareness.assessmentStepLimit, 8)
            t.mock.timers.tick(7000)
            assert.equal(toasts.length, 3, "each config layer used its ordinary warning path")
            for (const toast of toasts) {
                assert.equal(toast.body.variant, "warning")
                assert.match(toast.body.message, /Unknown keys: contextAwareness\.hardFloor/)
                assert.doesNotMatch(toast.body.message, /expected boolean|expected number/)
            }
        }
        const keys = configApi.getInvalidConfigKeys({ contextAwareness: {
            sunsetSteps: 9, sunsetStep: 9, hardFloor: blocks[0],
        } })
        assert.ok(keys.includes("contextAwareness.sunsetStep"), "confusable unknown is rejected")
        assert.ok(!keys.includes("contextAwareness.sunsetSteps"), "recognized neighbor is accepted")
        assert.ok(keys.includes("contextAwareness.hardFloor.enabled"))
        assert.ok(keys.includes("contextAwareness.hardFloor.retentionPct"))
    })

    it("inherits shipped defaults when every layer omits the keys", () => {
        const config = loadThreeLayers({}, {}, {})

        assert.deepEqual(config.tools.settings.protectedTools, DEFAULT_PROTECTED_TOOLS)
        assert.deepEqual(config.tools.compress.protectedTools, [])
        assert.deepEqual(config.commands.protectedTools, DEFAULT_PROTECTED_TOOLS)
    })

    it("POSITIVE CONTROL for the empty default: a nonempty layer is still honoured", () => {
        // Without this, "inherits an empty default" and "ignores every layer" read alike.
        const config = loadThreeLayers(allProtectionLists(["task"]), {}, {})
        assertProtectionLists(config, ["task"])
    })

    // CP-ctx-067 Part A T1 — the two managed-content keys layer like protectedUserMessages. They
    // live here rather than in cp067-protection-config.test.ts because the global config path is
    // fixed when config.ts first loads, and this file is the one that loads it after redirecting.
    it("CP-ctx-067: both keys default false; a global layer switches them on", () => {
        const none = loadThreeLayers({}, {}, {})
        assert.equal(none.protectedCompressedBlocks, false)
        assert.equal(none.protectedDistilledOutputs, false)
        const on = loadThreeLayers(
            { protectedCompressedBlocks: true, protectedDistilledOutputs: true },
            {},
            {},
        )
        assert.equal(on.protectedCompressedBlocks, true, "POSITIVE CONTROL: a layer is honoured")
        assert.equal(on.protectedDistilledOutputs, true)
    })

    it("CP-ctx-067: the project layer overrides the global one, per key", () => {
        const config = loadThreeLayers(
            { protectedCompressedBlocks: true, protectedDistilledOutputs: true },
            {},
            { protectedCompressedBlocks: false },
        )
        assert.equal(config.protectedCompressedBlocks, false, "project turned blocks off")
        assert.equal(config.protectedDistilledOutputs, true, "an absent project key inherits")
    })

    it("CP-ctx-067: $OPENCODE_CONFIG_DIR sits between global and project", () => {
        const config = loadThreeLayers(
            { protectedDistilledOutputs: false },
            { protectedDistilledOutputs: true },
            {},
        )
        assert.equal(config.protectedDistilledOutputs, true)
    })

    it("CP-ctx-067: a wrong-typed value is ignored, so \"true\" as a string cannot switch it", () => {
        const config = loadThreeLayers(
            { protectedCompressedBlocks: false },
            {},
            { protectedCompressedBlocks: "true" },
        )
        assert.equal(config.protectedCompressedBlocks, false, "the lower layer's value stands")
    })

    for (const [name, layers] of [
        ["global", [allProtectionLists([]), {}, {}]],
        ["$OPENCODE_CONFIG_DIR", [allProtectionLists(["lower"]), allProtectionLists([]), {}]],
        [
            "project",
            [
                allProtectionLists(["global"]),
                allProtectionLists(["middle"]),
                allProtectionLists([]),
            ],
        ],
    ] as const) {
        it(`treats an explicit [] in the ${name} layer as an empty replacement`, () => {
            const config = loadThreeLayers(layers[0], layers[1], layers[2])
            assertProtectionLists(config, [])
        })
    }

    it("uses an explicit nonempty list exactly and de-duplicates it for all three relations", () => {
        const config = loadThreeLayers(
            allProtectionLists(["global", "shared"]),
            allProtectionLists(["middle", "shared"]),
            allProtectionLists(["project", "project", "shared", "project"]),
        )

        assertProtectionLists(config, ["project", "shared"])
    })

    it("inherits each lower relation independently when an upper layer omits that key", () => {
        const config = loadThreeLayers(
            allProtectionLists(["global"]),
            {
                commands: { protectedTools: ["middle-command"] },
                tools: { settings: { protectedTools: ["middle-body"] } },
            },
            { tools: { compress: { protectedTools: ["project-anchor"] } } },
        )

        assert.deepEqual(config.tools.settings.protectedTools, ["middle-body"])
        assert.deepEqual(config.tools.compress.protectedTools, ["project-anchor"])
        assert.deepEqual(config.commands.protectedTools, ["middle-command"])
    })

    it("continues to accumulate and de-duplicate protectedFilePatterns across all three layers", () => {
        const config = loadThreeLayers(
            { protectedFilePatterns: ["**/*.global", "**/*.shared"] },
            { protectedFilePatterns: ["**/*.middle", "**/*.shared"] },
            { protectedFilePatterns: ["**/*.project", "**/*.middle"] },
        )

        assert.deepEqual(config.protectedFilePatterns, [
            "**/*.global",
            "**/*.shared",
            "**/*.middle",
            "**/*.project",
        ])
    })
})

describe("CP-ctx-054 protection schema contract", () => {
    const COMMAND_DESCRIPTION =
        "Tool names whose outputs /icm sweep will not prune. The default is [] — sweep skips no tool by name. This array REPLACES the default (or lower-layer) list: an absent key inherits it, an explicit list is used exactly as written, and [] disables sweep protection. To extend a lower layer's list, restate it alongside the additions. Tool-name lists replace across config files (global, $OPENCODE_CONFIG_DIR, project); only protectedFilePatterns accumulates. Sweep has no promotion path. Governs /icm sweep only — extract-distill/prune protection is tools.settings.protectedTools; compress anchoring is tools.compress.protectedTools."
    const SETTINGS_DESCRIPTION =
        "Tool names whose outputs are protected from extract-distill and prune until promoted (icm-cmd promote) or an in-session reset. Governs synchronous tool outputs and asynchronous Task callback regions alike. The default is [] — no tool's outputs are protected by name. This array REPLACES the default (or lower-layer) list: an absent key inherits it, an explicit list is used exactly as written, and [] disables this protection. To extend a lower layer's list, restate it alongside the additions. Compress anchoring is governed separately by tools.compress.protectedTools, and /icm sweep by commands.protectedTools. Overflow protection is a separate axis and does not consult this list."
    const COMPRESS_DESCRIPTION =
        "Tool names whose outputs are compress anchors while protected: a synchronous output remains with its containing message's reasoning and assistant text, while other outputs in that message remain compress candidates unless independently protected or preserved; an asynchronous Task callback keeps its whole containing message. Promotion (icm-cmd promote) lifts this anchor for the phase; other holds on the same message — another protected output, a user-authored message, a file-pattern match, recency, or an output named in preserve — are independent of it. This array REPLACES the default (or lower-layer) list: an absent key inherits it, an explicit list is used exactly as written, and [] means no tool anchors by protection — a range folds every message no other hold or preserve keeps. The default is []. When task is not in this list, the management-entry notice tells the agent so."
    const LEGACY_STEP_DESCRIPTION =
        "DCP-compatible step-based recency protection for tool outputs. Governs ONLY while contextAwareness.enabled is false; when it is true (the default), contextAwareness.stepProtection governs and this object is ignored — a config carrying both has no runtime tell, so /icm context names the governing key. The active hold excludes the most recent N steps (LLM API calls) from extract-distill, prune, promote, /icm sweep, and compress (a held synchronous output remains with its containing message's reasoning and assistant text while that message's other outputs remain governed independently; a held asynchronous Task callback keeps its whole containing message). Lifted only by an in-session reset — never by promotion."
    const ACTIVE_STEP_DESCRIPTION =
        "Steps (LLM API calls) before a tool output or Task callback becomes eligible for management (0 = disabled). Authoritative while contextAwareness.enabled is true — the top-level stepProtection object is then ignored. The hold applies to extract-distill, prune, promote, /icm sweep, and compress; an in-session reset lifts it, promotion does not."
    const FILE_PATTERN_DESCRIPTION =
        "Glob patterns (**, *, ?) matched against the file paths a tool call names: any tool's filePath parameter, multiedit's top-level and per-edit filePath, and the file lines of apply_patch's patchText. Other parameter shapes are not matched. A matching synchronous output is held from every deliberate management operation — extract-distill, prune, promote, /icm sweep, and compress (it remains with its containing message's reasoning and assistant text; other outputs in that message remain governed independently). The hold is not liftable by promotion or reset. This is the one list that ACCUMULATES across config files (global, $OPENCODE_CONFIG_DIR, project); tool-name lists replace. Overflow protection is a separate axis and does not consult it. Example: '**/*.config.ts'."
    const PROMOTION_DESCRIPTION =
        "Enable icm-cmd promote, which makes a protected occurrence eligible for the current management phase. When false, every protection relation stays in its unpromoted state (body-protected outputs stay protected; compress anchors stay anchored), the agent's prompts, notices, and reject strings stop offering promotion, and the command refuses. Does not affect in-session reset (contextAwareness.reset)."

    it("publishes exact defaults, relation scopes, merge policy, and governing step key", () => {
        const schemaPath = fileURLToPath(new URL("../icm.schema.json", import.meta.url))
        const schema = JSON.parse(readFileSync(schemaPath, "utf8"))
        const properties = schema.properties
        const commandTools = properties.commands.properties.protectedTools
        const settingsTools = properties.tools.properties.settings.properties.protectedTools
        const compressTools = properties.tools.properties.compress.properties.protectedTools

        assert.deepEqual(commandTools.default, DEFAULT_PROTECTED_TOOLS)
        assert.deepEqual(properties.commands.default.protectedTools, DEFAULT_PROTECTED_TOOLS)
        assert.equal(commandTools.description, COMMAND_DESCRIPTION)

        assert.deepEqual(settingsTools.default, DEFAULT_PROTECTED_TOOLS)
        assert.equal(settingsTools.description, SETTINGS_DESCRIPTION)

        // CP-ctx-067 Part A — the compress-anchor default is empty.
        assert.deepEqual(compressTools.default, [])
        assert.equal(compressTools.description, COMPRESS_DESCRIPTION)

        assert.equal(properties.stepProtection.description, LEGACY_STEP_DESCRIPTION)
        assert.equal(
            properties.contextAwareness.properties.stepProtection.description,
            ACTIVE_STEP_DESCRIPTION,
        )
        assert.equal(properties.protectedFilePatterns.description, FILE_PATTERN_DESCRIPTION)
        assert.equal(
            properties.contextAwareness.properties.promotion.properties.enabled.description,
            PROMOTION_DESCRIPTION,
        )

        // CP-ctx-067 Part A — the two managed-content relations, beside protectedUserMessages.
        for (const key of ["protectedCompressedBlocks", "protectedDistilledOutputs"]) {
            assert.equal(properties[key].type, "boolean", key)
            assert.equal(properties[key].default, false, key)
            assert.match(properties[key].description, /promot/, `${key}: names what lifts it`)
        }
        const keys = Object.keys(properties)
        assert.deepEqual(
            keys.slice(keys.indexOf("protectedUserMessages"), keys.indexOf("protectedUserMessages") + 3),
            ["protectedUserMessages", "protectedCompressedBlocks", "protectedDistilledOutputs"],
            "the two keys follow protectedUserMessages",
        )
    })
})
