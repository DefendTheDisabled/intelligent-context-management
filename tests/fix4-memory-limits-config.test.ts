import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/**
 * fix4 item 3: icm.jsonc `memoryLimits` validation and layering. The process-wide sizing is tested in
 * host-v2-fix4-memory-limits.
 *
 * ISOLATION (as cp071-log-retention): `XDG_CONFIG_HOME` points at this process's own temp folder BEFORE
 * the config module is imported, because the global config path derives from it.
 */
const TEST_ROOT = mkdtempSync(join(tmpdir(), "icm-fix4-limits-"))
const TEST_CONFIG_HOME = join(TEST_ROOT, "xdg-config")
const originalConfigHome = process.env.XDG_CONFIG_HOME
const originalConfigDir = process.env.OPENCODE_CONFIG_DIR
process.env.XDG_CONFIG_HOME = TEST_CONFIG_HOME
delete process.env.OPENCODE_CONFIG_DIR
mkdirSync(join(TEST_CONFIG_HOME, "opencode"), { recursive: true })

let configApi: typeof import("../lib/config.js")
before(async () => { configApi = await import("../lib/config.js") })
after(() => {
    if (originalConfigHome === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = originalConfigHome
    if (originalConfigDir !== undefined) process.env.OPENCODE_CONFIG_DIR = originalConfigDir
    rmSync(TEST_ROOT, { recursive: true, force: true })
})

const MiB = 1024 ** 2, GiB = 1024 ** 3
let projects = 0

function loadLayers(globalConfig: object, projectConfig?: object, toasts: any[] = []) {
    writeFileSync(join(TEST_CONFIG_HOME, "opencode", "icm.jsonc"), JSON.stringify(globalConfig))
    const project = join(TEST_ROOT, `project-${++projects}`)
    mkdirSync(join(project, ".opencode"), { recursive: true })
    if (projectConfig !== undefined) writeFileSync(join(project, ".opencode", "icm.jsonc"), JSON.stringify(projectConfig))
    const realSetTimeout = globalThis.setTimeout
    ;(globalThis as any).setTimeout = (callback: () => void) => { callback(); return 0 }
    try {
        return configApi.getConfig({ directory: project,
            client: { tui: { showToast: (args: any) => (toasts.push(args), Promise.resolve()) } } } as any)
    } finally { globalThis.setTimeout = realSetTimeout }
}

describe("fix4 memoryLimits config", () => {
    it("defaults both limits to auto, and clones them", () => {
        assert.deepEqual(configApi.defaultConfig.memoryLimits, { rowIndexPoolBytes: "auto", recoveryRetentionBytes: "auto" })
        const clone = configApi.deepCloneConfig(configApi.defaultConfig)
        assert.notStrictEqual(clone.memoryLimits, configApi.defaultConfig.memoryLimits)
        assert.deepEqual(clone.memoryLimits, configApi.defaultConfig.memoryLimits)
    })

    it("accepts auto or a whole number of bytes of at least 1 MiB, and rejects anything else with a clear message", () => {
        const errors = (value: unknown) => configApi.validateConfigTypes({ memoryLimits: value })
        const keys = (value: unknown) => errors(value).map((error) => error.key)
        assert.deepEqual(keys({ rowIndexPoolBytes: "auto", recoveryRetentionBytes: "auto" }), [])
        assert.deepEqual(keys({ rowIndexPoolBytes: MiB, recoveryRetentionBytes: 8 * GiB }), [])
        assert.deepEqual(keys({}), [])
        for (const bad of ["AUTO", "512MB", "", 0, -1, 1.5, MiB - 1, 512, true, null, [], {}])
            assert.deepEqual(keys({ rowIndexPoolBytes: bad }), ["memoryLimits.rowIndexPoolBytes"], `rejects ${JSON.stringify(bad)}`)
        assert.deepEqual(keys({ recoveryRetentionBytes: Number.MAX_SAFE_INTEGER + 2 }), ["memoryLimits.recoveryRetentionBytes"])
        assert.deepEqual(keys({ rowIndexPoolBytes: 0, recoveryRetentionBytes: "big" }),
            ["memoryLimits.rowIndexPoolBytes", "memoryLimits.recoveryRetentionBytes"])
        assert.deepEqual(keys("auto"), ["memoryLimits"])
        assert.deepEqual(keys([]), ["memoryLimits"])
        const [message] = errors({ rowIndexPoolBytes: 512 })
        assert.equal(message.expected, '"auto" or a whole number of bytes, at least 1048576 (1 MiB)')
        assert.equal(message.actual, "512")
        assert.equal(errors({ rowIndexPoolBytes: "512MB" })[0].actual, '"512MB"')
        assert.deepEqual(configApi.getInvalidConfigKeys({ memoryLimits: { rowIndexPoolBytes: "auto" } }), [])
        assert.deepEqual(configApi.getInvalidConfigKeys({ memoryLimits: { budgetMB: 630 } }), ["memoryLimits.budgetMB"])
    })

    it("the published schema and the loader agree on each limit's form and bounds (review M1)", () => {
        const schema = JSON.parse(readFileSync(join(import.meta.dirname, "..", "icm.schema.json"), "utf8"))
        const section = schema.properties.memoryLimits
        assert.equal(section.additionalProperties, false)
        assert.deepEqual(Object.keys(section.properties).sort(), ["recoveryRetentionBytes", "rowIndexPoolBytes"])
        for (const key of ["rowIndexPoolBytes", "recoveryRetentionBytes"] as const) {
            const property = section.properties[key]
            assert.equal(property.default, configApi.defaultConfig.memoryLimits[key])
            assert.deepEqual(property.oneOf[0], { type: "string", enum: ["auto"] })
            assert.deepEqual(property.oneOf[1], { type: "integer", minimum: configApi.MEMORY_LIMIT_MIN_BYTES, maximum: Number.MAX_SAFE_INTEGER })
            const accepted = (value: unknown) => configApi.validateConfigTypes({ memoryLimits: { [key]: value } }).length === 0
            assert.equal(accepted(property.oneOf[1].minimum), true)
            assert.equal(accepted(property.oneOf[1].minimum - 1), false)
            assert.equal(accepted(property.oneOf[1].maximum), true)
            assert.equal(accepted(property.oneOf[1].maximum + 1), false, "past the schema's maximum the loader rejects too")
            assert.ok(configApi.VALID_CONFIG_KEYS.has(`memoryLimits.${key}`))
        }
    })

    it("merges field-wise at the global tier, rejects an invalid block whole, and ignores a project occurrence with a warning", () => {
        assert.deepEqual(loadLayers({ memoryLimits: { rowIndexPoolBytes: 300 * MiB } }).memoryLimits,
            { rowIndexPoolBytes: 300 * MiB, recoveryRetentionBytes: "auto" })
        assert.deepEqual(loadLayers({ memoryLimits: { rowIndexPoolBytes: 8 * GiB, recoveryRetentionBytes: 64 * MiB } }).memoryLimits,
            { rowIndexPoolBytes: 8 * GiB, recoveryRetentionBytes: 64 * MiB }, "explicit numbers are kept as given")
        const invalid: any[] = []
        assert.deepEqual(loadLayers({ memoryLimits: { rowIndexPoolBytes: 300 * MiB, recoveryRetentionBytes: 512 } }, undefined, invalid).memoryLimits,
            { rowIndexPoolBytes: "auto", recoveryRetentionBytes: "auto" }, "an invalid block is rejected whole, not half-applied")
        assert.ok(invalid.some((toast) => /memoryLimits\.recoveryRetentionBytes/.test(toast.body.message)),
            "the invalid value is reported to the user")
        const toasts: any[] = []
        const config = loadLayers({ memoryLimits: { recoveryRetentionBytes: 400 * MiB } }, { memoryLimits: { rowIndexPoolBytes: 900 * MiB } }, toasts)
        assert.deepEqual(config.memoryLimits, { rowIndexPoolBytes: "auto", recoveryRetentionBytes: 400 * MiB })
        assert.ok(toasts.some((toast) => /memoryLimits is global config only/.test(toast.body.message)),
            "the project occurrence is reported, not silently dropped")
    })
})
