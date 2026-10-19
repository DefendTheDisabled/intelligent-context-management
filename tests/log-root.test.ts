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
import { symlink, unlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

/**
 * CP-ctx-072 Part D - one log root per process (T-D1 to T-D4) - and Part F - ICM's own
 * folders created owner-only (T-F1, POSIX).
 *
 * ISOLATION: every case points XDG_CONFIG_HOME at a folder under this process's own temp
 * folder (`tests/xdg-isolate.mjs` isolates TEMP and XDG_DATA_HOME, not XDG_CONFIG_HOME). It
 * is set here, before any ICM module is imported, because `lib/config.ts` fixes its global
 * config folder at import; the plugin-initialization cases use that folder.
 *
 * Directory links are junctions on Windows (no privilege needed) and symlinks elsewhere; a
 * platform that refuses to create one skips that case and says why.
 */

const TEST_ROOT = realpathSync.native(mkdtempSync(join(tmpdir(), "icm-log-root-")))
const PLUGIN_HOME = join(TEST_ROOT, "plugin-home")
const ORIGINAL = {
    configHome: process.env.XDG_CONFIG_HOME,
    configDir: process.env.OPENCODE_CONFIG_DIR,
    serverPassword: process.env.OPENCODE_SERVER_PASSWORD,
}
process.env.XDG_CONFIG_HOME = PLUGIN_HOME
delete process.env.OPENCODE_CONFIG_DIR
delete process.env.OPENCODE_SERVER_PASSWORD
mkdirSync(join(PLUGIN_HOME, "opencode"), { recursive: true })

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
    logRoot.resetLogRootForTests()
    loggerApi.__resetSessionLogState()
    logSweep.__resetLogSweepForTests()
})

after(() => {
    if (ORIGINAL.configHome === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = ORIGINAL.configHome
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

function useConfigHome(home: string): void {
    process.env.XDG_CONFIG_HOME = home
    logRoot.resetLogRootForTests()
}

function icmUnder(home: string): string {
    return realpathSync.native(join(home, "opencode", "logs", "icm"))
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

describe("CP-ctx-072 T-D1 - links above ICM's folder are followed", () => {
    it("control: a plain config home resolves to its canonical root", () => {
        const home = fresh("plain")
        useConfigHome(home)
        const root = logRoot.currentLogRoot()
        assert.equal(root.available, true)
        assert.equal(root.available && root.path, icmUnder(home))
        assert.equal(logPaths.resolveIcmLogRoot(), icmUnder(home))
    })

    it("a linked config home relocates the whole root", async (t) => {
        const real = fresh("real-home")
        const linked = join(TEST_ROOT, `${++counter}-linked-home`)
        if (!(await linkOrSkip(t, real, linked))) return
        useConfigHome(linked)
        const root = logRoot.currentLogRoot()
        assert.equal(root.available, true, root.available ? "" : root.reason)
        assert.equal(root.available && root.path, icmUnder(real))
        assert.equal(
            root.available && root.path.startsWith(linked),
            false,
            "the root is canonical, not spelled through the link",
        )
    })

    it("a linked logs folder relocates the whole root", async (t) => {
        const home = fresh("logs-link-home")
        const elsewhere = fresh("logs-elsewhere")
        mkdirSync(join(home, "opencode"), { recursive: true })
        if (!(await linkOrSkip(t, elsewhere, join(home, "opencode", "logs")))) return
        useConfigHome(home)
        const root = logRoot.currentLogRoot()
        assert.equal(root.available, true, root.available ? "" : root.reason)
        assert.equal(root.available && root.path, realpathSync.native(join(elsewhere, "icm")))
    })
})

describe("CP-ctx-072 T-D2 - ICM's own folder must be a real directory", () => {
    it("a link at icm is refused and nothing is written through it", async (t) => {
        const home = fresh("icm-link-home")
        const outside = fresh("icm-link-target")
        mkdirSync(join(home, "opencode", "logs"), { recursive: true })
        if (!(await linkOrSkip(t, outside, join(home, "opencode", "logs", "icm")))) return
        useConfigHome(home)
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
        mkdirSync(join(home, "opencode", "logs"), { recursive: true })
        writeFileSync(join(home, "opencode", "logs", "icm"), "not a folder")
        useConfigHome(home)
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
        mkdirSync(join(home, "opencode", "logs"), { recursive: true })
        writeFileSync(join(home, "opencode", "logs", "icm"), "not a folder")
        useConfigHome(home)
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

    it("an unwritable config folder is unavailable, not a thrown error (POSIX, non-root)", (t) => {
        if (!canTestPermissions(t)) return
        const home = fresh("unwritable-home")
        const opencode = join(home, "opencode")
        mkdirSync(opencode)
        chmodSync(opencode, 0o555)
        const stderr = mock.method(console, "error", () => {})
        try {
            useConfigHome(home)
            const root = logRoot.currentLogRoot()
            assert.equal(root.available, false)
            assert.match(!root.available ? root.reason : "", /EACCES/)
            assert.doesNotThrow(() => new loggerApi.Logger(true, "all"))
        } finally {
            stderr.mock.restore()
            chmodSync(opencode, 0o755)
        }
        assert.equal(existsSync(join(opencode, "logs")), false)
    })
})

describe("CP-ctx-072 T-D3 - every consumer keeps the first root", () => {
    it("retargeting the ancestor link after start moves no consumer and creates nothing there", async (t) => {
        const first = fresh("pin-first")
        const second = fresh("pin-second")
        const linked = join(TEST_ROOT, `${++counter}-pin-link`)
        if (!(await linkOrSkip(t, first, linked))) return
        useConfigHome(linked)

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

describe("CP-ctx-072 T-D4 - an unavailable root does not stop the plugin", () => {
    const priorBun = (globalThis as any).Bun
    before(() => {
        ;(globalThis as any).Bun = {
            serve: () => ({ port: 9999, unref() {}, stop() {} }),
        }
    })
    after(() => {
        ;(globalThis as any).Bun = priorBun
    })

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

    async function initPlugin(): Promise<Record<string, any>> {
        const plugin = (await import("../index.js")).default
        return (await plugin(pluginContext())) as Record<string, any>
    }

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

    it("a link at icm: hooks and tools load, nothing is written, one warning", async (t) => {
        const opencode = join(PLUGIN_HOME, "opencode")
        writeFileSync(
            join(opencode, "icm.jsonc"),
            JSON.stringify({ debug: true, snapshots: "all" }),
        )
        const outside = fresh("d4-outside")
        mkdirSync(join(opencode, "logs"), { recursive: true })
        if (!(await linkOrSkip(t, outside, join(opencode, "logs", "icm")))) return
        useConfigHome(PLUGIN_HOME)

        const stderr = mock.method(console, "error", () => {})
        try {
            const hooks = await initPlugin()
            assert.equal(typeof hooks["experimental.chat.messages.transform"], "function")
            assert.equal(typeof hooks["shell.env"], "function")
            assert.ok(hooks.tool && typeof hooks.tool === "object")
            assert.ok("compress" in hooks.tool && "execute-management" in hooks.tool)

            await assertUnavailableEverywhere(/refuses a (?:linked|reparse-point) folder/)
            const warnings = stderr.mock.calls
                .map((call) => String(call.arguments[0]))
                .filter((line) => UNAVAILABLE_WARNING.test(line))
            assert.equal(warnings.length, 1, "one warning, from the first resolution")
        } finally {
            stderr.mock.restore()
            await unlink(join(opencode, "logs", "icm"))
        }
        assert.deepEqual(readdirSync(outside), [], "nothing reached the link's target")
    })

    it("an unwritable config folder: hooks still load (POSIX, non-root)", async (t) => {
        if (!canTestPermissions(t)) return
        const opencode = join(PLUGIN_HOME, "opencode")
        writeFileSync(join(opencode, "icm.jsonc"), JSON.stringify({ debug: true }))
        rmSync(join(opencode, "logs"), { recursive: true, force: true })
        chmodSync(opencode, 0o555)
        useConfigHome(PLUGIN_HOME)
        const stderr = mock.method(console, "error", () => {})
        try {
            const hooks = await initPlugin()
            assert.equal(typeof hooks["experimental.chat.messages.transform"], "function")
            await assertUnavailableEverywhere(/EACCES/)
        } finally {
            stderr.mock.restore()
            chmodSync(opencode, 0o755)
        }
        assert.equal(existsSync(join(opencode, "logs")), false)
    })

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

    it("D4: failed optional template creation warns once and hooks still load", async () => {
        const blocked = blockGlobalTemplate()
        useConfigHome(PLUGIN_HOME)
        const warning = mock.method(console, "warn", () => {})
        const stderr = mock.method(console, "error", () => {})
        try {
            const hooks = await initPlugin()
            assert.equal(typeof hooks["experimental.chat.messages.transform"], "function")
            assert.equal(typeof hooks["shell.env"], "function")
            assert.ok("compress" in hooks.tool && "execute-management" in hooks.tool)
            const lines = warning.mock.calls.map((call) => String(call.arguments[0]))
            assert.equal(lines.length, 1)
            assert.match(lines[0], /^\[ICM\] Could not create default config at /)
            assert.ok(lines[0].includes(blocked.path), lines[0])
            assert.ok(lines[0].includes(`(${blocked.code})`), lines[0])
            assert.equal(existsSync(blocked.path), false)
            assert.equal(logRoot.currentLogRoot().available, false)
        } finally {
            stderr.mock.restore()
            warning.mock.restore()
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

    it("initialization gates the reader install and the automatic sweep on the root", () => {
        // Source-level contract, as T-43 checks the install-then-sweep chain: an unavailable
        // root starts neither (D3), and the root is resolved before the base Logger (D2).
        const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8")
        const resolveAt = source.indexOf("const logRoot = currentLogRoot()")
        const loggerAt = source.indexOf("const logger = new Logger(")
        assert.ok(resolveAt > 0 && loggerAt > resolveAt, "the root is resolved before the Logger")
        assert.match(source, /if \(logRoot\.available\) \{\s*void installArchiveReader\(logger\)/)
    })
})

describe("CP-ctx-072 T-F1 - ICM's own folders are created owner-only (POSIX)", () => {
    const quietLog: any = { debug() {}, info() {}, warn() {}, error() {} }
    const mode = (path: string): number => statSync(path).mode & 0o777

    function posixOnly(t: TestContext): boolean {
        if (process.platform !== "win32") return true
        t.skip("Windows ignores POSIX folder modes")
        return false
    }

    /**
     * The state folder follows XDG_DATA_HOME at call time. Deliberately not restored
     * afterwards: see the warning on `storageBase()` in lib/state/persistence.ts.
     */
    async function saveStateUnder(data: string, sessionId: string): Promise<void> {
        process.env.XDG_DATA_HOME = data
        const { createSessionState } = await import("../lib/state/state.js")
        const { saveSessionState } = await import("../lib/state/persistence.js")
        const state = createSessionState()
        state.sessionId = sessionId
        assert.equal(await saveSessionState(state, quietLog, []), true)
    }

    it("fresh log and state folders are 0700 under umask 022; their parents are not", async (t) => {
        if (!posixOnly(t)) return
        const prior = process.umask(0o022)
        try {
            const home = fresh("f1-home")
            mkdirSync(join(home, "opencode"))
            chmodSync(join(home, "opencode"), 0o750)
            useConfigHome(home)
            const root = logRoot.currentLogRoot()
            assert.equal(root.available, true, root.available ? "" : root.reason)
            assert.equal(mode(root.available ? root.path : ""), 0o700, "fresh log root")
            assert.equal(mode(join(home, "opencode", "logs")), 0o755, "a parent ICM creates")
            assert.equal(mode(join(home, "opencode")), 0o750, "a pre-existing parent")

            const data = fresh("f1-data")
            mkdirSync(join(data, "opencode"))
            chmodSync(join(data, "opencode"), 0o750)
            await saveStateUnder(data, "ses_f1_fresh")
            const plugin = join(data, "opencode", "storage", "plugin")
            assert.equal(mode(join(plugin, "icm")), 0o700, "fresh state folder")
            assert.equal(mode(plugin), 0o755, "OpenCode's folders keep the default mode")
            assert.equal(mode(join(data, "opencode", "storage")), 0o755)
            assert.equal(mode(join(data, "opencode")), 0o750, "a pre-existing parent")
        } finally {
            process.umask(prior)
        }
    })

    it("existing 0755 folders and their files are left as they are", async (t) => {
        if (!posixOnly(t)) return
        const prior = process.umask(0o022)
        try {
            const home = fresh("f1-existing-home")
            const icm = join(home, "opencode", "logs", "icm")
            mkdirSync(icm, { recursive: true })
            chmodSync(icm, 0o755)
            useConfigHome(home)
            const root = logRoot.currentLogRoot()
            assert.equal(root.available, true, root.available ? "" : root.reason)
            assert.equal(mode(icm), 0o755, "an existing log root is not tightened")

            const data = fresh("f1-existing-data")
            const leaf = join(data, "opencode", "storage", "plugin", "icm")
            mkdirSync(leaf, { recursive: true })
            chmodSync(leaf, 0o755)
            writeFileSync(join(leaf, "ses_f1_prior.json"), "{}")
            chmodSync(join(leaf, "ses_f1_prior.json"), 0o644)
            await saveStateUnder(data, "ses_f1_existing")
            assert.equal(mode(leaf), 0o755, "an existing state folder is not tightened")
            assert.equal(mode(join(leaf, "ses_f1_prior.json")), 0o644, "its files are untouched")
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
                    useConfigHome(home)
                    const logger = new loggerApi.Logger(true, "all")
                    const root = logRoot.currentLogRoot()
                    assert.equal(root.available, true, root.available ? "" : root.reason)
                    assert.ok(root.available)
                    const logs = join(opencode, "logs")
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
