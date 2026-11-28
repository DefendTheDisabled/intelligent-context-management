import { after, before, beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { appendFile, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { join, relative, resolve, sep } from "node:path"
import { gunzipSync, gzipSync } from "node:zlib"
import { ipcNativeStub } from "./ipc-native-stub.js"
import { readerShell, shellCredential } from "./ipc-test-credential.js"

/**
 * CP-ctx-071 - debug-log retention (Part A) and `icm-cmd log-sweep` (Part B).
 *
 * ISOLATION: every case runs against a fresh root under this process's own temp folder
 * (`tests/xdg-isolate.mjs` gives each test process one). `XDG_DATA_HOME` is pointed there
 * too, BEFORE any module that resolves the log root is imported, because the process's own
 * log root derives from `XDG_DATA_HOME` (CP-ctx-100: `<data>/opencode/log/icm`) and this
 * file wants it inside `TEST_ROOT`. `XDG_CONFIG_HOME` is pointed there as well: the settings
 * layering cases write `icm.jsonc` under it. `assertIsolated` is the guard: no case may touch
 * a root outside the temp folder.
 */

const TEST_ROOT = mkdtempSync(join(tmpdir(), "icm-cp071-"))
const TEST_CONFIG_HOME = join(TEST_ROOT, "xdg-config")
const TEST_DATA_HOME = join(TEST_ROOT, "xdg-data")
const originalConfigHome = process.env.XDG_CONFIG_HOME
const originalDataHome = process.env.XDG_DATA_HOME
const originalConfigDir = process.env.OPENCODE_CONFIG_DIR
process.env.XDG_CONFIG_HOME = TEST_CONFIG_HOME
process.env.XDG_DATA_HOME = TEST_DATA_HOME
delete process.env.OPENCODE_CONFIG_DIR
mkdirSync(join(TEST_CONFIG_HOME, "opencode"), { recursive: true })

let maintenance: typeof import("../lib/log-maintenance.js")
let configApi: typeof import("../lib/config.js")
let logSweep: typeof import("../lib/commands/log-sweep.js")
let logPaths: typeof import("../lib/log-paths.js")

before(async () => {
    maintenance = await import("../lib/log-maintenance.js")
    configApi = await import("../lib/config.js")
    logSweep = await import("../lib/commands/log-sweep.js")
    logPaths = await import("../lib/log-paths.js")
})

after(() => {
    if (originalConfigHome === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = originalConfigHome
    if (originalDataHome === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = originalDataHome
    if (originalConfigDir !== undefined) process.env.OPENCODE_CONFIG_DIR = originalConfigDir
    rmSync(TEST_ROOT, { recursive: true, force: true })
})

const DAY = 24 * 60 * 60 * 1000
const NOW = new Date("2026-10-19T12:00:00.000Z")
const POLICY = { plainDays: 7, retainDays: 45 }
const quietLogger = { info() {}, error() {} }

function assertIsolated(path: string): void {
    const inside = relative(resolve(TEST_ROOT), resolve(path))
    assert.ok(
        inside !== "" && !inside.startsWith(`..${sep}`) && inside !== "..",
        `refusing a log root outside the test folder: ${path}`,
    )
}

let rootCounter = 0
async function freshRoot(label: string): Promise<{ root: string; daily: string }> {
    const root = join(TEST_ROOT, `root-${++rootCounter}-${label}`)
    assertIsolated(root)
    const daily = join(root, "daily")
    await mkdir(daily, { recursive: true })
    return { root, daily }
}

function daysAgo(days: number): Date {
    return new Date(NOW.getTime() - days * DAY)
}

async function writeLog(path: string, content: string | Buffer, ageDays: number): Promise<void> {
    await mkdir(join(path, ".."), { recursive: true })
    await writeFile(path, content)
    const when = daysAgo(ageDays)
    await utimes(path, when, when)
}

function sha(buffer: Buffer | string): string {
    return createHash("sha256").update(buffer).digest("hex")
}

async function maintain(
    root: string,
    overrides: Partial<Parameters<typeof maintenance.maintainDailyLogs>[0]> = {},
) {
    assertIsolated(root)
    const failures: string[] = []
    const summary = await maintenance.maintainDailyLogs({
        logRoot: root,
        policy: POLICY,
        now: NOW,
        reportFailure: (message) => failures.push(message),
        ...overrides,
    })
    return { summary, failures }
}

/** Compressed logs on distinct dates, used only as activity evidence for expiry. */
async function seedActivity(daily: string, dates: number, newestAgeDays = 1): Promise<void> {
    for (let index = 0; index < dates; index += 1) {
        const age = newestAgeDays + index
        const date = daysAgo(age).toISOString().slice(0, 10)
        await writeLog(join(daily, date, `${date}_ses_activity${index}.log.gz`), gzipSync("x"), age)
    }
}

describe("CP-ctx-071 A1 - dailyLogRetention config", () => {
    it("defaults to 7 plain and 45 retained, and validates like snapshotRetention", () => {
        assert.deepEqual(configApi.defaultConfig.dailyLogRetention, {
            plainDays: 7,
            retainDays: 45,
        })
        const clone = configApi.deepCloneConfig(configApi.defaultConfig)
        assert.notStrictEqual(clone.dailyLogRetention, configApi.defaultConfig.dailyLogRetention)

        const keys = (value: unknown) =>
            configApi.validateConfigTypes({ dailyLogRetention: value }).map((error) => error.key)
        assert.deepEqual(keys({ plainDays: 3, retainDays: 10 }), [])
        assert.deepEqual(keys({ plainDays: 0 }), ["dailyLogRetention.plainDays"])
        assert.deepEqual(keys({ retainDays: 1.5 }), ["dailyLogRetention.retainDays"])
        assert.deepEqual(keys({ plainDays: 9, retainDays: 8 }), ["dailyLogRetention"])
        assert.deepEqual(keys([]), ["dailyLogRetention"])
        assert.deepEqual(
            configApi.getInvalidConfigKeys({ dailyLogRetention: { plainDays: 7, retainDays: 45 } }),
            [],
        )
        assert.deepEqual(configApi.getInvalidConfigKeys({ dailyLogRetention: { keepDays: 7 } }), [
            "dailyLogRetention.keepDays",
        ])
    })

    function loadLayers(globalConfig: object, projectConfig?: object, toasts: any[] = []) {
        writeFileSync(join(TEST_CONFIG_HOME, "opencode", "icm.jsonc"), JSON.stringify(globalConfig))
        const project = join(TEST_ROOT, `project-${++rootCounter}`)
        mkdirSync(join(project, ".opencode"), { recursive: true })
        if (projectConfig !== undefined) {
            writeFileSync(join(project, ".opencode", "icm.jsonc"), JSON.stringify(projectConfig))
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
                    tui: { showToast: (args: any) => (toasts.push(args), Promise.resolve()) },
                },
            } as any)
        } finally {
            globalThis.setTimeout = realSetTimeout
        }
    }

    it("merges field-wise at the global tier and ignores, with a warning, a project occurrence", () => {
        assert.deepEqual(loadLayers({ dailyLogRetention: { plainDays: 3 } }).dailyLogRetention, {
            plainDays: 3,
            retainDays: 45,
        })
        // An invalid block is rejected whole, not half-applied.
        assert.deepEqual(
            loadLayers({ dailyLogRetention: { plainDays: 3, retainDays: 0 } }).dailyLogRetention,
            { plainDays: 7, retainDays: 45 },
        )
        const toasts: any[] = []
        const config = loadLayers(
            {},
            { dailyLogRetention: { plainDays: 1, retainDays: 1 } },
            toasts,
        )
        assert.deepEqual(config.dailyLogRetention, { plainDays: 7, retainDays: 45 })
        assert.ok(
            toasts.some((toast) =>
                /dailyLogRetention is global config only/.test(toast.body.message),
            ),
            "the project occurrence is reported, not silently dropped",
        )
    })
})

describe("CP-ctx-071 A2 - compression", () => {
    it("compresses only old logs of the logger's two name forms, byte-exactly, keeping mtime", async () => {
        const { root, daily } = await freshRoot("compress")
        const sessionLog = join(daily, "2026-10-01", "2026-10-01_ses_old.log")
        const flatLog = join(daily, "2026-10-02.log")
        const youngLog = join(daily, "2026-10-17", "2026-10-17_ses_young.log")
        const sessionText = "2026-10-01T00:00:00.000Z INFO  hooks: line one\n".repeat(500)
        await writeLog(sessionLog, sessionText, 10)
        await writeLog(flatLog, "flat legacy line\n", 9)
        await writeLog(youngLog, "young\n", 2)
        // Names the logger never writes, in and out of date folders, are left alone.
        await writeLog(join(daily, "notes.log"), "user notes\n", 30)
        await writeLog(join(daily, "2026-10-01", "2026-10-01_ses_old.log.bak"), "copy\n", 30)
        await writeLog(join(daily, "2026-10-01", "sub", "2026-10-01_ses_deep.log"), "deep\n", 30)
        await writeLog(join(daily, "not-a-date", "2026-10-01_ses_x.log"), "odd folder\n", 30)
        const sessionMtime = (await stat(sessionLog)).mtimeMs

        const { summary, failures } = await maintain(root)
        assert.deepEqual(failures, [])
        assert.equal(summary.compressed, 2)
        assert.equal(summary.scanned, 3)

        const compressed = `${sessionLog}.gz`
        assert.equal(gunzipSync(await readFile(compressed)).toString("utf8"), sessionText)
        assert.equal(
            (await stat(compressed)).mtimeMs,
            sessionMtime,
            "an integral-millisecond time is carried exactly",
        )
        await assert.rejects(stat(sessionLog), /ENOENT/)
        assert.equal(
            gunzipSync(await readFile(`${flatLog}.gz`)).toString("utf8"),
            "flat legacy line\n",
        )
        assert.equal(await readFile(youngLog, "utf8"), "young\n")
        for (const kept of [
            join(daily, "notes.log"),
            join(daily, "2026-10-01", "2026-10-01_ses_old.log.bak"),
            join(daily, "2026-10-01", "sub", "2026-10-01_ses_deep.log"),
            join(daily, "not-a-date", "2026-10-01_ses_x.log"),
        ]) {
            assert.ok((await stat(kept)).isFile(), `left alone: ${kept}`)
        }
        assert.ok(summary.bytesAfter !== null && summary.bytesAfter < summary.bytesBefore)
        // No temporaries survive a successful run.
        const names = await readdir(join(daily, "2026-10-01"))
        assert.equal(
            names.some((name) => name.endsWith(".tmp")),
            false,
        )
    })

    it("respects the plain period at its boundary", async () => {
        const { root, daily } = await freshRoot("boundary")
        await writeLog(join(daily, "2026-10-12", "2026-10-12_ses_edge.log"), "edge\n", 7)
        await writeLog(join(daily, "2026-10-11", "2026-10-11_ses_over.log"), "over\n", 7.01)
        const { summary } = await maintain(root)
        assert.equal(summary.compressed, 1)
        assert.ok((await stat(join(daily, "2026-10-12", "2026-10-12_ses_edge.log"))).isFile())
        assert.ok((await stat(join(daily, "2026-10-11", "2026-10-11_ses_over.log.gz"))).isFile())
    })
})

describe("CP-ctx-071 A3 - a log written during compression stays plain", () => {
    it("an append after reading discards the compressed copy and keeps the plain log", async () => {
        const { root, daily } = await freshRoot("changed-before-publish")
        const log = join(daily, "2026-10-01", "2026-10-01_ses_live.log")
        await writeLog(log, "before\n", 10)
        const { summary, failures } = await maintain(root, {
            hooks: { beforePublish: (path) => appendFile(path, "appended\n") },
        })
        assert.deepEqual(failures, [])
        assert.equal(summary.compressed, 0)
        assert.equal(summary.changedDuringCompression, 1)
        assert.equal(await readFile(log, "utf8"), "before\nappended\n")
        assert.deepEqual(await readdir(join(daily, "2026-10-01")), ["2026-10-01_ses_live.log"])
    })

    it("an append after publication keeps the plain log; the next run publishes a second name", async () => {
        const { root, daily } = await freshRoot("changed-after-publish")
        const folder = join(daily, "2026-10-01")
        const log = join(folder, "2026-10-01_ses_live.log")
        await writeLog(log, "before\n", 10)
        const first = await maintain(root, {
            hooks: { beforeUnlink: (path) => appendFile(path, "late\n") },
        })
        assert.equal(first.summary.changedDuringCompression, 1)
        assert.equal(await readFile(log, "utf8"), "before\nlate\n")
        assert.equal(gunzipSync(await readFile(`${log}.gz`)).toString(), "before\n")

        // Once idle again, the full log is compressed under the next free name; nothing is lost.
        const when = daysAgo(9)
        await utimes(log, when, when)
        const second = await maintain(root)
        assert.equal(second.summary.compressed, 1)
        assert.deepEqual((await readdir(folder)).sort(), [
            "2026-10-01_ses_live.2.log.gz",
            "2026-10-01_ses_live.log.gz",
        ])
        assert.equal(
            gunzipSync(await readFile(join(folder, "2026-10-01_ses_live.2.log.gz"))).toString(),
            "before\nlate\n",
        )
    })
})

describe("CP-ctx-071 A4 - name collisions", () => {
    it("a different log under the compressed name moves this one to the next suffix", async () => {
        const { root, daily } = await freshRoot("collision-different")
        const folder = join(daily, "2026-10-01")
        await writeLog(
            join(folder, "2026-10-01_ses_a.log.gz"),
            gzipSync("earlier generation\n"),
            20,
        )
        await writeLog(join(folder, "2026-10-01_ses_a.log"), "resumed in the same process\n", 10)
        const { summary } = await maintain(root)
        assert.equal(summary.compressed, 1)
        assert.equal(
            gunzipSync(await readFile(join(folder, "2026-10-01_ses_a.log.gz"))).toString(),
            "earlier generation\n",
        )
        assert.equal(
            gunzipSync(await readFile(join(folder, "2026-10-01_ses_a.2.log.gz"))).toString(),
            "resumed in the same process\n",
        )
    })

    it("the same log already compressed (an interrupted sweep) is not duplicated", async () => {
        const { root, daily } = await freshRoot("collision-identical")
        const folder = join(daily, "2026-10-01")
        await writeLog(join(folder, "2026-10-01_ses_a.log.gz"), gzipSync("same bytes\n"), 10)
        await writeLog(join(folder, "2026-10-01_ses_a.log"), "same bytes\n", 10)
        const { summary } = await maintain(root)
        assert.equal(summary.compressed, 1)
        assert.deepEqual(await readdir(folder), ["2026-10-01_ses_a.log.gz"])
    })
})

describe("CP-ctx-071 A5 - abandoned temporaries", () => {
    it("removes a temporary untouched for 15 minutes and keeps a fresh one", async () => {
        const { root, daily } = await freshRoot("temps")
        const folder = join(daily, "2026-10-01")
        const stale = join(
            folder,
            "2026-10-01_ses_a.log.gz.1234.0123abcd-0123-4567-89ab-0123456789ab.tmp",
        )
        const fresh = join(
            folder,
            "2026-10-01_ses_b.log.gz.1234.0123abcd-0123-4567-89ab-0123456789ac.tmp",
        )
        const foreign = join(folder, "something.tmp")
        await writeLog(stale, "partial", 16 / (24 * 60))
        await writeLog(fresh, "partial", 1 / (24 * 60))
        await writeLog(foreign, "not ours", 30)
        await maintain(root)
        await assert.rejects(stat(stale), /ENOENT/)
        assert.ok((await stat(fresh)).isFile())
        assert.ok((await stat(foreign)).isFile())
    })
})

describe("CP-ctx-071 A6 - expiry needs both clocks", () => {
    it("expires a compressed log past retainDays on the wall clock and in active dates", async () => {
        const { root, daily } = await freshRoot("expire")
        const target = join(daily, "2026-08-20", "2026-08-20_ses_old.log.gz")
        await writeLog(target, gzipSync("old\n"), 60)
        await seedActivity(daily, 45)
        const { summary } = await maintain(root)
        assert.equal(summary.expired, 1)
        await assert.rejects(stat(target), /ENOENT/)
    })

    it("keeps it on an idle machine: old on the wall clock, few active dates since", async () => {
        const { root, daily } = await freshRoot("idle")
        const target = join(daily, "2026-07-21", "2026-07-21_ses_old.log.gz")
        await writeLog(target, gzipSync("old\n"), 90)
        await seedActivity(daily, 3)
        const { summary } = await maintain(root)
        assert.equal(summary.expired, 0)
        assert.ok((await stat(target)).isFile())
    })

    it("counts only later dates, and none after today", async () => {
        assert.equal(
            maintenance.activityAgeOf(["2026-10-01", "2026-10-02", "2026-10-03"], "2026-10-02"),
            1,
        )
        assert.equal(maintenance.activityAgeOf(["2026-10-01"], "2026-10-01"), 0)
        assert.equal(maintenance.activityAgeOf([], "2026-10-01"), 0)
        const { root, daily } = await freshRoot("future")
        const target = join(daily, "2026-08-20", "2026-08-20_ses_old.log.gz")
        await writeLog(target, gzipSync("old\n"), 60)
        await seedActivity(daily, 44)
        // Two logs stamped in the future must not count as activity.
        await writeLog(join(daily, "2026-10-25", "2026-10-25_ses_f.log.gz"), gzipSync("f"), -6)
        await writeLog(join(daily, "2026-10-26", "2026-10-26_ses_g.log.gz"), gzipSync("g"), -7)
        const { summary } = await maintain(root)
        assert.equal(summary.expired, 0)
    })

    it("never deletes a plain log, and never expires a log compressed in the same run", async () => {
        const { root, daily } = await freshRoot("plain-never")
        const plain = join(daily, "2026-08-20", "2026-08-20_ses_plain.log")
        await writeLog(plain, "plain\n", 60)
        await seedActivity(daily, 45)
        const first = await maintain(root)
        assert.equal(first.summary.compressed, 1)
        assert.equal(first.summary.expired, 0)
        assert.ok((await stat(`${plain}.gz`)).isFile())
        const second = await maintain(root)
        assert.equal(second.summary.expired, 1)
        await assert.rejects(stat(`${plain}.gz`), /ENOENT/)
    })
})

function sweepOptions(root: string, extra: Record<string, unknown> = {}) {
    assertIsolated(root)
    return {
        logger: quietLogger,
        retention: { plainDays: 14, retainDays: 45, sweepIntervalHours: 24, sessionCapGiB: 0 },
        logRoot: root,
        clock: () => NOW,
        channel: () => {},
        scheduleHeartbeat: false,
        ...extra,
    }
}

describe("CP-ctx-071 A7/A8 - inside the maintenance sweep", () => {
    it("runs the debug-log step, reports it, and persists lastResult.daily", async () => {
        const { root, daily } = await freshRoot("sweep")
        await mkdir(join(root, "context"), { recursive: true })
        await writeLog(join(daily, "2026-10-01", "2026-10-01_ses_a.log"), "a\n", 10)
        const summary = await maintenance.runMaintenanceSweep(
            sweepOptions(root, { dailyRetention: POLICY }) as any,
        )
        assert.equal(summary.status, "swept")
        assert.equal(summary.daily?.compressed, 1)
        const state = await maintenance.loadSweepState(root)
        assert.equal(state.lastResult?.daily?.compressed, 1)
        assert.equal(state.lastResult?.daily?.failures, 0)
    })

    it("without dailyRetention the step does not run (existing callers unchanged)", async () => {
        const { root, daily } = await freshRoot("sweep-off")
        await mkdir(join(root, "context"), { recursive: true })
        await writeLog(join(daily, "2026-10-01", "2026-10-01_ses_a.log"), "a\n", 10)
        const summary = await maintenance.runMaintenanceSweep(sweepOptions(root) as any)
        assert.equal(summary.daily, null)
        assert.ok((await stat(join(daily, "2026-10-01", "2026-10-01_ses_a.log"))).isFile())
        assert.equal((await maintenance.loadSweepState(root)).lastResult?.daily, undefined)
    })

    it("a debug-log failure is reported and the snapshot steps still run", async () => {
        const { root } = await freshRoot("daily-broken")
        rmSync(join(root, "daily"), { recursive: true })
        writeFileSync(join(root, "daily"), "a file where the folder should be")
        await mkdir(join(root, "context"), { recursive: true })
        const lines: string[] = []
        const summary = await maintenance.runMaintenanceSweep(
            sweepOptions(root, {
                dailyRetention: POLICY,
                channel: (line: string) => lines.push(line),
            }) as any,
        )
        assert.equal(summary.status, "swept")
        assert.equal(summary.daily?.failures, 1)
        assert.ok(summary.failures >= 1)
        const state = await maintenance.loadSweepState(root)
        assert.match(state.lastError ?? "", /debug logs/)
        assert.ok(
            lines.some((line) => /failure/.test(line)),
            "reported on the debug-independent channel",
        )
    })

    it("ignoreDebounce runs a sweep the spacing would skip; without it the spacing holds", async () => {
        const { root } = await freshRoot("debounce")
        await mkdir(join(root, "context"), { recursive: true })
        const first = await maintenance.runMaintenanceSweep(sweepOptions(root) as any)
        assert.equal(first.status, "swept")
        const spaced = await maintenance.runMaintenanceSweep(sweepOptions(root) as any)
        assert.equal(spaced.status, "skipped")
        assert.equal(spaced.reason, "debounced-precheck")
        const forced = await maintenance.runMaintenanceSweep(
            sweepOptions(root, { ignoreDebounce: true }) as any,
        )
        assert.equal(forced.status, "swept")
    })

    it("ignoreDebounce does not bypass a live lock", async () => {
        const { root } = await freshRoot("locked")
        await writeFile(
            join(root, ".sweep.lock"),
            JSON.stringify({
                pid: 424242,
                host: "elsewhere",
                startedAt: NOW.toISOString(),
                heartbeatAt: NOW.toISOString(),
                phase: "archiving",
            }),
        )
        const forced = await maintenance.runMaintenanceSweep(
            sweepOptions(root, { ignoreDebounce: true }) as any,
        )
        assert.equal(forced.status, "skipped")
        assert.equal(forced.reason, "held-by-live-owner")
    })
})

describe("CP-ctx-071 B - icm-cmd log-sweep", () => {
    beforeEach(() => logSweep.__resetLogSweepForTests())

    function config() {
        return configApi.deepCloneConfig(configApi.defaultConfig)
    }

    it("parses its three forms and refuses anything else", () => {
        assert.deepEqual(logSweep.parseLogSweepArgs([], 45), {
            mode: "run",
            snapshotPlainDays: null,
        })
        assert.deepEqual(logSweep.parseLogSweepArgs(["--status"], 45), { mode: "status" })
        assert.deepEqual(logSweep.parseLogSweepArgs(["--snapshot-plain-days", "3"], 45), {
            mode: "run",
            snapshotPlainDays: 3,
        })
        assert.deepEqual(logSweep.parseLogSweepArgs(["--snapshot-plain-days=45"], 45), {
            mode: "run",
            snapshotPlainDays: 45,
        })
        for (const bad of [
            ["--snapshot-plain-days", "0"],
            ["--snapshot-plain-days", "46"],
            ["--snapshot-plain-days", "2.5"],
            ["--retain-days", "1"],
            ["--status", "x"],
            ["/tmp"],
        ]) {
            assert.equal(logSweep.parseLogSweepArgs(bad, 45).mode, "invalid", bad.join(" "))
        }
    })

    it("runs now despite a fresh lastCompletedAt, and reports policy and results", async () => {
        const { root, daily } = await freshRoot("cmd-run")
        await mkdir(join(root, "context"), { recursive: true })
        await maintenance.runMaintenanceSweep(sweepOptions(root) as any)
        await writeLog(join(daily, "2026-10-01", "2026-10-01_ses_a.log"), "a\n", 10)
        const result = await logSweep.handleLogSweep({
            config: config(),
            logger: quietLogger,
            args: ["--snapshot-plain-days", "3"],
            logRoot: root,
            clock: () => NOW,
            channel: () => {},
        })
        assert.equal(result.success, true)
        assert.match(result.message, /Done in/)
        assert.match(result.message, /snapshots plain 3 for this sweep only \(configured 14\)/)
        assert.match(result.message, /Debug logs: 1 compressed/)
        assert.ok((await stat(join(daily, "2026-10-01", "2026-10-01_ses_a.log.gz"))).isFile())
    })

    it("--status reads without writing", async () => {
        const { root } = await freshRoot("cmd-status")
        await mkdir(join(root, "context"), { recursive: true })
        await maintenance.runMaintenanceSweep(sweepOptions(root, { dailyRetention: POLICY }) as any)
        const statePath = maintenance.sweepStatePath(root)
        const before = sha(await readFile(statePath))
        const entriesBefore = (await readdir(root)).sort()
        const result = await logSweep.handleLogSweep({
            config: config(),
            logger: quietLogger,
            args: ["--status"],
            logRoot: root,
            clock: () => NOW,
        })
        assert.equal(result.success, true)
        assert.match(result.message, /Not running\./)
        assert.match(result.message, /Last recorded completion: /)
        assert.match(result.message, /Debug logs: 0 compressed/)
        assert.equal(sha(await readFile(statePath)), before)
        assert.deepEqual((await readdir(root)).sort(), entriesBefore)
    })

    it("CP-ctx-100 T-6: --status names the new root, <data>/opencode/log/icm, and not the old one", async () => {
        // No `logRoot`: the command reports this process's own root, which follows XDG_DATA_HOME.
        const oldRoot = join(TEST_CONFIG_HOME, "opencode", "logs", "icm")
        const status = await logSweep.handleLogSweep({
            config: config(),
            logger: quietLogger,
            args: ["--status"],
            clock: () => NOW,
        })
        assert.equal(status.success, true, status.message)
        // The root exists now (resolving it creates it), so its canonical path can be computed.
        const expected = realpathSync.native(join(TEST_DATA_HOME, "opencode", "log", "icm"))
        assert.equal(
            status.message.split("\n")[0],
            `ICM log sweep status (log root ${expected})`,
        )
        assert.ok(!status.message.includes(oldRoot), "the old root is not named")
        assert.equal(
            existsSync(join(TEST_CONFIG_HOME, "opencode", "logs")),
            false,
            "and nothing was created there",
        )
    })

    it("reports another process's live sweep instead of running", async () => {
        const { root } = await freshRoot("cmd-held")
        await writeFile(
            join(root, ".sweep.lock"),
            JSON.stringify({
                pid: 424242,
                host: "elsewhere",
                startedAt: NOW.toISOString(),
                heartbeatAt: NOW.toISOString(),
                phase: "archiving",
            }),
        )
        const run = await logSweep.handleLogSweep({
            config: config(),
            logger: quietLogger,
            args: [],
            logRoot: root,
            clock: () => NOW,
            channel: () => {},
        })
        assert.match(run.message, /Not run: another sweep holds/)
        assert.match(run.message, /process 424242/)
        const status = await logSweep.handleLogSweep({
            config: config(),
            logger: quietLogger,
            args: ["--status"],
            logRoot: root,
            clock: () => NOW,
        })
        assert.match(status.message, /Running: process 424242, phase archiving/)
    })

    it("returns while a long sweep runs, and does not start a second one in this process", async () => {
        const { root } = await freshRoot("cmd-inflight")
        await mkdir(join(root, "context"), { recursive: true })
        let release!: () => void
        const gate = new Promise<void>((resolve) => (release = resolve))
        const started = await logSweep.handleLogSweep({
            config: config(),
            logger: quietLogger,
            args: [],
            logRoot: root,
            waitMs: 50,
            channel: () => {},
            hooks: { lock: { afterAcquire: () => gate } },
        })
        assert.match(started.message, /still running in the background/)
        const again = await logSweep.handleLogSweep({
            config: config(),
            logger: quietLogger,
            args: [],
            logRoot: root,
        })
        assert.match(again.message, /already running in this OpenCode process/)
        const status = await logSweep.handleLogSweep({
            config: config(),
            logger: quietLogger,
            args: ["--status"],
            logRoot: root,
        })
        assert.match(status.message, /Running: this OpenCode process/)
        release()
        // The saved completion is not controller quiescence: quarantine persistence,
        // lock release and the completion observer still follow it. Wait on the public
        // status this test promises, not on a filesystem write plus a timing guess.
        let after: Awaited<ReturnType<typeof logSweep.handleLogSweep>> | undefined
        for (let attempt = 0; attempt < 100; attempt += 1) {
            after = await logSweep.handleLogSweep({
                config: config(),
                logger: quietLogger,
                args: ["--status"],
                logRoot: root,
            })
            if (/^Not running\.$/m.test(after.message)) break
            await new Promise((resolve) => setTimeout(resolve, 20))
        }
        assert.match(after?.message ?? "no status obtained", /^Not running\.$/m)
        assert.notEqual((await maintenance.loadSweepState(root)).lastCompletedAt, undefined)
    })

    it("is registered as an agent CLI command, outside the authority fence", async () => {
        const { ICM_CLI_COMMANDS } = await import("../lib/commands/types.js")
        assert.ok((ICM_CLI_COMMANDS as readonly string[]).includes("log-sweep"))

        // The real IPC request path, with Bun.serve stubbed (as invoker-fence.test.ts does).
        const { createIcmIpcServer } = await import("../lib/ipc-server.js")
        const { createTestSessionState } = await import("./ordinary-epoch-fixture.js")
        const state: any = createTestSessionState()
        state.sessionId = "ses_cp071"
        const priorBun = (globalThis as any).Bun
        const box: { fetch: ((request: Request) => Promise<Response> | Response) | null } = {
            fetch: null,
        }
        ;(globalThis as any).Bun = {
            serve(options: any) {
                box.fetch = options.fetch
                return { port: 9999, unref() {}, stop() {} }
            },
        }
        try {
            const noop: any = {
                info() {},
                debug() {},
                warn() {},
                error() {},
                forSession: () => noop,
            }
            const server = createIcmIpcServer({
                client: {},
                native: ipcNativeStub(new Map([["ses_cp071", state]])).native,
                config: config(),
                logger: noop,
            })
            assert.ok(box.fetch)
            // No invoker call ID: an authority command would be refused; this one is not.
            const response = await box.fetch(
                new Request("http://127.0.0.1:9999/command", {
                    method: "POST",
                    headers: {
                        authorization: `Bearer ${shellCredential(server, readerShell("ses_cp071"))}`,
                        "content-type": "application/json",
                    },
                    body: JSON.stringify({
                        command: "log-sweep",
                        args: ["--status"],
                        sessionId: "ses_cp071",
                    }),
                }),
            )
            const body = (await response.json()) as { success: boolean; message: string }
            assert.equal(body.success, true, body.message)
            assert.match(body.message, /ICM log sweep status/)
            // It reported THIS process's own root, which is the isolated one.
            const ownRoot = logPaths.resolveIcmLogRoot()
            assertIsolated(ownRoot)
            assert.ok(body.message.includes(ownRoot))
            assert.equal(
                ownRoot,
                realpathSync.native(join(TEST_DATA_HOME, "opencode", "log", "icm")),
                "it is the data-folder root (CP-ctx-100)",
            )
        } finally {
            ;(globalThis as any).Bun = priorBun
        }
    })

    it("the CLI usage names it", async () => {
        const source = await readFile(new URL("../lib/cli.ts", import.meta.url), "utf8")
        assert.match(source, /log-sweep \[--status\]/)
    })
})

describe("CP-ctx-071 review fold-ins (Associate-GPT F1, F3, F5, F8)", () => {
    beforeEach(() => logSweep.__resetLogSweepForTests())

    it("F1: expiry deletes the object it judged, never a different log that took its name", async () => {
        const { root, daily } = await freshRoot("expire-replaced")
        const target = join(daily, "2026-08-20", "2026-08-20_ses_old.log.gz")
        await writeLog(target, gzipSync("old\n"), 60)
        await seedActivity(daily, 45)
        const { summary } = await maintain(root, {
            hooks: {
                beforeExpire: async (path) => {
                    if (path !== target) return
                    // A newer log is published under the same name between decision and deletion.
                    await writeFile(`${target}.replacement`, gzipSync("newer bytes\n"))
                    const { rename } = await import("node:fs/promises")
                    await rename(`${target}.replacement`, target)
                },
            },
        })
        assert.equal(summary.expired, 0)
        assert.equal(gunzipSync(await readFile(target)).toString(), "newer bytes\n")
    })

    it("F5: a failed flush keeps the plain log; the next sweep flushes and uses the published segment", async () => {
        const { root, daily } = await freshRoot("flush-fails")
        const folder = join(daily, "2026-10-01")
        const log = join(folder, "2026-10-01_ses_a.log")
        await writeLog(log, "keep me\n", 10)
        const { summary, failures } = await maintain(root, {
            hooks: {
                syncFile: async () => {
                    throw new Error("injected flush failure")
                },
            },
        })
        assert.equal(summary.compressed, 0)
        assert.equal(summary.failures, 1)
        assert.match(failures[0], /compression failed/)
        assert.equal(await readFile(log, "utf8"), "keep me\n", "the plain log is kept")
        assert.equal(
            (await readdir(folder)).some((name) => name.endsWith(".tmp")),
            false,
        )

        let flushed = 0
        const retry = await maintain(root, { hooks: { syncFile: async () => void (flushed += 1) } })
        assert.equal(retry.summary.compressed, 1)
        assert.equal(flushed, 1, "the reused segment is flushed before the plain log is removed")
        assert.deepEqual(await readdir(folder), ["2026-10-01_ses_a.log.gz"], "no duplicate segment")
        assert.equal(
            gunzipSync(await readFile(join(folder, "2026-10-01_ses_a.log.gz"))).toString(),
            "keep me\n",
        )
    })

    it("F8: a snapshot-phase failure does not undo or skip the debug-log step", async () => {
        const { root, daily } = await freshRoot("snapshot-throws")
        // CP-ctx-072 E1 makes an absent folder ordinary. A file where the
        // snapshot directory belongs is still a real snapshot-side failure.
        await writeFile(join(root, "context"), "not a directory\n")
        await writeLog(join(daily, "2026-10-01", "2026-10-01_ses_a.log"), "a\n", 10)
        await assert.rejects(
            maintenance.runMaintenanceSweep(sweepOptions(root, { dailyRetention: POLICY }) as any),
        )
        assert.ok((await stat(join(daily, "2026-10-01", "2026-10-01_ses_a.log.gz"))).isFile())
        const state = await maintenance.loadSweepState(root)
        assert.equal(state.lastResult?.daily?.compressed, 1)
        assert.ok((state.lastResult?.failures ?? 0) >= 1, "the sweep is still reported as failed")
    })

    it("F8: both entry paths act only on this process's own root, never a sibling evidence root", async () => {
        const ownRoot = logPaths.resolveIcmLogRoot()
        assertIsolated(ownRoot)
        // A benchmark venue's own root, in its own data home (CP-ctx-100 layout).
        const sibling = join(TEST_ROOT, "venue", "xdg", "data", "opencode", "log", "icm")
        const siblingLog = join(sibling, "daily", "2026-10-01", "2026-10-01_ses_venue.log")
        const ownLog = join(ownRoot, "daily", "2026-10-01", "2026-10-01_ses_own.log")
        await mkdir(join(ownRoot, "context"), { recursive: true })
        await mkdir(join(sibling, "context"), { recursive: true })
        await writeLog(siblingLog, "venue evidence\n", 10)
        await writeLog(ownLog, "own\n", 10)

        const result = await logSweep.handleLogSweep({
            config: configApi.deepCloneConfig(configApi.defaultConfig),
            logger: quietLogger,
            args: [],
            clock: () => NOW,
            channel: () => {},
        })
        assert.equal(result.success, true, result.message)
        assert.ok(result.message.includes(ownRoot))
        assert.ok((await stat(`${ownLog}.gz`)).isFile())
        assert.equal(await readFile(siblingLog, "utf8"), "venue evidence\n")
        assert.deepEqual(await readdir(join(sibling, "daily", "2026-10-01")), [
            "2026-10-01_ses_venue.log",
        ])
    })

    it("F8: an on-demand request while this process's init sweep holds the lock is reported, not doubled", async () => {
        const { root } = await freshRoot("init-race")
        await mkdir(join(root, "context"), { recursive: true })
        let release!: () => void
        const gate = new Promise<void>((resolve) => (release = resolve))
        const initSweep = maintenance.runMaintenanceSweep(
            sweepOptions(root, {
                clock: () => new Date(),
                hooks: { lock: { afterAcquire: () => gate } },
            }) as any,
        )
        // Let the init sweep take the lock.
        for (let attempt = 0; attempt < 100; attempt += 1) {
            if ((await readdir(root)).includes(".sweep.lock")) break
            await new Promise((resolve) => setTimeout(resolve, 10))
        }
        const result = await logSweep.handleLogSweep({
            config: configApi.deepCloneConfig(configApi.defaultConfig),
            logger: quietLogger,
            args: [],
            logRoot: root,
            channel: () => {},
        })
        assert.match(result.message, /Not run: another sweep holds/)
        assert.match(result.message, /this one/)
        release()
        assert.equal((await initSweep).status, "swept")
    })

    it("F3: works without this session's state or transcript (dispatched before both)", async () => {
        const { createIcmIpcServer } = await import("../lib/ipc-server.js")
        const priorBun = (globalThis as any).Bun
        const box: { fetch: ((request: Request) => Promise<Response> | Response) | null } = {
            fetch: null,
        }
        ;(globalThis as any).Bun = {
            serve(options: any) {
                box.fetch = options.fetch
                return { port: 9999, unref() {}, stop() {} }
            },
        }
        try {
            const noop: any = {
                info() {},
                debug() {},
                warn() {},
                error() {},
                forSession: () => noop,
            }
            const stub = ipcNativeStub(new Map())
            const server = createIcmIpcServer({
                client: {},
                native: stub.native,
                config: configApi.deepCloneConfig(configApi.defaultConfig),
                logger: noop,
            })
            const send = (command: string, args: string[]) =>
                box.fetch!(
                    new Request("http://127.0.0.1:9999/command", {
                        method: "POST",
                        headers: {
                            authorization: `Bearer ${shellCredential(server, readerShell("ses_unknown"))}`,
                            "content-type": "application/json",
                        },
                        body: JSON.stringify({ command, args, sessionId: "ses_unknown" }),
                    }),
                )
            const status = (await (await send("log-sweep", ["--status"])).json()) as any
            assert.equal(status.success, true, status.message)
            assert.equal(stub.calls.readMessages, 0, "no transcript fetch for maintenance")
            assert.equal(stub.calls.getState, 0, "no session lookup for maintenance")
            const invalid = await send("log-sweep", ["--retain-days", "1"])
            assert.equal(invalid.status, 400)
            // Paired control: a context command still requires the session's runtime state.
            const context = (await (await send("context-status", [])).json()) as any
            assert.equal(context.success, false)
            assert.match(context.message, /no runtime state/)
        } finally {
            ;(globalThis as any).Bun = priorBun
        }
    })
})

describe("CP-ctx-071 implementation-audit fold-ins (Associate-GPT audit F1-F9)", () => {
    beforeEach(() => logSweep.__resetLogSweepForTests())

    function config() {
        return configApi.deepCloneConfig(configApi.defaultConfig)
    }

    async function diskBytes(daily: string): Promise<number> {
        let total = 0
        const walk = async (directory: string): Promise<void> => {
            for (const entry of await readdir(directory, { withFileTypes: true })) {
                const path = join(directory, entry.name)
                if (entry.isDirectory()) await walk(path)
                else if (/\.log(\.gz)?$/.test(entry.name)) total += (await stat(path)).size
            }
        }
        await walk(daily)
        return total
    }

    it("F1: an identical but older segment does not lend its age; the younger log keeps its own", async () => {
        for (const sameTime of [false, true]) {
            const { root, daily } = await freshRoot(`age-borrow-${sameTime}`)
            const folder = join(daily, "2026-08-20")
            const occupant = join(folder, "2026-08-20_ses_a.log.gz")
            const source = join(folder, "2026-08-20_ses_a.log")
            await writeLog(occupant, gzipSync("identical bytes\n"), sameTime ? 8 : 60)
            await writeLog(source, "identical bytes\n", 8)
            await seedActivity(daily, 45)
            const { summary } = await maintain(root)
            assert.equal(summary.compressed, 1)
            const names = (await readdir(folder)).filter((name) =>
                name.startsWith("2026-08-20_ses_a"),
            )
            if (sameTime) {
                // What an interrupted sweep leaves: reused, no duplicate, nothing expired.
                assert.deepEqual(names, ["2026-08-20_ses_a.log.gz"])
                assert.equal(summary.expired, 0)
            } else {
                // The old segment expires on its own age; the 8-day-old content survives in a new one.
                assert.deepEqual(names, ["2026-08-20_ses_a.2.log.gz"])
                assert.equal(
                    gunzipSync(
                        await readFile(join(folder, "2026-08-20_ses_a.2.log.gz")),
                    ).toString(),
                    "identical bytes\n",
                )
            }
        }
    })

    it("F2: a log written after the scan is not compressed on the scan's old age", async () => {
        const { root, daily } = await freshRoot("post-scan-append")
        const log = join(daily, "2026-10-01", "2026-10-01_ses_a.log")
        await writeLog(log, "old\n", 10)
        const { summary } = await maintain(root, {
            beat: async (phase) => {
                if (phase === "archiving") await appendFile(log, "new line\n")
            },
        })
        assert.equal(summary.compressed, 0)
        assert.equal(summary.changedDuringCompression, 1)
        assert.deepEqual(await readdir(join(daily, "2026-10-01")), ["2026-10-01_ses_a.log"])
        // Positive control: the same log, untouched after the scan, is compressed.
        const when = daysAgo(10)
        await utimes(log, when, when)
        assert.equal((await maintain(root)).summary.compressed, 1)
    })

    it("F3: bytesAfter is what is on disk, including a segment left beside a changed log", async () => {
        const { root, daily } = await freshRoot("accounting")
        await writeLog(join(daily, "2026-10-01", "2026-10-01_ses_a.log"), "x".repeat(700), 10)
        await writeLog(join(daily, "2026-10-02", "2026-10-02_ses_b.log"), "y".repeat(700), 10)
        const { summary } = await maintain(root, {
            hooks: {
                beforeUnlink: async (path) => {
                    if (path.endsWith("ses_b.log")) await appendFile(path, "late\n")
                },
            },
        })
        assert.equal(summary.compressed, 1)
        assert.equal(summary.changedDuringCompression, 1)
        assert.equal(summary.bytesAfter, await diskBytes(daily))
    })

    it("F4: the completion log line carries the debug-log counts as fields a real Logger keeps", async () => {
        const loggerApi = await import("../lib/logger.js")
        const logger = new loggerApi.Logger(true, "off")
        const { root, daily } = await freshRoot("logger-line")
        await mkdir(join(root, "context"), { recursive: true })
        await writeLog(join(daily, "2026-10-01", "2026-10-01_ses_a.log"), "a\n", 10)
        await maintenance.runMaintenanceSweep({
            ...(sweepOptions(root, { dailyRetention: POLICY }) as any),
            logger,
        })
        await loggerApi.flushLogs()
        const ownRoot = logPaths.resolveIcmLogRoot()
        assertIsolated(ownRoot)
        const flat = join(ownRoot, "daily", `${new Date().toISOString().slice(0, 10)}.log`)
        const line = (await readFile(flat, "utf8"))
            .split("\n")
            .filter((entry) => entry.includes("ICM log maintenance sweep complete"))
            .pop()
        assert.ok(line, "the completion line was written")
        assert.match(line, /dailyCompressed=1/)
        assert.match(line, /dailyBytesAfter=\d+/)
        assert.match(line, /archived=0/, "the snapshot fields are unchanged")
    })

    it("F5: --status reports an unreadable lock, an unreadable state file and backpressure as such", async () => {
        const { root } = await freshRoot("status-fidelity")
        await writeFile(join(root, ".sweep.lock"), "not json")
        await writeFile(join(root, ".sweep-state.json"), "{ not json")
        const unreadable = await logSweep.handleLogSweep({
            config: config(),
            logger: quietLogger,
            args: ["--status"],
            logRoot: root,
            clock: () => NOW,
        })
        assert.match(unreadable.message, /A sweep lock exists but cannot be read/)
        assert.match(unreadable.message, /sweep state file could not be read \(unparseable/)
        assert.doesNotMatch(unreadable.message, /Not running|No sweep has completed/)
        assert.match(unreadable.message, /Retention, as this OpenCode process loaded it/)

        // Real time here: the lock's grace period is measured against the file's own fresh mtime.
        const run = await logSweep.handleLogSweep({
            config: config(),
            logger: quietLogger,
            args: [],
            logRoot: root,
            channel: () => {},
        })
        assert.match(run.message, /cannot be read yet; another process may be starting a sweep/)
        assert.doesNotMatch(run.message, /another sweep holds/)

        const { root: second } = await freshRoot("status-backpressure")
        await writeFile(
            join(second, ".sweep-state.json"),
            JSON.stringify({
                lastCompletedAt: NOW.toISOString(),
                staging: {
                    unresolved: [
                        {
                            path: "staging/ses_x.1234",
                            bytes: 2048,
                            oldestAgeDays: 3,
                            reason: "verification failed",
                        },
                    ],
                    consecutiveUnresolvedSweeps: 2,
                    backpressureActive: true,
                },
            }),
        )
        const pressured = await logSweep.handleLogSweep({
            config: config(),
            logger: quietLogger,
            args: ["--status"],
            logRoot: second,
            clock: () => NOW,
        })
        assert.match(
            pressured.message,
            /suspended by backpressure after 2 unresolved sweep\(s\); unresolved staging: 1/,
        )
        assert.match(pressured.message, /staging\/ses_x\.1234 .*verification failed/)
    })

    it("F5: a request during an in-flight sweep shows that sweep's policy and says new arguments were not applied", async () => {
        const { root } = await freshRoot("inflight-policy")
        await mkdir(join(root, "context"), { recursive: true })
        let release!: () => void
        const gate = new Promise<void>((resolve) => (release = resolve))
        await logSweep.handleLogSweep({
            config: config(),
            logger: quietLogger,
            args: ["--snapshot-plain-days", "2"],
            logRoot: root,
            waitMs: 20,
            channel: () => {},
            hooks: { lock: { afterAcquire: () => gate } },
        })
        const again = await logSweep.handleLogSweep({
            config: config(),
            logger: quietLogger,
            args: ["--snapshot-plain-days", "5"],
            logRoot: root,
        })
        assert.match(again.message, /already running/)
        assert.match(again.message, /snapshots plain 2 for this sweep only/)
        assert.match(again.message, /were not applied/)
        release()
    })

    it("F6: a result that could not be saved is reported, not presented as recorded", async () => {
        const { root, daily } = await freshRoot("state-save-fails")
        await mkdir(join(root, "context"), { recursive: true })
        await writeLog(join(daily, "2026-10-01", "2026-10-01_ses_a.log"), "a\n", 10)
        const statePath = maintenance.sweepStatePath(root)
        const lines: string[] = []
        let blocked = false
        const result = await logSweep.handleLogSweep({
            config: config(),
            logger: quietLogger,
            args: [],
            logRoot: root,
            channel: (line) => lines.push(line),
            hooks: {
                // A directory where the state file goes makes the final write fail.
                afterPhase: (phase) => {
                    if (phase !== "expiring" || blocked) return
                    blocked = true
                    rmSync(statePath, { force: true })
                    mkdirSync(statePath)
                },
            },
        })
        assert.match(result.message, /could not be saved to \.sweep-state\.json/)
        assert.ok(lines.some((line) => /sweep state could not be persisted/.test(line)))
        const status = await logSweep.handleLogSweep({
            config: config(),
            logger: quietLogger,
            args: ["--status"],
            logRoot: root,
        })
        assert.match(status.message, /could not save its result/)
    })

    it("F6: a failure after the reply was sent is reported on the channel and in --status", async () => {
        const { root } = await freshRoot("late-failure")
        await mkdir(join(root, "context"), { recursive: true })
        let release!: () => void
        const gate = new Promise<void>((resolve) => (release = resolve))
        const lines: string[] = []
        const started = await logSweep.handleLogSweep({
            config: config(),
            logger: quietLogger,
            args: [],
            logRoot: root,
            waitMs: 20,
            channel: (line) => lines.push(line),
            hooks: {
                lock: {
                    afterAcquire: async () => {
                        await gate
                        throw new Error("injected late failure")
                    },
                },
            },
        })
        assert.match(started.message, /still running in the background/)
        release()
        let status = ""
        for (let attempt = 0; attempt < 100; attempt += 1) {
            status = (
                await logSweep.handleLogSweep({
                    config: config(),
                    logger: quietLogger,
                    args: ["--status"],
                    logRoot: root,
                })
            ).message
            if (/failed at/.test(status)) break
            await new Promise((resolve) => setTimeout(resolve, 10))
        }
        assert.match(
            status,
            /The last on-demand sweep this process started failed at .*injected late failure/,
        )
        assert.ok(
            lines.some((line) => /on-demand log sweep failed: injected late failure/.test(line)),
        )
    })

    it("F7: expiry refuses a replacement with the same size and time but a different file identity", async () => {
        const { root, daily } = await freshRoot("same-size-same-time")
        const target = join(daily, "2026-08-20", "2026-08-20_ses_old.log.gz")
        const content = gzipSync("old\n")
        await writeLog(target, content, 60)
        const judged = await stat(target)
        await seedActivity(daily, 45)
        const { summary } = await maintain(root, {
            hooks: {
                beforeExpire: async (path) => {
                    if (path !== target) return
                    const replacement = `${target}.replacement`
                    await writeFile(replacement, Buffer.alloc(content.length, 1))
                    await utimes(replacement, judged.atime, judged.mtime)
                    const { rename } = await import("node:fs/promises")
                    await rename(replacement, target)
                },
            },
        })
        const after = await stat(target, { bigint: true })
        const before = { size: BigInt(judged.size) }
        assert.equal(after.size, before.size, "same size")
        assert.equal(summary.expired, 0)
        assert.ok((await stat(target)).isFile(), "the replacement survives")
    })

    it("F8/RA2: a fractional source time is truncated to the millisecond, keeping its date", async () => {
        const { root, daily } = await freshRoot("fractional-time")
        const log = join(daily, "2026-10-01", "2026-10-01_ses_a.log")
        await writeLog(log, "a\n", 10)
        const seconds = daysAgo(10).getTime() / 1000 + 0.0004567
        await utimes(log, seconds, seconds)
        const source = await stat(log, { bigint: true })
        await maintain(root)
        const segment = await stat(`${log}.gz`, { bigint: true })
        assert.ok(segment.mtimeNs <= source.mtimeNs, `${segment.mtimeNs} <= ${source.mtimeNs}`)
        assert.ok(source.mtimeNs - segment.mtimeNs < 1_000_000n, "by less than a millisecond")
    })

    it("RA2: wall age allows for the truncated millisecond, so expiry is never early", async () => {
        for (const [extraMs, expectExpired] of [
            [0, 0],
            [2, 1],
        ] as const) {
            const { root, daily } = await freshRoot(`slack-${extraMs}`)
            const target = join(daily, "2026-09-04", "2026-09-04_ses_edge.log.gz")
            await writeLog(target, gzipSync("edge\n"), 45 + extraMs / DAY)
            await seedActivity(daily, 44)
            await writeLog(join(daily, "2026-10-19", "2026-10-19_ses_today.log"), "today\n", 0.1)
            const { summary } = await maintain(root)
            assert.equal(summary.expired, expectExpired, `exactly 45 days + ${extraMs} ms`)
        }
    })

    it("RA2: truncation never manufactures an activity date across UTC midnight", async () => {
        const { root, daily } = await freshRoot("midnight")
        // Target 60 days old; 44 true later dates: seeds on ages 1-19 and 22-45 (43 dates),
        // plus day X (age 21) held by a seed AND by a plain log written in X's last millisecond.
        const target = join(daily, "2026-08-20", "2026-08-20_ses_old.log.gz")
        await writeLog(target, gzipSync("old\n"), 60)
        for (const age of [
            ...Array.from({ length: 19 }, (_, i) => i + 1),
            ...Array.from({ length: 24 }, (_, i) => i + 22),
        ]) {
            const date = daysAgo(age).toISOString().slice(0, 10)
            await writeLog(join(daily, date, `${date}_ses_act${age}.log.gz`), gzipSync("x"), age)
        }
        const dayX = daysAgo(21).toISOString().slice(0, 10)
        await writeLog(join(daily, dayX, `${dayX}_ses_seedx.log.gz`), gzipSync("x"), 21)
        const lastMs = Date.parse(`${dayX}T00:00:00.000Z`) + 86_400_000
        const plain = join(daily, dayX, `${dayX}_ses_late.log`)
        await writeLog(plain, "late\n", 21)
        const seconds = lastMs / 1000 - 0.0005424
        await utimes(plain, seconds, seconds)
        assert.equal(
            new Date(Number((await stat(plain, { bigint: true })).mtimeNs / 1_000_000n))
                .toISOString()
                .slice(0, 10),
            dayX,
        )
        const first = await maintain(root)
        assert.equal(first.summary.compressed, 1)
        assert.equal(first.summary.expired, 0)
        const second = await maintain(root)
        assert.equal(
            second.summary.expired,
            0,
            "44 true later dates must not expire a 45-day retention",
        )
        assert.ok((await stat(target)).isFile())
    })

    it("F1: the plain log is removed only while the segment it relies on is still there, unchanged", async () => {
        const { root, daily } = await freshRoot("segment-vanishes")
        const folder = join(daily, "2026-10-01")
        const log = join(folder, "2026-10-01_ses_a.log")
        await writeLog(log, "only copy\n", 10)
        const { summary } = await maintain(root, {
            hooks: { beforeUnlink: () => rm(`${log}.gz`, { force: true }) },
        })
        assert.equal(summary.compressed, 0)
        assert.equal(summary.changedDuringCompression, 1)
        assert.equal(await readFile(log, "utf8"), "only copy\n")
    })
    it("F9: a new segment goes above the highest surviving one, even with a hole below it", async () => {
        const { root, daily } = await freshRoot("suffix-hole")
        const folder = join(daily, "2026-10-01")
        await writeLog(join(folder, "2026-10-01_ses_a.2.log.gz"), gzipSync("second\n"), 20)
        await writeLog(join(folder, "2026-10-01_ses_a.log"), "third\n", 10)
        await maintain(root)
        assert.deepEqual((await readdir(folder)).sort(), [
            "2026-10-01_ses_a.2.log.gz",
            "2026-10-01_ses_a.3.log.gz",
        ])
    })
})

describe("CP-ctx-071 re-audit fold-ins (RA1, RA3, RA4)", () => {
    beforeEach(() => logSweep.__resetLogSweepForTests())

    async function replaceKeepingTime(path: string, content: Buffer): Promise<void> {
        const judged = await stat(path)
        const replacement = `${path}.replacement`
        await writeFile(replacement, content)
        await utimes(replacement, judged.atime, judged.mtime)
        const { rename } = await import("node:fs/promises")
        await rename(replacement, path)
    }

    it("RA1: a different object at the published name before the final check never authorizes removing the log", async () => {
        for (const reuse of [false, true]) {
            const { root, daily } = await freshRoot(`witness-${reuse}`)
            const folder = join(daily, "2026-10-01")
            const log = join(folder, "2026-10-01_ses_a.log")
            await writeLog(log, "only original\n", 10)
            if (reuse) await writeLog(`${log}.gz`, gzipSync("only original\n"), 10)
            const { summary } = await maintain(root, {
                hooks: {
                    syncFile: async (path) => {
                        await replaceKeepingTime(path, gzipSync("wrong payload\n"))
                        const handle = await (await import("node:fs/promises")).open(path, "r+")
                        await handle.sync()
                        await handle.close()
                    },
                },
            })
            assert.equal(summary.compressed, 0, `reuse=${reuse}`)
            assert.equal(summary.changedDuringCompression, 1, `reuse=${reuse}`)
            assert.equal(
                await readFile(log, "utf8"),
                "only original\n",
                `reuse=${reuse}: the log is kept`,
            )
        }
    })

    it("RA3: a throwing reporter does not turn a recorded failure into an unhandled rejection", async () => {
        const { root } = await freshRoot("throwing-reporter")
        await mkdir(join(root, "context"), { recursive: true })
        const unhandled: unknown[] = []
        const listener = (reason: unknown) => unhandled.push(reason)
        process.on("unhandledRejection", listener)
        try {
            const result = await logSweep.handleLogSweep({
                config: configApi.deepCloneConfig(configApi.defaultConfig),
                logger: {
                    info() {},
                    error() {
                        throw new Error("reporter threw")
                    },
                },
                args: [],
                logRoot: root,
                channel: () => {
                    throw new Error("channel threw")
                },
                hooks: {
                    lock: {
                        afterAcquire: async () => {
                            throw new Error("injected failure")
                        },
                    },
                },
            })
            assert.equal(result.success, false)
            await new Promise((resolve) => setTimeout(resolve, 50))
            assert.deepEqual(unhandled, [])
            const status = await logSweep.handleLogSweep({
                config: configApi.deepCloneConfig(configApi.defaultConfig),
                logger: quietLogger,
                args: ["--status"],
                logRoot: root,
            })
            assert.match(status.message, /failed at .*injected failure/)
        } finally {
            process.off("unhandledRejection", listener)
        }
    })

    it("RA4: a missing state record is reported as missing, not as no sweep having run", async () => {
        const { root } = await freshRoot("missing-record")
        await mkdir(join(root, "context"), { recursive: true })
        const fresh = await logSweep.handleLogSweep({
            config: configApi.deepCloneConfig(configApi.defaultConfig),
            logger: quietLogger,
            args: ["--status"],
            logRoot: root,
        })
        assert.match(fresh.message, /No completed sweep is recorded in \.sweep-state\.json\./)
        const done = await logSweep.handleLogSweep({
            config: configApi.deepCloneConfig(configApi.defaultConfig),
            logger: quietLogger,
            args: [],
            logRoot: root,
            channel: () => {},
        })
        assert.match(done.message, /Done in/)
        rmSync(maintenance.sweepStatePath(root), { force: true })
        const after = await logSweep.handleLogSweep({
            config: configApi.deepCloneConfig(configApi.defaultConfig),
            logger: quietLogger,
            args: ["--status"],
            logRoot: root,
        })
        assert.match(after.message, /No completed sweep is recorded/)
        assert.match(after.message, /This process's last on-demand sweep finished at/)
        assert.doesNotMatch(after.message, /No sweep has completed/)
    })
})

describe("CP-ctx-071 second re-audit fold-in (S1)", () => {
    beforeEach(() => logSweep.__resetLogSweepForTests())

    it("S1: a request the lock refused is reported as not run, not as a finished sweep", async () => {
        const { root } = await freshRoot("skipped-not-finished")
        await writeFile(
            join(root, ".sweep.lock"),
            JSON.stringify({
                pid: 424242,
                host: "elsewhere",
                startedAt: new Date().toISOString(),
                heartbeatAt: new Date().toISOString(),
                phase: "archiving",
            }),
        )
        const config = configApi.deepCloneConfig(configApi.defaultConfig)
        const run = await logSweep.handleLogSweep({
            config,
            logger: quietLogger,
            args: [],
            logRoot: root,
            channel: () => {},
        })
        assert.match(run.message, /Not run/)
        const status = await logSweep.handleLogSweep({
            config,
            logger: quietLogger,
            args: ["--status"],
            logRoot: root,
        })
        assert.match(
            status.message,
            /last on-demand request, at .*, did not run \(held-by-live-owner\)/,
        )
        assert.doesNotMatch(status.message, /last on-demand sweep finished/)
    })
})

/** Set a folder's own modification time; call after its contents are in place. */
async function ageFolder(path: string, ageDays: number): Promise<void> {
    const when = daysAgo(ageDays)
    await utimes(path, when, when)
}

async function gone(path: string): Promise<boolean> {
    try {
        await stat(path)
        return false
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT"
    }
}

describe("CP-ctx-071 r4 Part C - empty folders", () => {
    beforeEach(() => logSweep.__resetLogSweepForTests())

    it("C2: removes a session folder empty and unchanged for a day; keeps young, .part-holding and non-empty ones", async () => {
        const { root } = await freshRoot("empty-session")
        const context = join(root, "context")
        await mkdir(context, { recursive: true })
        const oldEmpty = join(context, "ses_oldempty")
        await mkdir(oldEmpty)
        await ageFolder(oldEmpty, 2)
        const youngEmpty = join(context, "ses_youngempty")
        await mkdir(youngEmpty)
        await ageFolder(youngEmpty, 0.5)
        const partOnly = join(context, "ses_partonly")
        await mkdir(partOnly)
        await writeFile(join(partOnly, "2026-10-18T12-00-00-000Z.json.part"), "{}")
        await ageFolder(partOnly, 2)
        const live = join(context, "ses_live")
        await mkdir(live)
        await writeFile(join(live, "2026-10-18T12-00-00-000Z.json"), "{}")
        await ageFolder(live, 2)

        const loggerApi = await import("../lib/logger.js")
        const logger = new loggerApi.Logger(true, "off")
        const summary = await maintenance.runMaintenanceSweep({
            ...(sweepOptions(root) as any),
            logger,
        })
        assert.equal(summary.failures, 0)
        assert.equal(summary.emptyFoldersRemoved, 1)
        assert.ok(await gone(oldEmpty), "the empty folder unchanged for a day is removed")
        assert.ok(!(await gone(youngEmpty)), "an empty folder younger than the guard is kept")
        assert.ok(!(await gone(partOnly)), "a folder holding only a .part is kept")
        assert.ok(!(await gone(live)), "a folder holding a snapshot is kept")
        assert.equal((await maintenance.loadSweepState(root)).lastResult?.emptyFoldersRemoved, 1)

        await loggerApi.flushLogs()
        const ownRoot = logPaths.resolveIcmLogRoot()
        assertIsolated(ownRoot)
        const flat = join(ownRoot, "daily", `${new Date().toISOString().slice(0, 10)}.log`)
        const line = (await readFile(flat, "utf8"))
            .split("\n")
            .filter((entry) => entry.includes("ICM log maintenance sweep complete"))
            .pop()
        assert.match(line ?? "", /emptyFoldersRemoved=1/)
    })

    it("C2: the removal class refuses unsafe names and other folders, and marks a non-empty folder transient", async () => {
        const { root } = await freshRoot("empty-session-guards")
        const context = join(root, "context")
        await mkdir(join(context, "ses_full"), { recursive: true })
        await writeFile(join(context, "ses_full", "2026-10-18T12-00-00-000Z.json"), "{}")
        const request = (sessionId: string, contextDirectory = context) =>
            maintenance.performGuardedRemoval({
                class: "empty-session-directory",
                logRoot: root,
                contextDirectory,
                sessionId,
            })
        for (const unsafe of ["..", ".", "a/b", "a\\b", ""]) {
            const outcome = await request(unsafe)
            assert.equal(outcome.status, "refused", `refuses ${JSON.stringify(unsafe)}`)
            assert.notEqual((outcome as { transient?: boolean }).transient, true)
        }
        await mkdir(join(root, "daily", "2026-09-01"), { recursive: true })
        const elsewhere = await request("2026-09-01", join(root, "daily"))
        assert.equal(elsewhere.status, "refused", "only the context folder's children")
        assert.ok(!(await gone(join(root, "daily", "2026-09-01"))))
        const full = await request("ses_full")
        assert.equal(full.status, "refused")
        assert.equal((full as { transient?: boolean }).transient, true, "a non-empty folder is 'not now'")
        assert.ok(!(await gone(join(context, "ses_full", "2026-10-18T12-00-00-000Z.json"))))
        assert.equal((await request("ses_absent")).status, "absent")
    })

    it("C2: the removal gate consults no timestamps (CP-044 T-9); the sweeper owns the age guard", async () => {
        const { root } = await freshRoot("empty-session-gate-only")
        const context = join(root, "context")
        const fresh = join(context, "ses_fresh")
        await mkdir(fresh, { recursive: true })
        const outcome = await maintenance.performGuardedRemoval({
            class: "empty-session-directory",
            logRoot: root,
            contextDirectory: context,
            sessionId: "ses_fresh",
        })
        assert.equal(outcome.status, "removed", "the gate removes any empty, confined session folder")
    })

    it("C3: a date folder that vanishes before its removal is skipped without a failure", async () => {
        const { root, daily } = await freshRoot("empty-date-vanished")
        const folder = join(daily, "2026-09-04")
        await mkdir(folder)
        await ageFolder(folder, 2)
        const { summary, failures } = await maintain(root, {
            hooks: { beforeFolderRemoval: async (path) => rm(path, { recursive: true }) },
        })
        assert.deepEqual(failures, [])
        assert.equal(summary.emptyFoldersRemoved, 0)
    })

    it("C3: removes an empty date folder unchanged for a day; keeps young, non-empty and non-date folders", async () => {
        const { root, daily } = await freshRoot("empty-date")
        const oldEmpty = join(daily, "2026-09-01")
        await mkdir(oldEmpty)
        await ageFolder(oldEmpty, 2)
        const youngEmpty = join(daily, "2026-10-18")
        await mkdir(youngEmpty)
        await ageFolder(youngEmpty, 0.5)
        const withSegment = join(daily, "2026-10-10")
        await writeLog(join(withSegment, "2026-10-10_ses_a.log.gz"), gzipSync("a"), 9)
        await ageFolder(withSegment, 2)
        const notDate = join(daily, "notes")
        await mkdir(notDate)
        await ageFolder(notDate, 2)
        const { summary, failures } = await maintain(root)
        assert.deepEqual(failures, [])
        assert.equal(summary.emptyFoldersRemoved, 1)
        assert.ok(await gone(oldEmpty))
        assert.ok(!(await gone(youngEmpty)))
        assert.ok(!(await gone(withSegment)))
        assert.ok(!(await gone(notDate)), "a folder not named by the logger is left alone")
    })

    it("C3: a date folder emptied by this sweep's own expiry stays until a later sweep", async () => {
        const { root, daily } = await freshRoot("empty-date-own-expiry")
        // 45 later dates (ages 1-45): enough for the 50-day-old log, while the
        // oldest seed (45 days, less the 1 ms slack) stays just short of expiry.
        await seedActivity(daily, 45)
        const folder = join(daily, "2026-08-30")
        await writeLog(join(folder, "2026-08-30_ses_old.log.gz"), gzipSync("old"), 50)
        await ageFolder(folder, 50)
        const { summary } = await maintain(root)
        assert.equal(summary.expired, 1)
        assert.deepEqual(await readdir(folder), [], "its only log expired")
        assert.equal(summary.emptyFoldersRemoved, 0, "but the folder changed just now")
        assert.ok(!(await gone(folder)))
    })

    it("C3: a log written into an empty date folder after the scan keeps the folder and the log", async () => {
        const { root, daily } = await freshRoot("empty-date-race")
        const folder = join(daily, "2026-09-03")
        await mkdir(folder)
        await ageFolder(folder, 2)
        const arrived = join(folder, "2026-09-03_ses_resumed.log")
        const { summary, failures } = await maintain(root, {
            hooks: { beforeFolderRemoval: async () => writeFile(arrived, "resumed\n") },
        })
        assert.deepEqual(failures, [], "a folder that is no longer empty is 'not now', not a failure")
        assert.equal(summary.emptyFoldersRemoved, 0)
        assert.equal(await readFile(arrived, "utf8"), "resumed\n")
    })

    it("C1: a debug-log append into a removed folder that the logger still caches recreates it", async () => {
        const loggerApi = await import("../lib/logger.js")
        loggerApi.__resetSessionLogState()
        const scoped = new loggerApi.Logger(true, "off").forSession("ses_c1recreate")
        scoped.info("first line")
        await loggerApi.flushLogs()
        const ownRoot = logPaths.resolveIcmLogRoot()
        assertIsolated(ownRoot)
        const date = new Date().toISOString().split("T")[0]
        const folder = join(ownRoot, "daily", date)
        const file = join(folder, `${date}_ses_c1recreate.log`)
        assert.match(await readFile(file, "utf8"), /first line/)
        await rm(folder, { recursive: true, force: true })
        scoped.info("second line")
        await loggerApi.flushLogs()
        assert.match(await readFile(file, "utf8"), /second line/, "the append recreated its folder")
    })

    it("C1: a snapshot .part open into a missing folder recreates it, and an existing .part still refuses", async () => {
        const loggerApi = await import("../lib/logger.js")
        const folder = join(TEST_ROOT, "c1-part", "context", "ses_c1part")
        assertIsolated(folder)
        const part = join(folder, "2026-10-19T12-00-00-000Z.json.part")
        const handle = await loggerApi.openPartRecreatingFolder(folder, part)
        await handle.close()
        assert.ok((await stat(part)).isFile())
        await assert.rejects(loggerApi.openPartRecreatingFolder(folder, part), { code: "EEXIST" })
    })

    it("C4: log-sweep reports the folders it removed", async () => {
        const { root, daily } = await freshRoot("empty-report")
        const sessionFolder = join(root, "context", "ses_report")
        await mkdir(sessionFolder, { recursive: true })
        await ageFolder(sessionFolder, 2)
        const dateFolder = join(daily, "2026-09-02")
        await mkdir(dateFolder)
        await ageFolder(dateFolder, 2)
        const config = configApi.deepCloneConfig(configApi.defaultConfig)
        const run = await logSweep.handleLogSweep({ config, logger: quietLogger, args: [], logRoot: root, channel: () => {} })
        assert.match(run.message, /1 empty session folder\(s\) removed/)
        assert.match(run.message, /1 empty date folder\(s\) removed/)
        const status = await logSweep.handleLogSweep({
            config,
            logger: quietLogger,
            args: ["--status"],
            logRoot: root,
        })
        assert.match(status.message, /1 empty session folder\(s\) removed/)
        assert.match(status.message, /1 empty date folder\(s\) removed/)
    })
})
