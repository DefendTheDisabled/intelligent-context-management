/**
 * CP-ctx-074 M3a: v2 log maintenance at activation and on a due-check schedule, with
 * failures reported to ICM's base daily log (D-1 option A). Runs on the test process's
 * isolated log root (xdg-isolate preload); no host, provider or real data.
 */
import assert from "node:assert/strict"
import { test, mock } from "node:test"
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { Activation } from "../lib/host/v2/activation"
import {
    createDailyLogMaintenanceReporter,
    DAILY_LOG_DESTINATION,
    DUE_CHECK_MS,
    MAINTENANCE_LINE_PREFIX,
    startIcmV2Maintenance,
} from "../lib/host/v2/maintenance"
import { flushLogs, Logger } from "../lib/logger"
import { currentLogRoot, resetLogRootForTests } from "../lib/log-root"
import { ARCHIVE_READER_DIRNAME } from "../lib/log-maintenance"
import { runMaintenanceSweep } from "../lib/log-maintenance/sweeper"
import { SWEEP_LOCK_FILENAME, SWEEP_STATE_FILENAME } from "../lib/log-maintenance/constants"
import { handleLogSweep, __resetLogSweepForTests } from "../lib/commands/log-sweep"

const silent: any = { forSession: () => silent, info() {}, debug() {}, warn() {}, error() {} }

/** CP-ctx-085: diagnostics are opt-in, so a schedule these tests expect to sweep opts snapshots in. */
function optedIn() {
    const config = deepCloneConfig(defaultConfig)
    config.snapshots = "all"
    return config
}

function rootPath(): string {
    const root = currentLogRoot()
    assert.ok(root.available, "the preload's isolated log root is available")
    return root.path
}

const dailyFile = () => join(rootPath(), "daily", `${new Date().toISOString().split("T")[0]}.log`)

async function until(condition: () => boolean, label: string): Promise<void> {
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
        if (condition()) return
        await new Promise((resolve) => setTimeout(resolve, 2))
    }
    assert.fail(`timed out waiting for ${label}`)
}

/** A schedule whose defer is captured, so each due-check is run by hand. */
function captured(results: Array<"swept" | "skipped" | { reject: unknown }>, hours = 24) {
    const activation = new Activation()
    const delays: number[] = [],
        unrefs: boolean[] = [],
        callbacks: Array<() => void> = [],
        lines: string[] = [],
        calls: any[] = []
    ;(activation as any).defer = (callback: () => void, ms: number, unref = false) => {
        delays.push(ms)
        unrefs.push(unref)
        callbacks.push(callback)
    }
    const config = optedIn()
    config.snapshotRetention.sweepIntervalHours = hours
    const reporter = { channel: (line: string) => lines.push(line), failure: () => undefined, destination: "x" }
    startIcmV2Maintenance({
        activation,
        config,
        logger: silent,
        reporter,
        sweep: async (options) => {
            calls.push(options)
            const next = results.shift()!
            if (typeof next === "object") throw next.reject
            return { status: next } as any
        },
    })
    return { activation, config, reporter, delays, unrefs, callbacks, lines, calls }
}

// Must stay first: the archive reader is installed once per process.
test("M3a: the reader is installed before the first sweep, and disposal waits for that install", async () => {
    const reader = join(rootPath(), ARCHIVE_READER_DIRNAME)
    assert.equal(existsSync(reader), false, "precondition: no reader in this process's fresh root")
    // Hold the real installer at its first filesystem call.
    let open!: () => void
    const gate = new Promise<void>((resolve) => (open = resolve))
    let entered = false,
        disposed = false,
        writesAfterDispose = 0
    const mkdirOriginal = fs.promises.mkdir,
        writeOriginal = fs.promises.writeFile
    const mkdirSpy = mock.method(fs.promises, "mkdir", async function (this: unknown, ...args: any[]) {
        if (args[0] === reader) {
            entered = true
            await gate
        }
        return Reflect.apply(mkdirOriginal, this, args)
    })
    const writeSpy = mock.method(fs.promises, "writeFile", async function (this: unknown, ...args: any[]) {
        if (disposed && typeof args[0] === "string" && args[0].startsWith(reader)) writesAfterDispose++
        return Reflect.apply(writeOriginal, this, args)
    })
    syncBuiltinESMExports()
    const seen: boolean[] = []
    const activation = new Activation()
    try {
        startIcmV2Maintenance({
            activation,
            config: optedIn(),
            logger: silent,
            reporter: createDailyLogMaintenanceReporter(),
            sweep: async () => {
                seen.push(existsSync(join(reader, "read-archive.mjs")))
                return { status: "skipped" } as any
            },
        })
        await until(() => entered, "the installer's first write")
        const disposing = activation.dispose().then(() => (disposed = true))
        for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
        assert.equal(disposed, false, "disposal waits for an installation this activation started")
        open()
        await disposing
        assert.equal(writesAfterDispose, 0, "nothing this activation started writes after disposal")
        assert.ok(existsSync(join(reader, "read-archive.mjs")))
        assert.deepEqual(seen, [true], "the sweep sees an installed reader")
    } finally {
        open()
        mkdirSpy.mock.restore()
        writeSpy.mock.restore()
        syncBuiltinESMExports()
        await activation.dispose()
    }
})

test("M3a: due-checks — an interval after a sweep or failure, an hour after a skip; unreferenced", async () => {
    const s = captured(["skipped", "swept", { reject: new Error("boom") }])
    await until(() => s.delays.length === 1, "first re-arm")
    assert.equal(s.calls.length, 1, "one sweep at activation")
    const first = s.calls[0]
    assert.equal(first.activation, s.activation, "the sweep is activation-tracked")
    assert.equal(first.channel, s.reporter.channel)
    assert.equal(first.retention, s.config.snapshotRetention)
    assert.equal(first.dailyRetention, s.config.dailyLogRetention)
    assert.equal(first.ignoreDebounce, undefined, "the lock's spacing decides, unlike an operator sweep")
    assert.equal(s.delays[0], DUE_CHECK_MS, "a skipped check rechecks within the hour")
    s.callbacks[0]()
    await until(() => s.delays.length === 2, "second re-arm")
    assert.equal(s.delays[1], 24 * 60 * 60 * 1000, "a sweep this activation ran waits the interval")
    s.callbacks[1]()
    await until(() => s.delays.length === 3, "third re-arm")
    assert.deepEqual(s.lines, [`${MAINTENANCE_LINE_PREFIX} automatic maintenance failed: boom`])
    assert.equal(s.delays[2], 24 * 60 * 60 * 1000, "a failed sweep is not retried hourly")
    assert.deepEqual(s.unrefs, [true, true, true])
})

test("M3a: a wait longer than one timer is served in chunks, sweeping only when it ends", async () => {
    const s = captured(["swept", "swept"], 1000)
    await until(() => s.delays.length === 1, "re-arm")
    assert.equal(s.delays[0], 2 ** 31 - 1, "setTimeout would fire at once beyond 2^31-1 ms")
    s.callbacks[0]()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(s.calls.length, 1, "the first chunk does not sweep")
    assert.equal(s.delays[1], 1000 * 60 * 60 * 1000 - (2 ** 31 - 1), "the remainder is kept")
    s.callbacks[1]()
    await until(() => s.calls.length === 2, "the sweep when the wait ends")
})

test("M3a: a closed activation sweeps no more; an unserializable rejection is still reported", async () => {
    const rejections: unknown[] = []
    const onRejection = (reason: unknown) => rejections.push(reason)
    process.on("unhandledRejection", onRejection)
    try {
        const s = captured([{ reject: Object.create(null) }, "swept"])
        await until(() => s.delays.length === 1, "re-arm after the odd rejection")
        assert.deepEqual(s.lines, [`${MAINTENANCE_LINE_PREFIX} automatic maintenance failed: {}`])
        s.activation.close()
        s.callbacks[0]()
        await new Promise((resolve) => setImmediate(resolve))
        assert.equal(s.calls.length, 1)

        const reporter = createDailyLogMaintenanceReporter(() => Promise.reject(Object.create(null)))
        reporter.channel("x")
        await until(() => reporter.failure() !== undefined, "the remembered delivery failure")
        assert.equal(reporter.failure(), "{}")
        await new Promise((resolve) => setImmediate(resolve))
        assert.deepEqual(rejections, [])
    } finally {
        process.off("unhandledRejection", onRejection)
    }
})

test("M3a: Activation.defer unreferences only a timer it is asked to; close clears both", () => {
    const timers: Array<{ hasRef(): boolean }> = []
    const original = globalThis.setTimeout
    const spy = mock.method(globalThis, "setTimeout", (...args: Parameters<typeof setTimeout>) => {
        const timer = original(...args)
        timers.push(timer as any)
        return timer
    })
    const cleared: unknown[] = []
    const originalClear = globalThis.clearTimeout
    const clearSpy = mock.method(globalThis, "clearTimeout", (timer: any) => {
        cleared.push(timer)
        return originalClear(timer)
    })
    const activation = new Activation()
    try {
        activation.defer(() => assert.fail("closed"), 60_000, true)
        activation.defer(() => assert.fail("closed"), 60_000)
        assert.deepEqual(
            timers.map((timer) => timer.hasRef()),
            [false, true],
        )
        activation.close()
        assert.deepEqual(cleared, timers, "close cancels a pending due-check")
    } finally {
        spy.mock.restore()
        clearSpy.mock.restore()
        activation.close()
    }
})

test("M3a: with the real sweep, a due-check inside the spacing skips and one after it sweeps", async () => {
    const root = rootPath()
    await rm(join(root, SWEEP_STATE_FILENAME), { force: true })
    const activation = new Activation()
    const delays: number[] = [],
        callbacks: Array<() => void> = [],
        results: any[] = []
    ;(activation as any).defer = (callback: () => void, ms: number) => {
        delays.push(ms)
        callbacks.push(callback)
    }
    const config = optedIn()
    startIcmV2Maintenance({
        activation,
        config,
        logger: silent,
        reporter: createDailyLogMaintenanceReporter(),
        sweep: async (options) => {
            const summary = await runMaintenanceSweep(options)
            results.push(summary)
            return summary
        },
    })
    try {
        await until(() => delays.length === 1, "activation sweep")
        assert.equal(results[0].status, "swept")
        callbacks[0]()
        await until(() => delays.length === 2, "due-check inside the spacing")
        assert.equal(results[1].status, "skipped")
        assert.equal(results[1].reason, "debounced-precheck")
        assert.equal(delays[1], DUE_CHECK_MS)
        const path = join(root, SWEEP_STATE_FILENAME)
        const state = JSON.parse(readFileSync(path, "utf8"))
        const hours = config.snapshotRetention.sweepIntervalHours
        state.lastCompletedAt = new Date(Date.now() - (hours + 1) * 60 * 60 * 1000).toISOString()
        writeFileSync(path, JSON.stringify(state))
        callbacks[1]()
        await until(() => delays.length === 3, "due-check after the spacing")
        assert.equal(results[2].status, "swept")
    } finally {
        await activation.dispose()
    }
})

test("M3a: no log root, no maintenance", async () => {
    // CP-ctx-100: the root is `<data>/opencode/log/icm`, so the unavailable root is made in a data home.
    const original = process.env.XDG_DATA_HOME
    const had = Object.hasOwn(process.env, "XDG_DATA_HOME")
    const home = mkdtempSync(join(tmpdir(), "m3a-noroot-"))
    mkdirSync(join(home, "opencode", "log"), { recursive: true })
    writeFileSync(join(home, "opencode", "log", "icm"), "not a folder")
    const stderr = mock.method(console, "error", () => {})
    try {
        process.env.XDG_DATA_HOME = home
        resetLogRootForTests()
        assert.equal(currentLogRoot().available, false)
        const s = captured(["swept"])
        await new Promise((resolve) => setImmediate(resolve))
        assert.equal(s.calls.length, 0)
        assert.equal(s.delays.length, 0)
    } finally {
        stderr.mock.restore()
        if (had) process.env.XDG_DATA_HOME = original
        else delete process.env.XDG_DATA_HOME
        resetLogRootForTests()
    }
})

test("M3a: the real sweep at activation, debug off: healthy writes no daily file; disposal waits for a running sweep", async () => {
    const root = rootPath()
    await rm(dailyFile(), { force: true })
    await rm(join(root, SWEEP_STATE_FILENAME), { force: true })
    // CP-ctx-085: snapshots opted in; the debug log stays off, as this test requires.
    const config = optedIn()
    config.debug = false
    const logger = new Logger(false, "off", false)
    const run = async (gate?: Promise<void>, entered?: () => void) => {
        const activation = new Activation()
        const sweeps: Array<Promise<any>> = []
        startIcmV2Maintenance({
            activation,
            config,
            logger,
            reporter: createDailyLogMaintenanceReporter(),
            sweep: (options) => {
                const promise = runMaintenanceSweep({
                    ...options,
                    hooks: gate
                        ? {
                              afterPhase: async () => {
                                  entered?.()
                                  await gate
                              },
                          }
                        : undefined,
                })
                sweeps.push(promise)
                return promise
            },
        })
        await until(() => sweeps.length === 1, "the activation sweep")
        return { activation, sweep: sweeps[0] }
    }

    const healthy = await run()
    const summary = await healthy.sweep
    assert.equal(summary.status, "swept", "a fresh root is due at activation")
    assert.equal(summary.failures, 0)
    const state = JSON.parse(readFileSync(join(root, SWEEP_STATE_FILENAME), "utf8"))
    assert.equal(typeof state.lastCompletedAt, "string")
    await healthy.activation.dispose()
    await flushLogs()
    assert.equal(existsSync(dailyFile()), false, "debug off and no failure: no daily file")

    // Disposal: the sweep holds its lock until it ends, and dispose waits for it.
    await rm(join(root, SWEEP_STATE_FILENAME), { force: true })
    let open!: () => void
    let inside = false
    const gate = new Promise<void>((resolve) => (open = resolve))
    const held = await run(gate, () => (inside = true))
    await until(() => inside, "the sweep holding its lock")
    assert.ok(existsSync(join(root, SWEEP_LOCK_FILENAME)), "the running sweep holds the lock")
    let disposed = false
    const disposing = held.activation.dispose().then(() => (disposed = true))
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
    assert.equal(disposed, false, "dispose waits for the running sweep")
    open()
    await disposing
    assert.equal(existsSync(join(root, SWEEP_LOCK_FILENAME)), false, "the lock is released after the sweep")
})

test("M3a D-1: a failure line reaches the base daily log with debug off; a failed delivery is remembered", async () => {
    await rm(dailyFile(), { force: true })
    const debugOff = new Logger(false, "off", false)
    debugOff.error("not written: debug is off")
    await flushLogs()
    assert.equal(existsSync(dailyFile()), false, "control: the Logger alone writes nothing with debug off")

    const reporter = createDailyLogMaintenanceReporter()
    assert.equal(reporter.destination, DAILY_LOG_DESTINATION)
    reporter.channel(`${MAINTENANCE_LINE_PREFIX} 1 failure(s) this sweep (first: a\nb)`)
    await flushLogs()
    const lines = readFileSync(dailyFile(), "utf8").split("\n").filter(Boolean)
    assert.equal(lines.length, 1, "one record, one line")
    assert.match(
        lines[0]!,
        /^\d{4}-\d\d-\d\dT[\d:.]+Z ERROR log-maintenance: \[ICM log-maintenance\] 1 failure\(s\) this sweep \(first: a\\nb\)$/,
    )
    assert.equal(reporter.failure(), undefined)

    const rejected = createDailyLogMaintenanceReporter(async () => {
        throw new Error("disk full")
    })
    rejected.channel("x")
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(rejected.failure(), "disk full")
    const thrown = createDailyLogMaintenanceReporter(() => {
        throw new Error("sync failure")
    })
    assert.doesNotThrow(() => thrown.channel("x"))
    assert.equal(thrown.failure(), "sync failure")
})

test("M3a D-1: log-sweep names where v2 failures go; the run result names the delivery; no channel still refuses", async () => {
    __resetLogSweepForTests()
    const root = rootPath()
    const config = deepCloneConfig(defaultConfig)
    const status = await handleLogSweep({
        config,
        logger: silent,
        args: ["--status"],
        reportingFailure: () => "disk full",
        reportingDestination: DAILY_LOG_DESTINATION,
    })
    assert.equal(status.success, true)
    assert.match(status.message, /Maintenance failures are reported to ICM's base daily log, daily\/<UTC date>\.log/)
    assert.match(status.message, /Failure-report delivery failed in this process: disk full/)
    assert.doesNotMatch(status.message, /Host-log/)
    const v1 = await handleLogSweep({ config, logger: silent, args: ["--status"], reportingFailure: () => "x" })
    assert.doesNotMatch(v1.message, /Maintenance failures are reported to/, "control: v1 names no destination")
    assert.match(v1.message, /Host-log delivery failed in this process: x/)

    // A state file that cannot be read or replaced: the run reports both through the channel.
    await rm(join(root, SWEEP_STATE_FILENAME), { force: true, recursive: true })
    await mkdir(join(root, SWEEP_STATE_FILENAME))
    try {
        const lines: string[] = []
        const run = await handleLogSweep({
            config,
            logger: silent,
            args: [],
            channel: (line) => lines.push(line),
            reportingDestination: DAILY_LOG_DESTINATION,
            // This asserts the finished run's report, not machine speed: under a loaded Full run the sweep
            // outlived the 2 s foreground default (DEFAULT_LOG_SWEEP_WAIT_MS) and returned "still running".
            waitMs: 120_000,
        })
        assert.equal(run.success, true, run.message)
        assert.match(run.message, /failure\(s\); failure-report delivery was attempted/)
        assert.match(run.message, /could not be saved to \.sweep-state\.json \(failure-report delivery was attempted\)/)
        assert.doesNotMatch(run.message, /host-log/)
        assert.ok(lines.every((line) => line.startsWith(MAINTENANCE_LINE_PREFIX)))
    } finally {
        await rm(join(root, SWEEP_STATE_FILENAME), { force: true, recursive: true })
    }

    __resetLogSweepForTests()
    const refused = await handleLogSweep({ config, logger: silent, args: [] })
    assert.equal(refused.success, false)
    assert.match(refused.message, /No host-safe maintenance reporting channel; no sweep was started/)
})
