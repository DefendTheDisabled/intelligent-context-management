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
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { Activation } from "../lib/host/v2/activation"
import {
    createDailyLogMaintenanceReporter,
    maintenanceWanted,
    probeIcmCorpus,
    startIcmV2Maintenance,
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

/** A fresh temporary directory standing for a log root; never the process's live root. */
function freshRoot(label: string): string {
    return mkdtempSync(join(tmpdir(), `cp085-${label}-`))
}

/** Run `body` with this process's log root moved to a fresh XDG config home, then restore it. */
async function onFreshLogRoot<T>(label: string, body: (root: string) => Promise<T>): Promise<T> {
    const original = process.env.XDG_CONFIG_HOME
    process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), `cp085-${label}-home-`))
    resetLogRootForTests()
    try {
        const root = currentLogRoot()
        assert.ok(root.available, "the fresh log root resolves")
        return await body(root.path)
    } finally {
        process.env.XDG_CONFIG_HOME = original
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

test("CP-ctx-085 T-G4: the both-off probe costs a few synchronous calls, independent of folder size", (t) => {
    const empty = freshRoot("cost-empty")
    const full = freshRoot("cost-full")
    mkdirSync(join(full, "context"))
    for (let i = 0; i < 5000; i++) writeFileSync(join(full, "context", `entry-${i}`), "")
    const time = (root: string) => {
        const runs = 200
        const start = process.hrtime.bigint()
        for (let i = 0; i < runs; i++) probeIcmCorpus(root)
        return Number(process.hrtime.bigint() - start) / runs / 1e6
    }
    const emptyMs = time(empty),
        fullMs = time(full)
    t.diagnostic(`CP-ctx-085 T-G4 probe cost: empty root ${emptyMs.toFixed(3)} ms; context/ of 5,000 entries ${fullMs.toFixed(3)} ms`)
    assert.equal(probeIcmCorpus(full), "holds")
    assert.ok(emptyMs < 50 && fullMs < 50, `a generous ceiling: ${emptyMs} ms, ${fullMs} ms`)
})
