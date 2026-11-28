import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/**
 * A launcher home sets $OPENCODE_CONFIG_DIR to the global folder itself (as the maintainers'
 * launcher does), so the config-dir layer names the global icm.jsonc. ICM skips that layer
 * when it resolves to the same file: otherwise the file is read twice and its global-only keys are
 * reported as an ignored project occurrence once per activation.
 *
 * ISOLATION (as fix4-memory-limits-config): XDG_CONFIG_HOME points at this process's own temp
 * folder BEFORE the config module is imported, because the global path derives from it.
 */
const TEST_ROOT = mkdtempSync(join(tmpdir(), "icm-config-same-file-"))
const TEST_CONFIG_HOME = join(TEST_ROOT, "xdg-config")
const GLOBAL_DIR = join(TEST_CONFIG_HOME, "opencode")
const originalConfigHome = process.env.XDG_CONFIG_HOME
const originalConfigDir = process.env.OPENCODE_CONFIG_DIR
process.env.XDG_CONFIG_HOME = TEST_CONFIG_HOME
delete process.env.OPENCODE_CONFIG_DIR
mkdirSync(GLOBAL_DIR, { recursive: true })

let configApi: typeof import("../lib/config.js")
before(async () => {
    configApi = await import("../lib/config.js")
})
after(() => {
    if (originalConfigHome === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = originalConfigHome
    if (originalConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
    else process.env.OPENCODE_CONFIG_DIR = originalConfigDir
    rmSync(TEST_ROOT, { recursive: true, force: true })
})

let projects = 0

/** Loads the layers with $OPENCODE_CONFIG_DIR set as given; returns the config and every toast. */
function load(configDir: string | undefined, projectConfig?: object) {
    if (configDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
    else process.env.OPENCODE_CONFIG_DIR = configDir
    const project = join(TEST_ROOT, `project-${++projects}`)
    mkdirSync(join(project, ".opencode"), { recursive: true })
    if (projectConfig !== undefined) {
        writeFileSync(join(project, ".opencode", "icm.jsonc"), JSON.stringify(projectConfig))
    }
    const toasts: any[] = []
    try {
        const config = configApi.getConfig({
            directory: project,
            defer: (callback: () => void) => callback(),
            client: { tui: { showToast: (args: any) => (toasts.push(args), Promise.resolve()) } },
        } as any)
        return { config, toasts, messages: toasts.map((toast) => String(toast.body?.message ?? "")) }
    } finally {
        delete process.env.OPENCODE_CONFIG_DIR
    }
}

/** The global file a launcher home carries: a global-only key, plus one unknown key that every
 *  loading layer reports, so the number of reports counts the loads. Any other config file name in
 *  the global folder is removed first, so the named one is the file both layers select. */
function writeGlobal(name = "icm.jsonc") {
    for (const existing of readdirSync(GLOBAL_DIR)) {
        if (/^(icm|dcp)\.jsonc?$/.test(existing)) rmSync(join(GLOBAL_DIR, existing))
    }
    writeFileSync(
        join(GLOBAL_DIR, name),
        JSON.stringify({ snapshotRetention: { plainDays: 3 }, sameFileProbeKey: 1 }),
    )
}

function assertLoadedOnce(result: ReturnType<typeof load>) {
    assert.equal(result.config.snapshotRetention.plainDays, 3, "the global value applies")
    assert.equal(
        result.messages.filter((message) => /global config only/.test(message)).length,
        0,
        "no global-only warning for the global file read as the config-dir layer",
    )
    assert.equal(
        result.messages.filter((message) => /sameFileProbeKey/.test(message)).length,
        1,
        "the file is validated once, so it was loaded once",
    )
}

describe("the config-dir layer is skipped when it is the global file", () => {
    it("control: with no config dir the global file loads once, without a warning", () => {
        writeGlobal()
        assertLoadedOnce(load(undefined))
    })

    it("the launcher shape, $OPENCODE_CONFIG_DIR = the global folder, loads the file once, with no global-only warning", () => {
        writeGlobal()
        assertLoadedOnce(load(GLOBAL_DIR))
    })

    it("a junction or symlink to the global folder is the same file by its resolved real path", () => {
        writeGlobal()
        const link = join(TEST_ROOT, "linked-config-dir")
        symlinkSync(GLOBAL_DIR, link, process.platform === "win32" ? "junction" : "dir")
        assertLoadedOnce(load(link))
    })

    it("on Windows a differently cased spelling of the global folder is the same file", { skip: process.platform !== "win32" }, () => {
        writeGlobal()
        assertLoadedOnce(load(GLOBAL_DIR.toUpperCase()))
    })

    it("icm.json is read once too", () => {
        writeGlobal("icm.json")
        assertLoadedOnce(load(GLOBAL_DIR))
        writeGlobal()
    })

    it("a lone dcp.jsonc or dcp.json is not read in any layer, and draws no warning (3.1.0)", () => {
        for (const name of ["dcp.jsonc", "dcp.json"]) {
            // The DCP name alone in the global folder, a config dir and the project's .opencode.
            writeGlobal(name)
            const configDir = join(TEST_ROOT, `dcp-config-dir-${name}`)
            mkdirSync(configDir, { recursive: true })
            writeFileSync(join(configDir, name), JSON.stringify({ debug: true, sameFileProbeKey: 1 }))
            const nextProject = join(TEST_ROOT, `project-${projects + 1}`, ".opencode")
            mkdirSync(nextProject, { recursive: true })
            writeFileSync(join(nextProject, name), JSON.stringify({ snapshots: "all", sameFileProbeKey: 1 }))
            const dcpBytes = readFileSync(join(GLOBAL_DIR, name))
            const warned: string[] = []
            const originalWarn = console.warn
            console.warn = (...args: unknown[]) => void warned.push(args.map(String).join(" "))
            let result: ReturnType<typeof load>
            try {
                result = load(configDir)
            } finally {
                console.warn = originalWarn
            }
            // 2.x warned on the console that it was reading the DCP name; nothing is said now, the
            // example icm.jsonc is written as for an empty folder, and the DCP file is left as it was.
            assert.deepEqual(warned, [], `no console warning for the lone ${name}`)
            assert.ok(existsSync(join(GLOBAL_DIR, "icm.jsonc")), `the example icm.jsonc is written beside the lone ${name}`)
            assert.deepEqual(readFileSync(join(GLOBAL_DIR, name)), dcpBytes, `the global ${name} keeps its bytes`)
            assert.equal(
                result.config.snapshotRetention.plainDays,
                configApi.defaultConfig.snapshotRetention.plainDays,
                `the global ${name} is not read`,
            )
            assert.equal(result.config.debug, false, `the config-dir ${name} is not read`)
            assert.equal(result.config.snapshots, "off", `the project ${name} is not read`)
            assert.equal(result.messages.filter((message) => /sameFileProbeKey/.test(message)).length, 0)
            assert.equal(result.messages.filter((message) => /dcp|legacy/i.test(message)).length, 0)
        }
        // CONTROL: the same global content under icm.jsonc is read.
        writeGlobal()
        assertLoadedOnce(load(undefined))
    })

    it("a different config-dir file still loads, and its global-only keys still warn", () => {
        writeGlobal()
        const other = join(TEST_ROOT, "other-config-dir")
        mkdirSync(other, { recursive: true })
        writeFileSync(join(other, "icm.jsonc"), JSON.stringify({ debug: true, snapshotRetention: { plainDays: 9 } }))
        const result = load(other)
        assert.equal(result.config.debug, true, "the config-dir layer applied")
        assert.equal(result.config.snapshotRetention.plainDays, 3, "global-only keys come from the global file")
        assert.equal(
            result.messages.filter((message) => /snapshotRetention is global config only/.test(message)).length,
            1,
            "the other file's global-only key is reported",
        )
    })

    it("a project file with global-only keys still warns, on the launcher shape", () => {
        writeGlobal()
        const result = load(GLOBAL_DIR, { memoryLimits: { rowIndexPoolBytes: 900 * 1024 ** 2 } })
        assert.equal(result.config.memoryLimits.rowIndexPoolBytes, "auto")
        assert.equal(
            result.messages.filter((message) => /memoryLimits is global config only/.test(message)).length,
            1,
            "the project occurrence is reported",
        )
        assert.equal(
            result.messages.filter((message) => /snapshotRetention is global config only/.test(message)).length,
            0,
            "and the global file is still not reported as a project occurrence",
        )
    })
})

describe("isSameConfigFile", () => {
    it("compares resolved real paths, folding case only on Windows", () => {
        // Paths that do not exist cannot be resolved, so only the platform's case rule decides.
        const missing = join(TEST_ROOT, "Missing", "icm.jsonc")
        const recased = join(TEST_ROOT, "MISSING", "ICM.JSONC")
        assert.equal(configApi.isSameConfigFile(missing, recased, "win32"), true)
        assert.equal(configApi.isSameConfigFile(missing, recased, "linux"), false)
        assert.equal(configApi.isSameConfigFile(missing, missing, "linux"), true)
        assert.equal(configApi.isSameConfigFile(missing, join(TEST_ROOT, "Other", "icm.jsonc"), "win32"), false)
    })
})
