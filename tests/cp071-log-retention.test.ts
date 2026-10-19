import { after, before, beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { appendFile, mkdir, readdir, readFile, stat, utimes, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { join, relative, resolve, sep } from "node:path"
import { gunzipSync, gzipSync } from "node:zlib"

/**
 * CP-ctx-071 - debug-log retention (Part A) and `icm-cmd log-sweep` (Part B).
 *
 * ISOLATION: every case runs against a fresh root under this process's own temp folder
 * (`tests/xdg-isolate.mjs` gives each test process one). `XDG_CONFIG_HOME` is pointed there
 * too, BEFORE any module that resolves the log root is imported, because the preload isolates
 * `XDG_DATA_HOME` only and the log root derives from `XDG_CONFIG_HOME`. `assertIsolated` is
 * the guard: no case may touch a root outside the temp folder.
 */

const TEST_ROOT = mkdtempSync(join(tmpdir(), "icm-cp071-"))
const TEST_CONFIG_HOME = join(TEST_ROOT, "xdg-config")
const originalConfigHome = process.env.XDG_CONFIG_HOME
const originalConfigDir = process.env.OPENCODE_CONFIG_DIR
process.env.XDG_CONFIG_HOME = TEST_CONFIG_HOME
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
        assert.ok(Math.abs((await stat(compressed)).mtimeMs - sessionMtime) < 1000, "mtime carried")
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
        assert.ok(summary.bytesAfter < summary.bytesBefore)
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
        assert.match(result.message, /Last completed: /)
        assert.match(result.message, /Debug logs: 0 compressed/)
        assert.equal(sha(await readFile(statePath)), before)
        assert.deepEqual((await readdir(root)).sort(), entriesBefore)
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
        // The in-flight record clears once the sweep ends.
        for (let attempt = 0; attempt < 100; attempt += 1) {
            const state = await maintenance.loadSweepState(root)
            if (state.lastCompletedAt !== undefined) break
            await new Promise((resolve) => setTimeout(resolve, 20))
        }
        await new Promise((resolve) => setTimeout(resolve, 20))
        const after = await logSweep.handleLogSweep({
            config: config(),
            logger: quietLogger,
            args: ["--status"],
            logRoot: root,
        })
        assert.match(after.message, /Not running\./)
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
                client: { session: { messages: async () => ({ data: [] }) } },
                sessions: new Map([["ses_cp071", state]]),
                config: config(),
                logger: noop,
            })
            assert.ok(box.fetch)
            // No invoker call ID: an authority command would be refused; this one is not.
            const response = await box.fetch(
                new Request("http://127.0.0.1:9999/command", {
                    method: "POST",
                    headers: {
                        authorization: `Bearer ${server.token}`,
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

    it("F5: a failed flush keeps the plain log and leaves no compressed or temporary file", async () => {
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
        assert.deepEqual(await readdir(folder), ["2026-10-01_ses_a.log"])
        assert.equal(await readFile(log, "utf8"), "keep me\n")
    })

    it("F8: a snapshot-phase failure does not undo or skip the debug-log step", async () => {
        // No context/ directory: the snapshot reconcile throws, as it does today on such a root.
        const { root, daily } = await freshRoot("snapshot-throws")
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
        const sibling = join(TEST_ROOT, "venue", "xdg", "config", "opencode", "logs", "icm")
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
            let fetched = 0
            const server = createIcmIpcServer({
                client: {
                    session: {
                        messages: async () => {
                            fetched += 1
                            throw new Error("transcript unavailable")
                        },
                    },
                },
                sessions: new Map(),
                config: configApi.deepCloneConfig(configApi.defaultConfig),
                logger: noop,
            })
            const send = (command: string, args: string[]) =>
                box.fetch!(
                    new Request("http://127.0.0.1:9999/command", {
                        method: "POST",
                        headers: {
                            authorization: `Bearer ${server.token}`,
                            "content-type": "application/json",
                        },
                        body: JSON.stringify({ command, args, sessionId: "ses_unknown" }),
                    }),
                )
            const status = (await (await send("log-sweep", ["--status"])).json()) as any
            assert.equal(status.success, true, status.message)
            assert.equal(fetched, 0, "no transcript fetch for maintenance")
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
