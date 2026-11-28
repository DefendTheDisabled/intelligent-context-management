/**
 * CP-ctx-085 item 1: diagnostics are opt-in. The defaults write no request snapshots or debug logs,
 * and v2 log maintenance starts only when a diagnostic stream is on or the log root's corpus
 * (`daily/`, `context/`, `staging/`) holds output or cannot be shown empty. Every scene runs on
 * its own temporary log root (never the live one); the real-setup arms are in
 * host-v2-activation.test.ts, first in that file.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    opendirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmdirSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from "node:fs"
import { basename, join } from "node:path"
import { tmpdir } from "node:os"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { Activation } from "../lib/host/v2/activation"
import {
    createDailyLogMaintenanceReporter,
    maintenanceWanted,
    probeIcmCorpus,
    startIcmV2Maintenance,
    type CorpusProbeIo,
} from "../lib/host/v2/maintenance"
import { Logger, flushLogs } from "../lib/logger"
import { currentLogRoot, resetLogRootForTests } from "../lib/log-root"
import { createSnapshotPublicationNames } from "../lib/log-paths"
import { runMaintenanceSweep, type SweepSummary } from "../lib/log-maintenance/sweeper"

const DAY = 24 * 60 * 60 * 1000
const silent: any = { forSession: () => silent, info() {}, debug() {}, warn() {}, error() {} }
const schema = JSON.parse(readFileSync(new URL("../icm.schema.json", import.meta.url), "utf8"))

function settings(debug: boolean, snapshots: "off" | "management" | "all") {
    const config = deepCloneConfig(defaultConfig)
    config.debug = debug
    config.snapshots = snapshots
    return config
}

/** A fresh temporary directory standing for a log root; never the process's live root. Canonical, as
 *  `resolveIcmLogRoot` returns the root. */
function freshRoot(label: string): string {
    return realpathSync.native(mkdtempSync(join(tmpdir(), `cp085-${label}-`)))
}

/** Run `body` with this process's log root moved to a fresh XDG data home (CP-ctx-100: the root is
 *  `<data>/opencode/log/icm`), then restore it. */
async function onFreshLogRoot<T>(label: string, body: (root: string) => Promise<T>): Promise<T> {
    const had = Object.hasOwn(process.env, "XDG_DATA_HOME")
    const original = process.env.XDG_DATA_HOME
    const dataHome = mkdtempSync(join(tmpdir(), `cp085-${label}-home-`))
    process.env.XDG_DATA_HOME = dataHome
    resetLogRootForTests()
    try {
        const root = currentLogRoot()
        assert.ok(root.available, "the fresh log root resolves")
        assert.equal(root.path, realpathSync.native(join(dataHome, "opencode", "log", "icm")), "under the fresh data home")
        return await body(root.path)
    } finally {
        if (had) process.env.XDG_DATA_HOME = original
        else delete process.env.XDG_DATA_HOME
        resetLogRootForTests()
    }
}

/** The real schedule with its due-checks recorded and its sweep counted (no timer runs). */
function recorded(config: ReturnType<typeof settings>, sweep?: typeof runMaintenanceSweep) {
    const activation = new Activation()
    const defers: number[] = [],
        calls: any[] = []
    ;(activation as any).defer = (_callback: () => void, ms: number) => {
        defers.push(ms)
    }
    startIcmV2Maintenance({
        activation,
        config,
        logger: silent,
        reporter: createDailyLogMaintenanceReporter(),
        sweep: async (options) => {
            calls.push(options)
            return sweep ? sweep(options) : ({ status: "skipped" } as any)
        },
    })
    return { activation, defers, calls }
}

async function settle(): Promise<void> {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
}

async function until(condition: () => boolean, label: string): Promise<void> {
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline) {
        if (condition()) return
        await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.fail(`timed out waiting for ${label}`)
}

test("CP-ctx-085 T-D1: snapshots and debug are off by default, in the config and the schema", () => {
    assert.equal(defaultConfig.snapshots, "off")
    assert.equal(defaultConfig.debug, false)
    assert.equal(schema.properties.snapshots.default, "off")
    assert.equal(schema.properties.debug.default, false)
    assert.match(schema.properties.snapshots.description, /'off' \(default\) writes none/)
    assert.doesNotMatch(schema.properties.snapshots.description, /'all' \(default\)/)
    assert.match(schema.properties.debug.description, /Off by default/)
})

test("CP-ctx-085 T-G1: the gate admits either stream without probing, and a corpus that holds or cannot be shown empty", () => {
    let probed = 0
    const counting = (root: string) => {
        probed++
        return probeIcmCorpus(root)
    }
    const empty = freshRoot("gate-empty")
    assert.equal(maintenanceWanted(settings(true, "off"), empty, counting), true, "debug on")
    assert.equal(maintenanceWanted(settings(false, "all"), empty, counting), true, "snapshots all")
    assert.equal(maintenanceWanted(settings(false, "management"), empty, counting), true, "snapshots management")
    assert.equal(probed, 0, "an opted-in activation never probes")

    // Both off: nothing to maintain.
    assert.equal(probeIcmCorpus(empty), "empty", "absent corpus folders")
    assert.equal(maintenanceWanted(settings(false, "off"), empty), false)
    const metadata = freshRoot("gate-metadata")
    mkdirSync(join(metadata, "archive-reader"))
    writeFileSync(join(metadata, "archive-reader", "read-archive.mjs"), "")
    writeFileSync(join(metadata, ".sweep-state.json"), "{}")
    writeFileSync(join(metadata, ".sweep.lock"), "{}")
    writeFileSync(join(metadata, ".quarantine.json"), "{}")
    for (const name of ["daily", "context", "staging"]) mkdirSync(join(metadata, name))
    assert.equal(probeIcmCorpus(metadata), "empty", "metadata and empty corpus folders are not output")
    assert.equal(maintenanceWanted(settings(false, "off"), metadata), false)

    // Both off: one entry in each corpus folder, taken separately, holds output.
    for (const [name, entry] of [
        ["daily", "2026-11-01.log"],
        ["context", "ses_old.2026-10-01T00-00-00-000Z__2026-10-02T00-00-00-000Z.icmsnap"],
        ["staging", "stuck"],
    ] as const) {
        const root = freshRoot(`gate-${name}`)
        mkdirSync(join(root, name))
        writeFileSync(join(root, name, entry), "x")
        assert.equal(probeIcmCorpus(root), "holds", `${name}/ holds`)
        assert.equal(maintenanceWanted(settings(false, "off"), root), true, `${name}/ admits maintenance`)
    }
    const nested = freshRoot("gate-nested")
    mkdirSync(join(nested, "context", "ses_x"), { recursive: true })
    assert.equal(probeIcmCorpus(nested), "holds", "an empty session folder is corpus the sweep retires")

    // Both off: what the probe cannot show empty is unknown, and unknown admits.
    const file = freshRoot("gate-file")
    writeFileSync(join(file, "daily"), "not a folder")
    assert.equal(probeIcmCorpus(file), "unknown", "a non-directory corpus name")
    assert.equal(maintenanceWanted(settings(false, "off"), file), true)
    const linked = freshRoot("gate-link")
    const target = freshRoot("gate-link-target")
    symlinkSync(target, join(linked, "context"), process.platform === "win32" ? "junction" : "dir")
    assert.equal(readdirSync(join(linked, "context")).length, 0, "control: the link's target reads as empty")
    assert.equal(probeIcmCorpus(linked), "unknown", "a linked corpus folder is not followed")
    assert.equal(maintenanceWanted(settings(false, "off"), linked), true)
    let admitted: boolean | undefined
    assert.doesNotThrow(() => {
        admitted = maintenanceWanted(settings(false, "off"), empty, () => {
            throw new Error("probe failure")
        })
    }, "a probe failure never escapes into setup")
    assert.equal(admitted, true, "a probe that throws admits maintenance")
})

/** Real filesystem calls with one failure injected (review 2026-11-18T17-19 finding 4). */
function failing(fault: "realpath-root" | "realpath-folder" | "open-enoent" | "read" | "close") {
    const enoent = () => Object.assign(new Error("ENOENT: injected"), { code: "ENOENT" })
    const io: CorpusProbeIo = {
        lstatSync: (path) => lstatSync(path),
        realpathSync: (path) => {
            if (fault === "realpath-root" && !/[\\/](daily|context|staging)$/.test(path)) throw new Error("injected")
            if (fault === "realpath-folder" && /[\\/]context$/.test(path)) return join(path, "..", "elsewhere")
            return realpathSync.native(path)
        },
        opendirSync: (path) => {
            if (fault === "open-enoent") throw enoent()
            const dir = opendirSync(path)
            if (fault === "read") dir.readSync = () => { throw new Error("injected read") }
            if (fault === "close") {
                const close = dir.closeSync.bind(dir)
                dir.closeSync = () => {
                    close()
                    throw new Error("injected close")
                }
            }
            return dir
        },
    }
    return io
}

test("CP-ctx-085 T-G1: a failure after the folder was found, or a canonical-path mismatch, is unknown, never empty", () => {
    const empty = freshRoot("io-empty")
    mkdirSync(join(empty, "context"))
    const holds = freshRoot("io-holds")
    mkdirSync(join(holds, "context"))
    writeFileSync(join(holds, "context", "ses_a.icmsnap"), "x")
    assert.equal(probeIcmCorpus(empty, failing("close")), "unknown", "a failed close after an empty read")
    assert.equal(probeIcmCorpus(holds, failing("close")), "holds", "control: an entry seen before a failed close still holds")
    assert.equal(probeIcmCorpus(empty, failing("read")), "unknown", "a failed read")
    assert.equal(probeIcmCorpus(empty, failing("open-enoent")), "unknown", "ENOENT at open, after lstat found the folder")
    assert.equal(probeIcmCorpus(freshRoot("io-absent"), failing("open-enoent")), "empty", "control: ENOENT at lstat is absence")
    assert.equal(probeIcmCorpus(empty, failing("realpath-folder")), "unknown", "a folder whose canonical path differs (a reparse point lstat calls a directory)")
    assert.equal(probeIcmCorpus(holds, failing("realpath-folder")), "unknown", "and it is not read")
    assert.equal(probeIcmCorpus(empty, failing("realpath-root")), "unknown", "an unresolvable log root")
    assert.equal(probeIcmCorpus(empty), "empty", "control: the same folder without a fault is empty")
})

test("CP-ctx-085 T-G1: the probe stays on the selected root; a linked ancestor is resolved by the root resolver", async () => {
    // The selected root replaced after selection by a link to an empty folder: its target is not probed.
    const parent = freshRoot("replaced-parent")
    const target = freshRoot("replaced-target")
    mkdirSync(join(target, "context"))
    symlinkSync(target, join(parent, "icm"), process.platform === "win32" ? "junction" : "dir")
    assert.equal(probeIcmCorpus(target), "empty", "control: the target itself reads empty")
    assert.equal(probeIcmCorpus(join(parent, "icm")), "unknown", "a selected root that no longer resolves to itself")

    // A supported layout: the data home reached through a link (CP-ctx-100: the root lives in the
    // data home). The resolver canonicalizes the root.
    const realHome = freshRoot("ancestor-real")
    const linkParent = freshRoot("ancestor-link")
    const linkedHome = join(linkParent, "home")
    symlinkSync(realHome, linkedHome, process.platform === "win32" ? "junction" : "dir")
    const original = process.env.XDG_DATA_HOME
    const had = Object.hasOwn(process.env, "XDG_DATA_HOME")
    process.env.XDG_DATA_HOME = linkedHome
    resetLogRootForTests()
    try {
        const root = currentLogRoot()
        assert.ok(root.available, "the root resolves through a linked data home")
        assert.equal(root.path, realpathSync.native(join(realHome, "opencode", "log", "icm")))
        assert.equal(probeIcmCorpus(root.path), "empty", "a root under a linked ancestor is probed, not refused")
        mkdirSync(join(root.path, "daily"))
        writeFileSync(join(root.path, "daily", "2026-11-01.log"), "x")
        assert.equal(probeIcmCorpus(root.path), "holds")
    } finally {
        if (had) process.env.XDG_DATA_HOME = original
        else delete process.env.XDG_DATA_HOME
        resetLogRootForTests()
    }
})

test("CP-ctx-085 T-G2/T-G6: both off on an empty corpus schedules nothing; the next activation sees later output", async () => {
    await onFreshLogRoot("handoff", async (root) => {
        const off = settings(false, "off")
        const b = recorded(off)
        await settle()
        assert.deepEqual([b.calls.length, b.defers.length], [0, 0], "B: no sweep and no due-check")
        assert.deepEqual(readdirSync(root), [], "B wrote nothing under the log root")

        // An opted-in activation A starts, writes output, and is torn down.
        const a = recorded(settings(true, "off"))
        await until(() => a.calls.length === 1, "control: A, opted in, sweeps at start")
        mkdirSync(join(root, "daily"), { recursive: true })
        writeFileSync(join(root, "daily", "2026-11-18.log"), "line\n")
        await a.activation.dispose()
        // B decided once, at its start: it still has nothing scheduled (the stated D-2 limit).
        assert.deepEqual([b.calls.length, b.defers.length], [0, 0], "B does not pick up A's output")

        const c = recorded(off)
        await until(() => c.calls.length === 1, "C, both off, starts on a non-empty corpus and maintains it")
        await settle()
        assert.deepEqual([b.calls.length, b.defers.length], [0, 0], "B still has nothing scheduled")
        await Promise.all([b.activation.dispose(), c.activation.dispose()])
    })
})

test("CP-ctx-085 T-G3: earlier output with both settings off is still archived and compressed", async () => {
    await onFreshLogRoot("earlier", async (root) => {
        // Output from an earlier opt-in: a real snapshot session written a month ago, and an idle
        // per-session debug log.
        const writer = new Logger(false, "all", false)
        const session = "ses_cp085_earlier"
        const old = new Date(Date.now() - 30 * DAY)
        for (const offset of [0, 1000]) {
            await writer.savePreparedRequest(session, { messages: [] }, {
                names: createSnapshotPublicationNames(new Date(old.getTime() + offset)),
                header: {
                    sessionID: session, assistantMessageID: "msg_old", attempt: 0, revision: 1,
                    capture: { mode: "all", reasons: [] }, phase: null, figure: { state: "none" }, floor: null, messages: 0,
                },
                facts: null,
                sources: undefined,
            } as any)
        }
        const date = old.toISOString().slice(0, 10)
        const logFolder = join(root, "daily", date)
        mkdirSync(logFolder, { recursive: true })
        const log = join(logFolder, `${date}_${session}.log`)
        writeFileSync(log, "2026 earlier debug line\n")
        utimesSync(log, old, old)
        await flushLogs()
        assert.ok(readdirSync(join(root, "context", session)).length >= 2, "precondition: plain snapshots")

        const summaries: SweepSummary[] = []
        const off = settings(false, "off")
        const run = recorded(off, async (options) => {
            const summary = await runMaintenanceSweep({ ...options, clock: () => new Date(Date.now() + DAY) })
            summaries.push(summary)
            return summary
        })
        await until(() => summaries.length === 1, "the gated start's sweep")
        await run.activation.dispose()
        assert.equal(summaries.length, 1, "the gated start ran one real sweep")
        assert.equal(summaries[0].status, "swept")
        assert.ok(summaries[0].archived >= 1, JSON.stringify(summaries[0]))
        const context = readdirSync(join(root, "context"))
        assert.ok(context.some((name) => name.startsWith(`${session}.`) && name.endsWith(".icmsnap")), context.join(", "))
        assert.ok(existsSync(`${log}.gz`), "the idle debug log was compressed")
        assert.equal(existsSync(log), false)
        assert.ok(existsSync(join(root, ".sweep-state.json")), "maintenance recorded its sweep")
    })
})

/**
 * T-G5: expiry through the gated start. Two sessions from an earlier opt-in are archived by one both-off start;
 * the recorded activity clock is then made sparse (snapshot-logging T-68's seed-2 shape: activity age is
 * `activityDay - day(lastKey date)`). A second both-off start, on the archive-only root, expires the archive whose
 * activity and wall ages have both reached retainDays and keeps its wall-old twin whose recorded activity has not.
 */
test("CP-ctx-085 T-G5: with both settings off, an archive-only root is reached by the gated start and expired by its predicate", async () => {
    await onFreshLogRoot("expiry", async (root) => {
        // Noon UTC yesterday: every key below sits mid-day, so no offset crosses a UTC date.
        const now = new Date(Math.floor(Date.now() / DAY) * DAY - DAY / 2)
        const at = (days: number) => new Date(now.getTime() - days * DAY)
        const writer = new Logger(false, "all", false)
        const sessions = { expires: ["ses_cp085_a", 100], kept: ["ses_cp085_b", 60] } as const
        for (const [session, days] of Object.values(sessions)) {
            for (const offset of [0, 1000]) {
                await writer.savePreparedRequest(session, { messages: [] }, {
                    names: createSnapshotPublicationNames(new Date(at(days).getTime() + offset)),
                    header: {
                        sessionID: session, assistantMessageID: "msg_old", attempt: 0, revision: 1,
                        capture: { mode: "all", reasons: [] }, phase: null, figure: { state: "none" }, floor: null, messages: 0,
                    },
                    facts: null,
                    sources: undefined,
                } as any)
            }
        }
        await flushLogs()
        const config = settings(false, "off")
        config.snapshotRetention = { ...config.snapshotRetention, sweepIntervalHours: 0 }
        const gatedSweep = async () => {
            const summaries: SweepSummary[] = []
            const run = recorded(config, async (options) => {
                const summary = await runMaintenanceSweep({ ...options, clock: () => now })
                summaries.push(summary)
                return summary
            })
            await until(() => summaries.length === 1, "a gated start's sweep")
            await run.activation.dispose()
            return summaries[0]
        }
        const archived = await gatedSweep()
        assert.equal(archived.archived, 2, JSON.stringify(archived))
        const context = () => readdirSync(join(root, "context")).sort()
        // Archive-only: what remains beside each archive (and its `.verified` recovery name) is an emptied session
        // folder the sweep removes a day later.
        for (const name of context()) {
            if (/\.(icmsnap|verified)$/.test(name)) continue
            assert.deepEqual(readdirSync(join(root, "context", name)), [], `premise: no plain snapshot in ${name}`)
            // Removed, so only the archives can admit the second start.
            rmdirSync(join(root, "context", name))
        }
        assert.equal(probeIcmCorpus(root), "holds", "premise: the archive-only corpus holds output")

        // 46 consecutive active days from the older session's date: its activity age is 45, the newer one's 5.
        const day = (days: number) => at(days).toISOString().slice(0, 10)
        const log = Array.from({ length: 46 }, (_, index) => ({ date: day(100 - index), day: index + 1 }))
        const statePath = join(root, ".sweep-state.json")
        const state = JSON.parse(readFileSync(statePath, "utf8"))
        writeFileSync(statePath, JSON.stringify({
            ...state,
            activity: { activityDay: 46, lastObservedDate: log[45].date, floorDay: 1, log },
        }, null, 2))

        const expired = await gatedSweep()
        assert.equal(expired.status, "swept", JSON.stringify(expired))
        assert.equal(expired.expired, 1, JSON.stringify(expired))
        const left = context()
        assert.equal(left.filter((name) => name.startsWith(`${sessions.expires[0]}.`) && name.endsWith(".icmsnap")).length, 0,
            `the archive whose activity and wall ages both reached retainDays expired: ${left.join(", ")}`)
        assert.equal(left.filter((name) => name.startsWith(`${sessions.kept[0]}.`) && name.endsWith(".icmsnap")).length, 1,
            "the wall-old archive with insufficient recorded activity is kept")
    })
})

/**
 * T-G4: what the both-off probe reads. It lists a present folder (on the target Bun, the whole folder: D-2's
 * measured cost is the build report's, from a Bun 1.4.2 run, not this Node timing) and stops at the first that
 * holds output.
 */
test("CP-ctx-085 T-G4: the both-off probe opens present folders only, up to the first holding output", (t) => {
    const opened: string[] = []
    const counting: CorpusProbeIo = {
        lstatSync: (path) => lstatSync(path),
        realpathSync: (path) => realpathSync.native(path),
        opendirSync: (path) => {
            opened.push(basename(path))
            return opendirSync(path)
        },
    }
    const both = freshRoot("cost-both")
    for (const name of ["daily", "context"]) {
        mkdirSync(join(both, name))
        writeFileSync(join(both, name, "entry"), "")
    }
    assert.equal(probeIcmCorpus(both, counting), "holds")
    assert.deepEqual(opened.splice(0), ["daily"], "stops at the first folder holding output")
    const contextOnly = freshRoot("cost-context")
    mkdirSync(join(contextOnly, "staging"))
    mkdirSync(join(contextOnly, "context"))
    writeFileSync(join(contextOnly, "context", "entry"), "")
    assert.equal(probeIcmCorpus(contextOnly, counting), "holds")
    assert.deepEqual(opened.splice(0), ["context"], "an absent daily/ is not opened; context/ holds before staging/ is reached")
    assert.equal(probeIcmCorpus(freshRoot("cost-absent"), counting), "empty")
    assert.deepEqual(opened.splice(0), [], "absent folders are never opened")

    const full = freshRoot("cost-full")
    mkdirSync(join(full, "context"))
    for (let i = 0; i < 5000; i++) writeFileSync(join(full, "context", `entry-${i}`), "")
    const runs = 50
    const start = process.hrtime.bigint()
    for (let i = 0; i < runs; i++) probeIcmCorpus(full)
    const ms = Number(process.hrtime.bigint() - start) / runs / 1e6
    t.diagnostic(`CP-ctx-085 T-G4 probe on ${process.versions.bun ? `Bun ${process.versions.bun}` : `Node ${process.version}`}: context/ of 5,000 entries ${ms.toFixed(3)} ms`)
})
