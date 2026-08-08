import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const TEST_ROOT = mkdtempSync(join(tmpdir(), "icm-snapshot-logging-"))
const TEST_CONFIG_HOME = join(TEST_ROOT, "xdg-config")
const TEST_CONFIG_DIR = join(TEST_ROOT, "config-dir")
const GLOBAL_CONFIG_FILE = join(TEST_CONFIG_HOME, "opencode", "icm.jsonc")
const CONFIG_DIR_FILE = join(TEST_CONFIG_DIR, "icm.jsonc")
const originalConfigHome = process.env.XDG_CONFIG_HOME
const originalConfigDir = process.env.OPENCODE_CONFIG_DIR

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

function writeJson(path: string, value: Record<string, unknown>): void {
    writeFileSync(path, JSON.stringify(value, null, 2), "utf8")
}

function loadLayers(
    globalConfig: Record<string, unknown>,
    configDirConfig?: Record<string, unknown>,
    projectConfig?: Record<string, unknown>,
    toasts: any[] = [],
): any {
    rmSync(GLOBAL_CONFIG_FILE, { force: true })
    rmSync(CONFIG_DIR_FILE, { force: true })
    writeJson(GLOBAL_CONFIG_FILE, globalConfig)
    if (configDirConfig !== undefined) writeJson(CONFIG_DIR_FILE, configDirConfig)

    const project = join(TEST_ROOT, `project-${++projectCounter}`)
    if (projectConfig !== undefined) {
        const projectConfigDir = join(project, ".opencode")
        mkdirSync(projectConfigDir, { recursive: true })
        writeJson(join(projectConfigDir, "icm.jsonc"), projectConfig)
    } else {
        mkdirSync(project, { recursive: true })
    }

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
                        toasts.push(args)
                        return Promise.resolve()
                    },
                },
            },
        } as any)
    } finally {
        globalThis.setTimeout = realSetTimeout
    }
}

describe("CP-044 step 1 — snapshot config", () => {
    it("T-12: snapshots merges independently at global, configDir, and project tiers", () => {
        assert.equal(loadLayers({ snapshots: "management" }).snapshots, "management")
        assert.equal(loadLayers({}, { snapshots: "off" }).snapshots, "off")
        assert.equal(loadLayers({}, undefined, { snapshots: "management" }).snapshots, "management")
    })

    it("T-13: omitted keys load documented defaults without unknown-key warnings", () => {
        const toasts: any[] = []
        const config = loadLayers({ debug: true }, undefined, undefined, toasts)
        assert.equal(config.snapshots, "all")
        assert.deepEqual(config.snapshotRetention, {
            plainDays: 14,
            retainDays: 45,
            sweepIntervalHours: 24,
            sessionCapGiB: 4,
        })
        assert.deepEqual(configApi.getInvalidConfigKeys({ debug: true }), [])
        assert.equal(toasts.length, 0)
    })

    it("T-14: invalid modes, ranges, and non-positive retention values are rejected", () => {
        const errors = configApi.validateConfigTypes({
            snapshots: "sometimes",
            snapshotRetention: {
                plainDays: 46,
                retainDays: 45,
                sweepIntervalHours: 0,
                sessionCapGiB: -1,
            },
        })
        assert.ok(errors.some((error) => error.key === "snapshots"))
        assert.ok(errors.some((error) => error.key === "snapshotRetention"))
        assert.ok(errors.some((error) => error.key === "snapshotRetention.sweepIntervalHours"))
        assert.ok(errors.some((error) => error.key === "snapshotRetention.sessionCapGiB"))

        for (const key of ["plainDays", "retainDays", "sweepIntervalHours"] as const) {
            for (const value of [0, -1, 1.5, Infinity, "1"]) {
                const fieldErrors = configApi.validateConfigTypes({
                    snapshotRetention: { [key]: value },
                })
                assert.ok(
                    fieldErrors.some((error) => error.key === `snapshotRetention.${key}`),
                    `${key}=${String(value)} rejected`,
                )
            }
        }

        assert.equal(
            configApi
                .validateConfigTypes({ snapshotRetention: { sessionCapGiB: 0 } })
                .some((error) => error.key === "snapshotRetention.sessionCapGiB"),
            false,
            "sessionCapGiB=0 is the documented disable value",
        )
    })

    it("T-41: non-global retention is ignored with an explanatory warning", () => {
        const toasts: any[] = []
        const config = loadLayers(
            { snapshotRetention: { plainDays: 10 } },
            { snapshots: "management", snapshotRetention: { retainDays: 20 } },
            { snapshots: "off", snapshotRetention: { sweepIntervalHours: 1 } },
            toasts,
        )

        assert.equal(config.snapshots, "off", "project-tier snapshot gate still applies")
        assert.deepEqual(config.snapshotRetention, {
            plainDays: 10,
            retainDays: 45,
            sweepIntervalHours: 24,
            sessionCapGiB: 4,
        })
        assert.equal(toasts.length, 2)
        for (const toast of toasts) {
            assert.match(toast.body.message, /snapshotRetention is global config only/)
            assert.match(toast.body.message, /ignored/)
        }
    })

    it("T-42: partial retention merges field-wise and deepCloneConfig isolates it", () => {
        const config = loadLayers({ snapshotRetention: { plainDays: 7 } })
        assert.deepEqual(config.snapshotRetention, {
            plainDays: 7,
            retainDays: 45,
            sweepIntervalHours: 24,
            sessionCapGiB: 4,
        })

        const first = configApi.deepCloneConfig(config)
        const second = configApi.deepCloneConfig(config)
        assert.notStrictEqual(first.snapshotRetention, config.snapshotRetention)
        assert.notStrictEqual(first.snapshotRetention, second.snapshotRetention)
        first.snapshotRetention.retainDays = 90
        assert.equal(config.snapshotRetention.retainDays, 45)
        assert.equal(second.snapshotRetention.retainDays, 45)
    })
})
