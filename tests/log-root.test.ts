import { after, afterEach, before, describe, it, mock, type TestContext } from "node:test"
import assert from "node:assert/strict"
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { symlink, unlink } from "node:fs/promises"
import os, { tmpdir } from "node:os"
import { join, parse, resolve } from "node:path"

/**
 * CP-ctx-072 Part D - one log root per process (T-D1 to T-D4) - and Part F - ICM's own
 * folders created owner-only (T-F1, POSIX). CP-ctx-100: the root is `<data>/opencode/log/icm`
 * and follows XDG_DATA_HOME, not the configuration folder (T-1, and T-2 as the re-pointed D1/D2/F1).
 *
 * ISOLATION: every case points XDG_DATA_HOME (where the root lives) and XDG_CONFIG_HOME (where
 * the settings live) at folders under this process's own temp folder (`tests/xdg-isolate.mjs`
 * gives the process its own homes; this file sets its own per case). Both are set here, before
 * any ICM module is imported, because `lib/config.ts` fixes its global config folder at import;
 * the plugin-initialization cases use the config folder for `icm.jsonc` and the data folder for
 * the root.
 *
 * Directory links are junctions on Windows (no privilege needed) and symlinks elsewhere; a
 * platform that refuses to create one skips that case and says why.
 */

const TEST_ROOT = realpathSync.native(mkdtempSync(join(tmpdir(), "icm-log-root-")))
const PLUGIN_HOME = join(TEST_ROOT, "plugin-home")
const PLUGIN_DATA = join(TEST_ROOT, "plugin-data")
const ORIGINAL = {
    configHome: process.env.XDG_CONFIG_HOME,
    dataHome: process.env.XDG_DATA_HOME,
    configDir: process.env.OPENCODE_CONFIG_DIR,
    serverPassword: process.env.OPENCODE_SERVER_PASSWORD,
}
process.env.XDG_CONFIG_HOME = PLUGIN_HOME
process.env.XDG_DATA_HOME = PLUGIN_DATA
delete process.env.OPENCODE_CONFIG_DIR
delete process.env.OPENCODE_SERVER_PASSWORD
mkdirSync(join(PLUGIN_HOME, "opencode"), { recursive: true })
mkdirSync(join(PLUGIN_DATA, "opencode"), { recursive: true })

const LINK_TYPE = process.platform === "win32" ? "junction" : "dir"
const UNAVAILABLE_WARNING = /^\[ICM\] Log folder .+ is unavailable: /

let logRoot: typeof import("../lib/log-root.js")
let logPaths: typeof import("../lib/log-paths.js")
let loggerApi: typeof import("../lib/logger.js")
let maintenance: typeof import("../lib/log-maintenance.js")
let logSweep: typeof import("../lib/commands/log-sweep.js")
let configApi: typeof import("../lib/config.js")

before(async () => {
    logRoot = await import("../lib/log-root.js")
    logPaths = await import("../lib/log-paths.js")
    loggerApi = await import("../lib/logger.js")
    maintenance = await import("../lib/log-maintenance.js")
    logSweep = await import("../lib/commands/log-sweep.js")
    configApi = await import("../lib/config.js")
})

afterEach(() => {
    process.env.XDG_CONFIG_HOME = PLUGIN_HOME
    process.env.XDG_DATA_HOME = PLUGIN_DATA
    logRoot.resetLogRootForTests()
    loggerApi.__resetSessionLogState()
    logSweep.__resetLogSweepForTests()
})

after(() => {
    if (ORIGINAL.configHome === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = ORIGINAL.configHome
    if (ORIGINAL.dataHome === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = ORIGINAL.dataHome
    if (ORIGINAL.configDir !== undefined) process.env.OPENCODE_CONFIG_DIR = ORIGINAL.configDir
    if (ORIGINAL.serverPassword !== undefined) {
        process.env.OPENCODE_SERVER_PASSWORD = ORIGINAL.serverPassword
    }
    rmSync(TEST_ROOT, { recursive: true, force: true })
})

let counter = 0
function fresh(label: string): string {
    const dir = join(TEST_ROOT, `${++counter}-${label}`)
    mkdirSync(dir, { recursive: true })
    return dir
}

/** Point the log root at `home` as its data home (CP-ctx-100: `<data>/opencode/log/icm`). */
function useDataHome(home: string): void {
    process.env.XDG_DATA_HOME = home
    logRoot.resetLogRootForTests()
}

function icmUnder(home: string): string {
    return realpathSync.native(join(home, "opencode", "log", "icm"))
}

/** Create a directory link, or skip the case honestly when the platform refuses. */
async function linkOrSkip(t: TestContext, target: string, path: string): Promise<boolean> {
    try {
        await symlink(target, path, LINK_TYPE)
        return true
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === "EPERM" || code === "EACCES") {
            t.skip(`this platform refused to create a directory ${LINK_TYPE} (${code})`)
            return false
        }
        throw error
    }
}

function canTestPermissions(t: TestContext): boolean {
    if (process.platform === "win32") {
        t.skip("POSIX permission bits do not apply on Windows")
        return false
    }
    if (process.getuid?.() === 0) {
        t.skip("root bypasses the permission check; run as a non-root user (CP-ctx-072 §2 tests)")
        return false
    }
    return true
}

const quiet = { info() {}, error() {} }
const today = (): string => new Date().toISOString().split("T")[0]
const messages = [{ info: { role: "user" }, parts: [{ type: "text", text: "kept" }] }]

/**
 * With the process's root unavailable (it must already be, for `reason`), every consumer
 * refuses cleanly and writes nothing: base, scoped and snapshot-only loggers, `log-sweep`
 * with and without `--status`, and the sweep's own fallback. Shared by T-D4 and CP-ctx-100 T-1.
 */
async function assertUnavailableEverywhere(reason: RegExp): Promise<void> {
    const root = logRoot.currentLogRoot()
    assert.equal(root.available, false)
    const why = !root.available ? root.reason : ""
    assert.match(why, reason)

    // Base, scoped and snapshot-only loggers write nothing; a silent one does not throw.
    const base = new loggerApi.Logger(true, "all")
    base.info("must not land")
    await base.forSession("ses_d4").saveContext("ses_d4", messages)
    base.forSession("ses_d4").info("must not land either")
    await new loggerApi.Logger(false, "all").saveContext("ses_d4_snap", messages)
    assert.doesNotThrow(() => new loggerApi.Logger(false))
    await loggerApi.flushLogs()

    const config = configApi.deepCloneConfig(configApi.defaultConfig)
    const expected = logRoot.logMaintenanceUnavailableMessage(why)
    const run = await logSweep.handleLogSweep({ config, logger: quiet, args: [] })
    assert.deepEqual(run, { success: false, message: expected })
    const status = await logSweep.handleLogSweep({ config, logger: quiet, args: ["--status"] })
    assert.deepEqual(status, { success: true, message: expected })
    await assert.rejects(
        maintenance.runMaintenanceSweep({
            logger: quiet,
            retention: {
                plainDays: 14,
                retainDays: 45,
                sweepIntervalHours: 0,
                sessionCapGiB: 4,
            },
            channel: () => {},
            scheduleHeartbeat: false,
        }),
        { message: expected },
        "the sweep's own fallback refuses rather than resolving a second root",
    )
}

/**
 * Run `body` as if the user's home directory were `home`: `os.homedir` is stubbed (the ESM
 * binding `lib/log-paths.ts` imports is re-synced), and HOME and USERPROFILE name it too, so
 * that a stub which failed to take effect could still not reach the real home. `homedir` is
 * the stub's return value; pass "" for "no home directory".
 */
async function withHome<T>(
    home: string,
    body: () => T | Promise<T>,
    homedir: string = home,
): Promise<T> {
    const stub = mock.method(os, "homedir", () => homedir)
    syncBuiltinESMExports()
    const prior = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
    process.env.HOME = home
    process.env.USERPROFILE = home
    try {
        return await body()
    } finally {
        stub.mock.restore()
        syncBuiltinESMExports()
        for (const [name, value] of Object.entries(prior)) {
            if (value === undefined) delete process.env[name]
            else process.env[name] = value
        }
    }
}

describe("CP-ctx-072 T-D1 - links above ICM's folder are followed", () => {
    it("control: a plain data home resolves to its canonical root", () => {
        const home = fresh("plain")
        useDataHome(home)
        const root = logRoot.currentLogRoot()
        assert.equal(root.available, true)
        assert.equal(root.available && root.path, icmUnder(home))
        assert.equal(logPaths.resolveIcmLogRoot(), icmUnder(home))
    })

    it("a linked data home relocates the whole root", async (t) => {
        const real = fresh("real-home")
        const linked = join(TEST_ROOT, `${++counter}-linked-home`)
        if (!(await linkOrSkip(t, real, linked))) return
        useDataHome(linked)
        const root = logRoot.currentLogRoot()
        assert.equal(root.available, true, root.available ? "" : root.reason)
        assert.equal(root.available && root.path, icmUnder(real))
        assert.equal(
            root.available && root.path.startsWith(linked),
            false,
            "the root is canonical, not spelled through the link",
        )
    })

    it("CP-ctx-100 T-2: a linked opencode folder relocates the whole root", async (t) => {
        const home = fresh("opencode-link-home")
        const elsewhere = fresh("opencode-elsewhere")
        if (!(await linkOrSkip(t, elsewhere, join(home, "opencode")))) return
        useDataHome(home)
        const root = logRoot.currentLogRoot()
        assert.equal(root.available, true, root.available ? "" : root.reason)
        assert.equal(
            root.available && root.path,
            realpathSync.native(join(elsewhere, "log", "icm")),
        )
    })

    it("a linked log folder relocates the whole root", async (t) => {
        const home = fresh("log-link-home")
        const elsewhere = fresh("log-elsewhere")
        mkdirSync(join(home, "opencode"), { recursive: true })
        if (!(await linkOrSkip(t, elsewhere, join(home, "opencode", "log")))) return
        useDataHome(home)
        const root = logRoot.currentLogRoot()
        assert.equal(root.available, true, root.available ? "" : root.reason)
        assert.equal(root.available && root.path, realpathSync.native(join(elsewhere, "icm")))
    })
})

describe("CP-ctx-100 T-1 - the root is <data>/opencode/log/icm and follows XDG_DATA_HOME", () => {
    it("CP-ctx-100 T-1: with XDG_DATA_HOME set the root is under it, and XDG_CONFIG_HOME alone does not move it", () => {
        const data = fresh("t1-data")
        const expected = join(data, "opencode", "log", "icm")
        for (const label of ["a", "b"]) {
            const config = fresh(`t1-config-${label}`)
            process.env.XDG_CONFIG_HOME = config
            useDataHome(data)
            assert.equal(logPaths.configuredIcmLogFolder(), expected)
            const root = logRoot.currentLogRoot()
            assert.equal(root.available, true, root.available ? "" : root.reason)
            assert.equal(root.available && root.path, realpathSync.native(expected))
            // Negative: the old `<config>/opencode/logs/icm` is never the result, and the
            // configuration folder is left exactly as it was (empty).
            assert.notEqual(
                root.available && root.path,
                join(config, "opencode", "logs", "icm"),
                "the old layout is not the result",
            )
            assert.deepEqual(readdirSync(config), [], "nothing is created under the config home")
        }

        // Control: the data home is what the root follows. Moving it moves the root.
        const moved = fresh("t1-data-moved")
        useDataHome(moved)
        const root = logRoot.currentLogRoot()
        assert.equal(root.available, true, root.available ? "" : root.reason)
        assert.equal(root.available && root.path, icmUnder(moved))
        assert.notEqual(icmUnder(moved), icmUnder(data))
    })

    it("CP-ctx-100 T-1: with XDG_DATA_HOME unset or empty the root is <home>/.local/share/opencode/log/icm", async () => {
        for (const mode of ["unset", "empty"] as const) {
            const home = fresh(`t1-home-${mode}`)
            const config = fresh(`t1-home-${mode}-config`)
            const expected = join(home, ".local", "share", "opencode", "log", "icm")
            await withHome(home, () => {
                if (mode === "unset") delete process.env.XDG_DATA_HOME
                else process.env.XDG_DATA_HOME = ""
                // A set configuration folder must not become the fallback either.
                process.env.XDG_CONFIG_HOME = config
                logRoot.resetLogRootForTests()
                // The pure resolver first: nothing is created until the stubbed home is proved.
                assert.equal(logPaths.configuredIcmLogFolder(), expected, `XDG_DATA_HOME ${mode}`)
                const root = logRoot.currentLogRoot()
                assert.equal(root.available, true, root.available ? "" : root.reason)
                assert.equal(root.available && root.path, realpathSync.native(expected))
            })
            assert.deepEqual(readdirSync(config), [], "the config home stays untouched")
        }
    })

    // 3.1.0 review finding 1: the data folder is joined as the host joins it (`path.join`, global-roots.ts)
    // before it is made absolute. On Windows a bare drive is that drive's root to `join` but its working
    // folder to `resolve`; a relative value follows the working folder either way, as the host's does.
    // Only the pure resolver is called: nothing is created at these paths.
    it("3.1.0 T-1: the data folder is joined as the host joins it, for a bare drive and a relative value", () => {
        const original = process.env.XDG_DATA_HOME
        try {
            const cases = process.platform === "win32"
                ? [parse(tmpdir()).root.slice(0, 2), "relative-data-home"]
                : ["relative-data-home"]
            for (const value of cases) {
                process.env.XDG_DATA_HOME = value
                const host = join(join(value, "opencode"), "log")
                assert.equal(logPaths.configuredIcmLogFolder(), resolve(join(host, "icm")), `XDG_DATA_HOME=${value}`)
            }
            if (process.platform === "win32") {
                const drive = parse(tmpdir()).root.slice(0, 2)
                process.env.XDG_DATA_HOME = drive
                assert.equal(logPaths.configuredIcmLogFolder(), join(`${drive}\\`, "opencode", "log", "icm"),
                    "a bare drive is that drive's root, never the working folder")
            }
        } finally {
            if (original === undefined) delete process.env.XDG_DATA_HOME
            else process.env.XDG_DATA_HOME = original
        }
    })

    it("CP-ctx-100 T-1: with XDG_DATA_HOME unset and no home directory the root is unavailable, named (location unknown), and nothing is written", async () => {
        // An unguarded fallback would resolve relative to the working folder, so the case runs in
        // an empty one and checks that it stays empty. The folder named by HOME and USERPROFILE is
        // there so a failed stub still could not reach the real home.
        const working = fresh("t1-nohome-cwd")
        const guard = fresh("t1-nohome-guard")
        const stderr = mock.method(console, "error", () => {})
        const priorWorking = process.cwd()
        try {
            await withHome(
                guard,
                async () => {
                    delete process.env.XDG_DATA_HOME
                    logRoot.resetLogRootForTests()
                    process.chdir(working)
                    assert.equal(os.homedir(), "", "control: the stub is in effect")
                    assert.throws(() => logPaths.configuredIcmLogFolder(), /no data folder/)
                    assert.throws(() => logPaths.resolveIcmLogRoot(), /no data folder/)

                    await assertUnavailableEverywhere(
                        /no data folder: XDG_DATA_HOME is unset and there is no home directory/,
                    )
                    const warnings = stderr.mock.calls
                        .map((call) => String(call.arguments[0]))
                        .filter((line) => UNAVAILABLE_WARNING.test(line))
                    assert.equal(warnings.length, 1, "one warning, from the first resolution")
                    assert.ok(warnings[0].includes("(location unknown)"), warnings[0])
                    assert.ok(warnings[0].includes("no data folder"), warnings[0])
                },
                "",
            )
        } finally {
            process.chdir(priorWorking)
            stderr.mock.restore()
        }
        assert.deepEqual(readdirSync(working), [], "nothing was written, not even beside the cwd")
        assert.deepEqual(readdirSync(guard), [], "nothing was written under any home")
    })
})

describe("CP-ctx-072 T-D2 - ICM's own folder must be a real directory", () => {
    it("a link at icm is refused and nothing is written through it", async (t) => {
        const home = fresh("icm-link-home")
        const outside = fresh("icm-link-target")
        mkdirSync(join(home, "opencode", "log"), { recursive: true })
        if (!(await linkOrSkip(t, outside, join(home, "opencode", "log", "icm")))) return
        useDataHome(home)
        assert.throws(
            () => logPaths.resolveIcmLogRoot(),
            /refuses a (?:linked|reparse-point) folder/,
        )

        const stderr = mock.method(console, "error", () => {})
        try {
            const root = logRoot.currentLogRoot()
            assert.equal(root.available, false)
            assert.match(
                !root.available ? root.reason : "",
                /refuses a (?:linked|reparse-point) folder/,
            )
            const logger = new loggerApi.Logger(true, "all")
            logger.info("must not land")
            await logger.forSession("ses_d2").saveContext("ses_d2", messages)
            await loggerApi.flushLogs()
        } finally {
            stderr.mock.restore()
        }
        assert.deepEqual(readdirSync(outside), [], "nothing reached the link's target")
    })

    it("a file at icm is refused", () => {
        const home = fresh("icm-file-home")
        mkdirSync(join(home, "opencode", "log"), { recursive: true })
        writeFileSync(join(home, "opencode", "log", "icm"), "not a folder")
        useDataHome(home)
        const stderr = mock.method(console, "error", () => {})
        try {
            const root = logRoot.currentLogRoot()
            assert.equal(root.available, false)
            assert.match(!root.available ? root.reason : "", /is not a directory/)
        } finally {
            stderr.mock.restore()
        }
    })

    it("an unavailable root warns once on stderr, naming the folder and the reason", () => {
        const home = fresh("warn-home")
        mkdirSync(join(home, "opencode", "log"), { recursive: true })
        writeFileSync(join(home, "opencode", "log", "icm"), "not a folder")
        useDataHome(home)
        const stderr = mock.method(console, "error", () => {})
        try {
            const first = logRoot.currentLogRoot()
            logRoot.currentLogRoot()
            new loggerApi.Logger(true, "all")
            new loggerApi.Logger(false)
            const warnings = stderr.mock.calls
                .map((call) => String(call.arguments[0]))
                .filter((line) => UNAVAILABLE_WARNING.test(line))
            assert.equal(warnings.length, 1, "one warning per process")
            assert.ok(warnings[0].includes(logPaths.configuredIcmLogFolder()), "names the folder")
            assert.ok(!first.available && warnings[0].includes(first.reason), "names the reason")
        } finally {
            stderr.mock.restore()
        }
    })

    it("an unwritable data folder is unavailable, not a thrown error (POSIX, non-root)", (t) => {
        if (!canTestPermissions(t)) return
        const home = fresh("unwritable-home")
        const opencode = join(home, "opencode")
        mkdirSync(opencode)
        chmodSync(opencode, 0o555)
        const stderr = mock.method(console, "error", () => {})
        try {
            useDataHome(home)
            const root = logRoot.currentLogRoot()
            assert.equal(root.available, false)
            assert.match(!root.available ? root.reason : "", /EACCES/)
            assert.doesNotThrow(() => new loggerApi.Logger(true, "all"))
        } finally {
            stderr.mock.restore()
            chmodSync(opencode, 0o755)
        }
        assert.equal(existsSync(join(opencode, "log")), false)
    })
})

describe("CP-ctx-072 T-D3 - every consumer keeps the first root", () => {
    it("retargeting the ancestor link after start moves no consumer and creates nothing there", async (t) => {
        const first = fresh("pin-first")
        const second = fresh("pin-second")
        const linked = join(TEST_ROOT, `${++counter}-pin-link`)
        if (!(await linkOrSkip(t, first, linked))) return
        useDataHome(linked)

        // Plugin initialization's first call.
        const root = logRoot.currentLogRoot()
        const expected = icmUnder(first)
        assert.equal(root.available && root.path, expected)

        await unlink(linked)
        await symlink(second, linked, LINK_TYPE)
        assert.equal(
            realpathSync.native(linked),
            realpathSync.native(second),
            "control: a fresh resolution would now land in the second root",
        )

        // Logger: base, session-scoped and snapshots.
        const logger = new loggerApi.Logger(true, "all")
        logger.info("pinned base")
        const scoped = logger.forSession("ses_pin")
        scoped.info("pinned scoped")
        await scoped.saveContext("ses_pin", messages)
        await loggerApi.flushLogs()
        const date = today()
        assert.match(readFileSync(join(expected, "daily", `${date}.log`), "utf8"), /pinned base/)
        assert.match(
            readFileSync(join(expected, "daily", date, `${date}_ses_pin.log`), "utf8"),
            /pinned scoped/,
        )
        assert.equal(readdirSync(join(expected, "context", "ses_pin")).length, 1)

        // The reader install (the only call in this file: it is memoized per process).
        const reader = await maintenance.installArchiveReader(quiet)
        assert.equal(reader.directory, join(expected, maintenance.ARCHIVE_READER_DIRNAME))
        assert.ok(existsSync(join(reader.directory, "read-archive.mjs")))

        // The automatic sweep (no explicit root).
        const swept = await maintenance.runMaintenanceSweep({
            logger: quiet,
            retention: { plainDays: 14, retainDays: 45, sweepIntervalHours: 0, sessionCapGiB: 4 },
            channel: () => {},
            scheduleHeartbeat: false,
        })
        assert.equal(swept.status, "swept")
        assert.ok(existsSync(maintenance.sweepStatePath(expected)))

        // `icm-cmd log-sweep` and its `--status`.
        const config = configApi.deepCloneConfig(configApi.defaultConfig)
        const run = await logSweep.handleLogSweep({
            config,
            logger: quiet,
            args: [],
            channel: () => {},
            waitMs: 60_000,
        })
        assert.equal(run.success, true, run.message)
        assert.ok(run.message.includes(`(log root ${expected})`), run.message)
        const status = await logSweep.handleLogSweep({ config, logger: quiet, args: ["--status"] })
        assert.ok(status.message.includes(`(log root ${expected})`), status.message)

        assert.deepEqual(readdirSync(second), [], "nothing was created under the second root")
    })
})

describe("CP-ctx-072 T-D4 - an unavailable root does not stop config and log consumers", () => {
    // CP-ctx-074 C-2: v1 index.ts initialization/shell.env assertions removed.
    // TODO(C-15/S-19): equivalent v2 shell-source coverage; C-18 owns log rebinding.

    function pluginContext(): any {
        const directory = fresh("project")
        // Stops the project-config walk here instead of at an ancestor's `.opencode`.
        mkdirSync(join(directory, ".opencode"))
        return {
            client: { tui: { showToast: async () => {} }, session: {} },
            directory,
            worktree: directory,
        }
    }

    // CP-ctx-100: the settings (`icm.jsonc`) live in the config home and the root in the data home,
    // so a case that needs an unavailable root breaks the data home, and one that needs an
    // unavailable settings folder breaks the config home.
    it("a link at icm: consumers write nothing, one warning", async (t) => {
        writeFileSync(
            join(PLUGIN_HOME, "opencode", "icm.jsonc"),
            JSON.stringify({ debug: true, snapshots: "all" }),
        )
        const dataOpencode = join(PLUGIN_DATA, "opencode")
        const outside = fresh("d4-outside")
        mkdirSync(join(dataOpencode, "log"), { recursive: true })
        if (!(await linkOrSkip(t, outside, join(dataOpencode, "log", "icm")))) return
        useDataHome(PLUGIN_DATA)

        const stderr = mock.method(console, "error", () => {})
        try {
            await assertUnavailableEverywhere(/refuses a (?:linked|reparse-point) folder/)
            const warnings = stderr.mock.calls
                .map((call) => String(call.arguments[0]))
                .filter((line) => UNAVAILABLE_WARNING.test(line))
            assert.equal(warnings.length, 1, "one warning, from the first resolution")
        } finally {
            stderr.mock.restore()
            await unlink(join(dataOpencode, "log", "icm"))
        }
        assert.deepEqual(readdirSync(outside), [], "nothing reached the link's target")
    })

    it("an unwritable data folder: consumers refuse cleanly (POSIX, non-root)", async (t) => {
        if (!canTestPermissions(t)) return
        writeFileSync(join(PLUGIN_HOME, "opencode", "icm.jsonc"), JSON.stringify({ debug: true }))
        const opencode = join(PLUGIN_DATA, "opencode")
        rmSync(join(opencode, "log"), { recursive: true, force: true })
        chmodSync(opencode, 0o555)
        useDataHome(PLUGIN_DATA)
        const stderr = mock.method(console, "error", () => {})
        try {
            await assertUnavailableEverywhere(/EACCES/)
        } finally {
            stderr.mock.restore()
            chmodSync(opencode, 0o755)
        }
        assert.equal(existsSync(join(opencode, "log")), false)
    })

    /** A file where the data home's `opencode` folder belongs: the root cannot be created. */
    function blockDataFolder(): { restore: () => void } {
        const opencode = join(PLUGIN_DATA, "opencode")
        rmSync(opencode, { recursive: true, force: true })
        writeFileSync(opencode, "a file occupies the data home's opencode folder")
        return {
            restore() {
                rmSync(opencode, { force: true })
                mkdirSync(opencode)
            },
        }
    }

    function blockGlobalTemplate(): { path: string; code: string; restore: () => void } {
        const opencode = join(PLUGIN_HOME, "opencode")
        rmSync(opencode, { recursive: true, force: true })
        writeFileSync(opencode, "a file occupies the config directory")
        const path = join(opencode, "icm.jsonc")
        let code = ""
        try {
            writeFileSync(path, "this must fail")
        } catch (error) {
            code = (error as NodeJS.ErrnoException).code ?? ""
        }
        assert.notEqual(code, "", "control: this path cannot accept the optional template")
        return {
            path,
            code,
            restore() {
                rmSync(opencode, { force: true })
                mkdirSync(opencode)
            },
        }
    }

    it("D4: failed optional template creation warns once and config still loads", async () => {
        // Both homes are broken, as the single config home was before CP-ctx-100: the template
        // cannot be written AND the root cannot be created, and config must still load.
        const blocked = blockGlobalTemplate()
        const blockedData = blockDataFolder()
        useDataHome(PLUGIN_DATA)
        const warning = mock.method(console, "warn", () => {})
        const stderr = mock.method(console, "error", () => {})
        try {
            const config = configApi.getConfig(pluginContext())
            assert.equal(config.enabled, true)
            const lines = warning.mock.calls.map((call) => String(call.arguments[0]))
            assert.equal(lines.length, 1)
            assert.match(lines[0], /^\[ICM\] Could not create default config at /)
            assert.ok(lines[0].includes(blocked.path), lines[0])
            assert.ok(lines[0].includes(`(${blocked.code})`), lines[0])
            assert.equal(existsSync(blocked.path), false)
            assert.equal(logRoot.currentLogRoot().available, false)
            // The root it could not create is the data home's (CP-ctx-100), not a config-home folder.
            const warnings = stderr.mock.calls
                .map((call) => String(call.arguments[0]))
                .filter((line) => UNAVAILABLE_WARNING.test(line))
            assert.equal(warnings.length, 1, "one warning for the unavailable root")
            assert.ok(
                warnings[0].includes(join(PLUGIN_DATA, "opencode", "log", "icm")),
                warnings[0],
            )
        } finally {
            stderr.mock.restore()
            warning.mock.restore()
            blockedData.restore()
            blocked.restore()
        }
    })

    it("D4: a failed template does not bypass configDir or project overrides", () => {
        const blocked = blockGlobalTemplate()
        const configDir = fresh("d4-config-dir")
        writeFileSync(
            join(configDir, "icm.jsonc"),
            JSON.stringify({ debug: true, stepProtection: { steps: 2 } }),
        )
        const ctx = pluginContext()
        writeFileSync(
            join(ctx.directory, ".opencode", "icm.jsonc"),
            JSON.stringify({ stepProtection: { steps: 7 } }),
        )
        const prior = process.env.OPENCODE_CONFIG_DIR
        process.env.OPENCODE_CONFIG_DIR = configDir
        const warning = mock.method(console, "warn", () => {})
        try {
            const config = configApi.getConfig(ctx)
            assert.equal(config.debug, true, "configDir overrides the built-in default")
            assert.equal(config.stepProtection.steps, 7, "project overrides configDir")
            assert.equal(warning.mock.calls.length, 1)
        } finally {
            warning.mock.restore()
            if (prior === undefined) delete process.env.OPENCODE_CONFIG_DIR
            else process.env.OPENCODE_CONFIG_DIR = prior
            blocked.restore()
        }
    })

    it("D4: an existing invalid config keeps its parse-error handling, not template fallback", (t) => {
        const path = join(PLUGIN_HOME, "opencode", "icm.jsonc")
        const invalid = "not JSONC"
        assert.ok(configApi.parseConfigContent(invalid).parseError, "control: parser rejects input")
        writeFileSync(path, invalid)
        const ctx = pluginContext()
        const toasts: any[] = []
        ctx.client.tui.showToast = async (toast: any) => {
            toasts.push(toast)
        }
        t.mock.timers.enable({ apis: ["setTimeout"] })
        const warning = mock.method(console, "warn", () => {})
        try {
            const config = configApi.getConfig(ctx)
            assert.equal(config.debug, configApi.defaultConfig.debug)
            assert.equal(readFileSync(path, "utf8"), invalid, "invalid input is not overwritten")
            assert.equal(warning.mock.calls.length, 0, "no optional-template warning")
            assert.equal(toasts.length, 0, "the existing parse toast remains delayed")
            t.mock.timers.tick(7000)
            assert.equal(toasts.length, 1)
            assert.equal(toasts[0].body.title, "ICM: Invalid config")
            assert.ok(toasts[0].body.message.includes(path))
            assert.match(toasts[0].body.message, /Using default values/)
        } finally {
            warning.mock.restore()
            t.mock.timers.reset()
        }
    })

})

describe("CP-ctx-072 T-F1 - ICM's own folders are created owner-only (POSIX)", () => {
    const mode = (path: string): number => statSync(path).mode & 0o777

    function posixOnly(t: TestContext): boolean {
        if (process.platform !== "win32") return true
        t.skip("Windows ignores POSIX folder modes")
        return false
    }

    // The state-folder legs (v1's sidecar save created ICM's `icm` state folder owner-only) are
    // RETIRED (v1-only, necessity N1/N3): 3.x saves no sidecar, so it creates no state folder.
    // Canonical v1 keeps them; the log-folder legs below are 3.x behaviour and stay.

    it("fresh log folders are 0700 under umask 022; their parents are not", async (t) => {
        if (!posixOnly(t)) return
        const prior = process.umask(0o022)
        try {
            const home = fresh("f1-home")
            mkdirSync(join(home, "opencode"))
            chmodSync(join(home, "opencode"), 0o750)
            useDataHome(home)
            const root = logRoot.currentLogRoot()
            assert.equal(root.available, true, root.available ? "" : root.reason)
            assert.equal(mode(root.available ? root.path : ""), 0o700, "fresh log root")
            assert.equal(mode(join(home, "opencode", "log")), 0o755, "a parent ICM creates")
            assert.equal(mode(join(home, "opencode")), 0o750, "a pre-existing parent")
        } finally {
            process.umask(prior)
        }
    })

    it("an existing 0755 log folder is left as it is", async (t) => {
        if (!posixOnly(t)) return
        const prior = process.umask(0o022)
        try {
            const home = fresh("f1-existing-home")
            const icm = join(home, "opencode", "log", "icm")
            mkdirSync(icm, { recursive: true })
            chmodSync(icm, 0o755)
            useDataHome(home)
            const root = logRoot.currentLogRoot()
            assert.equal(root.available, true, root.available ? "" : root.reason)
            assert.equal(mode(icm), 0o755, "an existing log root is not tightened")
        } finally {
            process.umask(prior)
        }
    })

    it("C-2: logging recreates a deleted root privately, including any missing ancestor (POSIX)", async (t) => {
        if (!posixOnly(t)) return
        const prior = process.umask(0o022)
        try {
            for (const writer of ["daily", "snapshot"]) {
                for (const removeAncestor of [false, true]) {
                    const home = fresh(`c2-${writer}-${removeAncestor}`)
                    const opencode = join(home, "opencode")
                    mkdirSync(opencode)
                    chmodSync(opencode, 0o750)
                    useDataHome(home)
                    const logger = new loggerApi.Logger(true, "all")
                    const root = logRoot.currentLogRoot()
                    assert.equal(root.available, true, root.available ? "" : root.reason)
                    assert.ok(root.available)
                    const logs = join(opencode, "log")
                    const outputDirectory =
                        writer === "daily"
                            ? join(root.path, "daily")
                            : join(root.path, "context", "ses_c2")
                    const write = async (text: string) => {
                        if (writer === "daily") {
                            logger.info(text)
                            await loggerApi.flushLogs()
                            assert.match(
                                readFileSync(join(outputDirectory, `${today()}.log`), "utf8"),
                                new RegExp(text),
                            )
                        } else {
                            await logger.saveContext("ses_c2", [
                                { info: { role: "user" }, parts: [{ type: "text", text }] },
                            ])
                            const names = readdirSync(outputDirectory)
                            assert.equal(names.length, 1)
                            assert.match(
                                readFileSync(join(outputDirectory, names[0]), "utf8"),
                                new RegExp(text),
                            )
                        }
                    }
                    await write("before-deletion")
                    assert.equal(mode(outputDirectory), 0o700, "initial logger-created folder")
                    assert.equal(mode(logs), 0o755, "initial root setup uses normal parent modes")
                    // The daily path is cached now: its next append exercises ENOENT recreation.
                    rmSync(removeAncestor ? logs : root.path, { recursive: true })
                    await write("after-deletion")
                    assert.equal(mode(root.path), 0o700, `${writer}: recreated root`)
                    assert.equal(mode(outputDirectory), 0o700, `${writer}: recreated leaf`)
                    assert.equal(mode(logs), removeAncestor ? 0o700 : 0o755)
                    assert.equal(mode(opencode), 0o750, "an existing ancestor keeps its mode")
                }
            }
        } finally {
            process.umask(prior)
        }
    })
})
